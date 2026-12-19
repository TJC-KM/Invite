// 見證的 Word 檔（.docx）轉成段落，給活動回顧頁顯示全文。
//
// .docx 其實是 zip：正文在 word/document.xml，樣式名稱在 word/styles.xml。
// 只取標題和段落的文字；圖片、表格、註腳都不處理。

// 回傳 [{ 級, 文字 }]。級 1～3 是 Word 的「標題 1～3」（4 以下也算 3），0 是一般段落
export async function docx段落(buf) {
  const zip = new Uint8Array(buf);
  const 正文 = await 取出(zip, "word/document.xml");
  if (!正文) throw new Error("不是 Word 檔，找不到 word/document.xml");
  const 標題級 = 標題樣式(await 取出(zip, "word/styles.xml") || "");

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
    if (文字) 段落們.push({ 級: 標題級[樣式] || 0, 文字 });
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

const 實體 = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function 還原(s) {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (全, 十進, 十六進, 名) => {
    if (十進) return String.fromCodePoint(Number(十進));
    if (十六進) return String.fromCodePoint(parseInt(十六進, 16));
    return 實體[名.toLowerCase()];
  });
}

// 從 zip 取出一個檔案的文字內容，找不到回 null。
// 先從檔尾找「中央目錄結尾」，它記著目錄的位置；目錄裡每一筆記著檔名和資料在哪
async function 取出(zip, 檔名) {
  const 讀2 = (p) => zip[p] | (zip[p + 1] << 8);
  const 讀4 = (p) => (讀2(p) | (讀2(p + 2) << 16)) >>> 0;

  let 尾 = zip.length - 22;
  while (尾 >= 0 && 讀4(尾) !== 0x06054b50) 尾--;
  if (尾 < 0) return null;

  const 筆數 = 讀2(尾 + 10);
  let p = 讀4(尾 + 16);
  for (let i = 0; i < 筆數; i++) {
    if (讀4(p) !== 0x02014b50) return null;
    const 壓縮法 = 讀2(p + 10);
    const 大小 = 讀4(p + 20);
    const 名長 = 讀2(p + 28);
    const 名 = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + 名長));

    if (名 === 檔名) {
      const 本地 = 讀4(p + 42);
      const 起 = 本地 + 30 + 讀2(本地 + 26) + 讀2(本地 + 28);
      const 資料 = zip.subarray(起, 起 + 大小);
      if (壓縮法 === 0) return new TextDecoder().decode(資料);
      if (壓縮法 === 8) return await 解壓(資料);
      return null;
    }
    p += 46 + 名長 + 讀2(p + 30) + 讀2(p + 32);
  }
  return null;
}

async function 解壓(資料) {
  const 流 = new Blob([資料]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return await new Response(流).text();
}
