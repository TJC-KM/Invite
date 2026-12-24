// 見證的 Word 檔（.docx）轉成段落，給活動回顧頁顯示全文。
//
// .docx 其實是 zip：正文在 word/document.xml，樣式名稱在 word/styles.xml，圖片在 word/media/。
// 只取標題、段落的文字和圖片；文繞圖、裁切、表格框線、註腳都不處理。

// 瀏覽器能直接顯示的才收。HEIC、TIFF、EMF 收了也只會看到破圖
const 圖片格式 = /\.(jpe?g|png|gif|webp)$/i;

// 回傳 [{ 級, 文字 }]。級 1～3 是 Word 的「標題 1～3」（4 以下也算 3），0 是一般段落。
// 圖片自成一段：{ 級: 0, 文字: "", 圖: { 起, 大小, 壓縮法 } }，記的是它在 .docx 裡的位置，
// 要顯示時只抓那一小段，不用整份重新下載
export async function docx段落(buf) {
  const zip = new Uint8Array(buf);
  const 目錄 = 讀目錄(zip);
  let 正文 = await 取出(zip, 目錄, "word/document.xml");
  if (!正文) throw new Error("不是 Word 檔，找不到 word/document.xml");
  const 標題級 = 標題樣式(await 取出(zip, 目錄, "word/styles.xml") || "");
  const 圖片檔 = 關聯(await 取出(zip, 目錄, "word/_rels/document.xml.rels") || "");

  // Fallback 是給舊版 Word 看的同一份內容，不拿掉圖會出現兩次；
  // w:del 是追蹤修訂裡已經刪掉的東西，不能出現在公開頁
  正文 = 正文
    .replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, "")
    .replace(/<w:del\s[^>]*[^>\/]>[\s\S]*?<\/w:del>/g, "");

  const 段落們 = [];
  // <w:p …>…</w:p> 是一段；<w:p/> 是空段落。<w:pPr> 是段落設定，不能被當成段落
  for (const m of 正文.matchAll(/<w:p(?:\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/w:p>)/g)) {
    const 段 = m[1] || "";
    const 樣式 = (段.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "";

    let 文字 = "";
    for (const t of 段.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\b[^>]*\/>/g)) {
      if (t[1] !== undefined) 文字 += 還原(t[1]);
      else if (t[0].startsWith("<w:tab")) 文字 += " ";
      else 文字 += "\n";
    }
    文字 = 文字.trim();

    // 圖在文字前面就放前面，其他都放這一段後面，不把一句話從中間切開
    const 前 = [], 後 = [];
    const 字起 = 段.search(/<w:t(?:\s[^>]*)?>[^<]*\S[^<]*<\/w:t>/);
    for (const g of 段.matchAll(/<a:blip\b[^>]*?\br:embed="([^"]+)"|<v:imagedata\b[^>]*?\br:id="([^"]+)"/g)) {
      const 檔 = 圖片檔[g[1] || g[2]];
      if (!檔) continue;
      const 筆 = 目錄.get(檔);
      if (!筆 || !圖片格式.test(檔)) {
        console.warn("見證的圖片格式不支援，略過", 檔);
        continue;
      }
      (字起 < 0 || g.index < 字起 ? 前 : 後).push({ 級: 0, 文字: "", 圖: 筆 });
    }

    段落們.push(...前);
    if (文字) 段落們.push({ 級: 標題級[樣式] || 0, 文字 });
    段落們.push(...後);
  }
  return 段落們;
}

// 段落用的樣式代號是 1、2、Web 這種，各版本 Word 不一樣（中文版的「標題 1」代號就是 1），
// 要到 styles.xml 查名稱才知道哪個是標題
function 標題樣式(xml) {
  const 表 = {};
  for (const m of xml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const 名稱 = (m[2].match(/<w:name w:val="([^"]+)"/) || [])[1] || "";
    const h = 名稱.match(/^heading (\d)$/i);
    if (h) 表[m[1]] = Math.min(Number(h[1]), 3);
    else if (/^title$/i.test(名稱)) 表[m[1]] = 1;
  }
  return 表;
}

// 正文裡的圖片只寫代號（rId5），實際是哪個檔要查這張表。回傳 { rId5: "word/media/image1.jpeg" }
function 關聯(xml) {
  const 表 = {};
  for (const [標籤] of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    if (/TargetMode="External"/.test(標籤)) continue; // 連到外面網站的圖，檔案不在 Word 裡
    const id = (標籤.match(/\bId="([^"]+)"/) || [])[1];
    const 檔 = 還原((標籤.match(/\bTarget="([^"]+)"/) || [])[1] || "");
    if (id && 檔) 表[id] = 檔.startsWith("/") ? 檔.slice(1) : `word/${檔}`;
  }
  return 表;
}

const 實體 = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function 還原(s) {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (全, 十進, 十六進, 名) => {
    if (十進) return String.fromCodePoint(Number(十進));
    if (十六進) return String.fromCodePoint(parseInt(十六進, 16));
    return 實體[名.toLowerCase()];
  });
}

// 讀 zip 的目錄，回傳 Map：檔名 → { 起, 大小, 壓縮法 }，起是資料在整個檔案裡的位置。
// 先從檔尾找「中央目錄結尾」，它記著目錄的位置；目錄裡每一筆記著檔名和資料在哪
function 讀目錄(zip) {
  const 讀2 = (p) => zip[p] | (zip[p + 1] << 8);
  const 讀4 = (p) => (讀2(p) | (讀2(p + 2) << 16)) >>> 0;
  const 目錄 = new Map();

  let 尾 = zip.length - 22;
  while (尾 >= 0 && 讀4(尾) !== 0x06054b50) 尾--;
  if (尾 < 0) return 目錄;

  const 筆數 = 讀2(尾 + 10);
  let p = 讀4(尾 + 16);
  for (let i = 0; i < 筆數; i++) {
    if (讀4(p) !== 0x02014b50) break;
    const 名長 = 讀2(p + 28);
    const 名 = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + 名長));
    const 本地 = 讀4(p + 42);
    目錄.set(名, {
      起: 本地 + 30 + 讀2(本地 + 26) + 讀2(本地 + 28),
      大小: 讀4(p + 20),
      壓縮法: 讀2(p + 10),
    });
    p += 46 + 名長 + 讀2(p + 30) + 讀2(p + 32);
  }
  return 目錄;
}

// 取出一個檔案的文字內容，找不到回 null
async function 取出(zip, 目錄, 檔名) {
  const 筆 = 目錄.get(檔名);
  if (!筆) return null;
  const 資料 = await 解壓(zip.subarray(筆.起, 筆.起 + 筆.大小), 筆.壓縮法);
  return 資料 && new TextDecoder().decode(資料);
}

async function 解壓(資料, 壓縮法) {
  if (壓縮法 === 0) return 資料;
  if (壓縮法 !== 8) return null;
  const 流 = new Blob([資料]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(流).arrayBuffer());
}

/* ── 圖片 ─────────────────────────────────────── */

// 從 .docx 抓下來的那一小段 → { 資料, 類型 }。
// 開頭不是圖片（例如 Word 檔剛好換過，位置對不上）就回 null，不送出亂碼
export async function docx圖片(片段, 壓縮法) {
  const d = await 解壓(片段, 壓縮法);
  if (!d || d.length < 12) return null;
  const 字 = (a, b) => String.fromCharCode(...d.subarray(a, b));
  if (d[0] === 0xff && d[1] === 0xd8) return { 資料: 去掉拍攝資訊(d), 類型: "image/jpeg" };
  if (字(1, 4) === "PNG") return { 資料: d, 類型: "image/png" };
  if (字(0, 4) === "GIF8") return { 資料: d, 類型: "image/gif" };
  if (字(0, 4) === "RIFF" && 字(8, 12) === "WEBP") return { 資料: d, 類型: "image/webp" };
  return null;
}

// 手機照片會夾帶拍攝地點的經緯度和時間（EXIF）。頁面是公開的，送出去之前拿掉，
// 只留「照片轉了幾度」，不然直拍的照片會躺下來
function 去掉拍攝資訊(d) {
  const 段們 = [d.subarray(0, 2)];
  let 方向 = 1;
  let p = 2;
  while (p + 4 <= d.length && d[p] === 0xff && d[p + 1] !== 0xda) {
    const 長 = (d[p + 2] << 8) | d[p + 3];
    if (長 < 2 || p + 2 + 長 > d.length) break;
    const 段 = d.subarray(p, p + 2 + 長);
    if (d[p + 1] === 0xe1) 方向 = 照片方向(段) || 方向; // APP1：EXIF、XMP
    else if (d[p + 1] !== 0xed) 段們.push(段);          // APP13：Photoshop／IPTC，也可能有地點
    p += 2 + 長;
  }
  if (方向 > 1) {
    // 只有「方向」一個欄位的最小 EXIF
    段們.splice(1, 0, new Uint8Array([
      0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0,
      0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1,
      0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 方向, 0, 0,
      0, 0, 0, 0,
    ]));
  }
  段們.push(d.subarray(p));

  const 結果 = new Uint8Array(段們.reduce((n, x) => n + x.length, 0));
  let 位 = 0;
  for (const x of 段們) { 結果.set(x, 位); 位 += x.length; }
  return 結果;
}

// EXIF 的方向欄位（1～8）。不是 EXIF 或沒寫就回 0
function 照片方向(段) {
  if (段.length < 18 || String.fromCharCode(...段.subarray(4, 8)) !== "Exif") return 0;
  const v = new DataView(段.buffer, 段.byteOffset + 10, 段.length - 10);
  const 小端 = v.getUint16(0) === 0x4949;
  const 表 = v.getUint32(4, 小端);
  if (表 + 2 > v.byteLength) return 0;
  const 筆數 = v.getUint16(表, 小端);
  for (let i = 0; i < 筆數; i++) {
    const q = 表 + 2 + i * 12;
    if (q + 12 > v.byteLength) return 0;
    if (v.getUint16(q, 小端) === 0x0112) {
      const 值 = v.getUint16(q + 8, 小端);
      return 值 >= 1 && 值 <= 8 ? 值 : 0;
    }
  }
  return 0;
}
