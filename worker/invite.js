// 邀請卡：卡片、公開活動頁、維護介面、我要參加、Drive 圖片代理。
//
// HTML 不寫在這個檔案裡。card.html 是用 import 進來的純文字，
// 這樣裡面有多少反引號、${}、引號都不會影響 JS。

import CARD_HTML from "./card.html";
import ADMIN_HTML from "./admin.html";
import EVENT_HTML from "./event.html";
import { readSheet, updateCell, appendRow, listFolder, fetchFile, thumbnailUrl,
         標題列, 寫標題列, appendRows, 分頁們, 新增分頁, 刪除列 } from "./google.js";
import { fill, esc, json, notFound, isPreviewBot, 欄名, 產生代碼, 台北時間, 台北日期, 時間鍵, 代入, 連結化, CODE_RE, 教會網站 } from "./lib.js";
import { docx段落, docx圖片 } from "./docx.js";

/* ── 對外的入口 ─────────────────────────────────
   index.js 只認得路徑，剩下的都在這個檔案裡
   ──────────────────────────────────────────────── */

// 一張卡片。查無此人或已停用回 null，讓路由去決定要給什麼 404
export async function 卡片(code, request, env, ctx) {
  const invite = await loadInvite(code, env);
  if (!invite || invite.狀態 === "已停用") return null;

  const html = renderCard(invite, env);

  // 開啟次數：回應送出之後才寫，訪客不用等（規格第 3 節）
  if (!isPreviewBot(request.headers.get("user-agent"))) {
    ctx.waitUntil(countOpen(code, env));
  }

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/* ────────────────────────────────────────────────
   資料層　—— 試算表是資料的家，KV 是它前面那層快取
   ──────────────────────────────────────────────── */

const 分頁 = { 邀請: "邀請名單", 活動: "活動", 模板: "信件模板", 附件: "附件", 設定: "設定檔", 過去: "過去資料" };
const CACHE_TTL = 120; // 秒。只作用在公開卡片；維護介面一律讀即時資料

// 「否」才算停用，空白一律當啟用——欄位沒填不該讓東西消失
const 有效 = (v) => String(v ?? "").trim() !== "否";
const 逗號 = (v) => String(v ?? "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);

async function loadInvite(code, env) {
  const key = `inv:${code}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(key, "json");
    if (hit) return hit;
  }

  const [找到, 設定] = await Promise.all([找邀請(env, code), loadConfig(env)]);
  if (!找到) return null;

  const invite = 組合(找到.r, 設定);
  if (env.CACHE) {
    // 存不進快取（KV 當天的寫入額度用完之類）就算了，卡片照樣要開得起來
    await env.CACHE.put(key, JSON.stringify(invite), { expirationTtl: CACHE_TTL }).catch(() => {});
  }
  return invite;
}

// 活動、模板、附件三張表一起快取。它們被所有邀請共用。
//   公開卡片：KV 快取兩分鐘
//   維護頁：傳 { 短快取: true }，只記在這個 Worker 的記憶體裡 30 秒。
//     以前是每開一次都重讀四張分頁，一分鐘內連開十幾次就會把 Google 的讀取額度用完，
//     那一分鐘裡連卡片都打不開。30 秒的舊資料換來不會把整個系統拖垮
//   會寫入的動作（匯入、新增）：傳 { 即時: true }，一定讀最新的
const 維護頁快取秒 = 30;
let 維護頁快取 = null;   // { cfg, 時 }

// 設定裡多了東西就換號碼。沿用舊的，部署後兩分鐘內會讀到少了新東西的舊設定
const 設定快取鍵 = "cfg:v2";

async function 清設定快取(env) {
  維護頁快取 = null;
  if (env.CACHE) await env.CACHE.delete(設定快取鍵);
}


async function loadConfig(env, { 即時 = false, 短快取 = false } = {}) {
  if (短快取 && 維護頁快取 && Date.now() - 維護頁快取.時 < 維護頁快取秒 * 1000) {
    return 維護頁快取.cfg;
  }
  if (env.CACHE && !即時 && !短快取) {
    const hit = await env.CACHE.get(設定快取鍵, "json");
    if (hit) return hit;
  }

  const [活動, 模板, 附件, 設定列] = await Promise.all([
    readSheet(env, 分頁.活動),
    readSheet(env, 分頁.模板),
    readSheet(env, 分頁.附件),
    // 設定檔分頁是選配的。沒建也不會壞，程式自己有一套預設文案
    readSheet(env, 分頁.設定).catch(() => []),
  ]);

  const 文案 = {};
  for (const r of 設定列) {
    const k = String(r.代號 || "").trim();
    if (k) 文案[k] = String(r.內容 ?? "");
  }

  // 附件沒填檔案 ID 時，從雲端資料夾照檔名補。
  // 這樣維護的人只要把圖丟進資料夾，不用一個一個複製 ID
  const 列資料夾 = async (id) => {
    if (!id) return [];
    try { return await listFolder(env, id); }
    catch (e) { return []; } // 列不出來就算了，有填 ID 的照樣能用
  };

  const [檔案清單, 海報清單, 見證清單] = await Promise.all([
    // 影片列的「檔案」是網址，本來就不是 ID，不能拿它來判斷要不要列資料夾
    附件.some((a) => !是影片(a) && !是ID(a.檔案)) ? 列資料夾(env.ATTACH_FOLDER) : [],
    活動.some((e) => e.海報 && !是ID(e.海報)) ? 列資料夾(env.POSTER_FOLDER) : [],
    // 活動回顧的見證。福音組把 FB 專頁的見證稿放這裡，檔名帶日期
    列資料夾(env.TESTIMONY_FOLDER),
  ]);

  // 影片沒填名稱就去 YouTube 問一次標題。問到的存三十天——
  // 標題幾乎不會變，沒必要每次組設定檔都去敲一次
  await Promise.all(附件
    .filter((a) => 是影片(a) && !String(a.名稱 || "").trim())
    .map(async (a) => {
      const id = 影片ID(逗號(a.檔案)[0]);
      if (id) a.名稱 = await 影片標題(env, id);
    }));

  const cfg = { 活動, 模板, 附件, 文案, 檔案清單, 海報清單, 見證清單 };
  維護頁快取 = { cfg, 時: Date.now() };   // 剛讀到的就是最新的，維護頁也順便用
  if (env.CACHE) {
    await env.CACHE.put(設定快取鍵, JSON.stringify(cfg), { expirationTtl: CACHE_TTL }).catch(() => {});
  }
  return cfg;
}

function 組合(r, cfg) {
  const 活動 = 逗號(r.活動)
    .map((代號) => cfg.活動.find((e) => e.活動代號 === 代號))
    .filter((e) => e && 有效(e.啟用))
    .map((e) => ({ ...e, 海報: 解析檔案(e.海報, cfg.海報清單) }));

  const 模板 = cfg.模板.find((t) => t.模板代號 === r.信件模板 && 有效(t.啟用));
  const 信件內文 = 模板 ? String(模板.內文).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean) : [];

  // 附件欄只認見證。以前影片也是逐張勾、寫在這一欄，現在不讀了——
  // 舊資料裡的影片代號留著也不會重複出現
  const 附件 = 逗號(r.附件)
    .map((代號) => cfg.附件.find((a) => a.附件代號 === 代號))
    .filter((a) => a && 有效(a.啟用) && !是影片(a))
    .map((a) => ({
      名稱: a.名稱,
      說明: a.說明,
      類型: a.類型,
      檔案: a.檔案
        ? 逗號(a.檔案).map((v) => 解析檔案(v, cfg.檔案清單)).filter(Boolean)
        : 依檔名找(cfg.檔案清單, a),
      原始檔: a.原始檔 || 找PDF(cfg.檔案清單, a),
    }));

  const 影片 = 介紹影片(cfg);

  return {
    代碼: r.代碼,
    _row: r._row,
    對象姓名: r.對象姓名,
    稱呼: r.稱呼,
    邀請人: r.邀請人,
    狀態: r.狀態,
    個人化開場: r.個人化開場,
    客製內文: r.客製內文,
    開啟次數: Number(r.開啟次數) || 0,
    活動,
    附件,
    影片,
    信件內文,
    文案: cfg.文案 || {},
  };
}

// 公開的 oEmbed，不用金鑰。抓不到（影片被設私人或下架）就回空字串，
// 讓畫面退回只顯示縮圖和連結，不要整張卡片跟著壞
async function 影片標題(env, id) {
  const key = `yt:${id}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(key);
    if (hit) return hit;
  }
  try {
    const r = await fetch(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`
    );
    if (!r.ok) return "";
    const d = await r.json();
    const t = String(d.title || "").trim();
    if (t && env.CACHE) await env.CACHE.put(key, t, { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {});

    return t;
  } catch (e) {
    return "";
  }
}

const 是影片 = (a) => String(a && a.類型 || "").trim().toUpperCase() === "YOUTUBE";

// 介紹影片每一張卡片、每一個活動頁都一樣：附件分頁裡類型是 YouTube、啟用的，照試算表的順序全放。
// 要換影片就去改那幾列的「啟用」，不用動程式
function 介紹影片(cfg) {
  return cfg.附件
    .filter((a) => 是影片(a) && 有效(a.啟用))
    .map((a) => ({ 名稱: a.名稱, 說明: a.說明, 影片: 逗號(a.檔案).map(影片ID).filter(Boolean) }))
    .filter((a) => a.影片.length);
}

// 影片上面那段話放設定檔，跟影片的「啟用」一樣在試算表維護——換了影片，說明也在同一個地方改。
// 一行一段；留白就不顯示
function 影片說明們(詞) {
  return String(文案(詞, "影片說明", {})).split("\n").map((s) => s.trim()).filter(Boolean);
}

// 一區影片：先放縮圖，點了才載入播放器（card.html、event.html 裡的程式負責）。
// 影片們是 [{ 名稱, 說明, 影片: [YouTube ID…] }]，說明們是影片上面那幾段話
function 影片區HTML(標題, 說明們, 影片們) {
  if (!影片們.length) return "";
  return `
  <div class="sec">
    <div class="sec-h">${esc(標題)}</div>
    ${說明們.length ? `<div class="vdesc">${說明們.map((p) => `<p>${連結化(p)}</p>`).join("")}</div>` : ""}
    <div class="vids">${影片們.map((a) => (a.影片 || []).map((id) => `
      <div class="vid" data-yt="${esc(id)}">
        <div class="vbox">
          <img src="https://i.ytimg.com/vi/${esc(id)}/hqdefault.jpg" alt="" loading="lazy">
          <span class="vplay" role="button" aria-label="播放 ${esc(a.名稱 || "影片")}"></span>
        </div>
        ${a.名稱 || a.說明 ? `<div class="vname">${esc(a.名稱 || "")}${
          // 說明欄可以放完整版的網址。頁面裡播放看不到 YouTube 的說明欄，連結要放在這裡才點得到
          a.說明 ? `<span class="vs">${連結化(a.說明)}</span>` : ""}</div>` : ""}

      </div>`).join("")).join("")}</div>
  </div>`;
}

// 貼進來的可能是 youtu.be/xxx、watch?v=xxx、/embed/xxx、/shorts/xxx，
// 後面常常還跟著 ?si= 之類的追蹤參數。只要那 11 碼
function 影片ID(值) {
  const v = String(值 ?? "").trim();
  if (!v) return "";
  if (/^[\w-]{11}$/.test(v)) return v;              // 直接貼 ID 也認
  const m = v.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : "";
}

// 雲端硬碟的檔案 ID 長這樣：25 個字以上的英數與 - _
const 是ID = (v) => /^[\w-]{25,}$/.test(String(v ?? "").trim());

// 「海報」和「檔案」欄可以填三種東西，維護的人用哪種順手就用哪種：
//   1. 檔案 ID
//   2. 雲端硬碟的分享連結（貼上就好，程式自己抽 ID）
//   3. 檔名開頭，例如 2026-09-20 —— 海報資料夾本來就用日期當檔名
function 解析檔案(值, 清單) {
  const v = String(值 ?? "").trim();
  if (!v) return "";
  if (是ID(v)) return v;

  const 連結 = v.match(/\/d\/([\w-]{25,})|[?&]id=([\w-]{25,})/);
  if (連結) return 連結[1] || 連結[2];

  const f = (清單 || []).find((x) => x.name.startsWith(v));
  return f ? f.id : "";
}

// 檔名以附件代號或名稱開頭的圖片，依檔名排序就是頁序
function 依檔名找(清單, a) {
  const 前綴 = [a.附件代號, a.名稱].filter(Boolean);
  return 清單
    .filter((f) => f.mimeType?.startsWith("image/") && 前綴.some((p) => f.name.startsWith(p)))
    .map((f) => f.id);
}

function 找PDF(清單, a) {
  const 前綴 = [a.附件代號, a.名稱].filter(Boolean);
  const f = 清單.find((x) => x.mimeType === "application/pdf" && 前綴.some((p) => x.name.startsWith(p)));
  return f ? f.id : "";
}

/* ── 過去資料 ─────────────────────────────────────
   活動日期都過了的邀請卡，搬到「過去資料」分頁，邀請名單才不會越來越長。
   搬走之後連結照樣打得開：找卡片時邀請名單找不到，就去過去資料找
   ──────────────────────────────────────────────── */

// 這場活動過了沒。看「海報活動日期」（機器讀的那一欄），沒填就當還沒過
const 過去了 = (e) => {
  const d = String((e && e.海報活動日期) || "").trim();
  return !!d && d < 台北日期();
};

async function 找邀請(env, code) {
  const 同 = (x) => String(x.代碼 || "").toLowerCase() === code;
  const 列 = await readSheet(env, 分頁.邀請);
  const r = 列.find(同);
  if (r) return { r, 分頁: 分頁.邀請 };
  const 舊 = await readSheet(env, 分頁.過去).catch(() => []);   // 還沒搬過就沒有這張分頁
  const r2 = 舊.find(同);
  return r2 ? { r: r2, 分頁: 分頁.過去 } : null;
}

// 搬的條件：這張卡片邀的活動「全部」都過了。邀兩場、還有一場沒到的不搬；
// 沒勾任何活動的也不搬——無從判斷它算不算過去
async function 搬過去資料(env, cfg) {
  const 過了 = new Set(cfg.活動.filter(過去了).map((e) => e.活動代號));
  if (!過了.size) return { 搬了: [] };

  const 列 = await readSheet(env, 分頁.邀請);
  const 要搬 = 列.filter((r) => {
    const 邀 = 逗號(r.活動);
    return r.代碼 && 邀.length && 邀.every((c) => 過了.has(c));
  });
  if (!要搬.length) return { 搬了: [] };

  // 1. 過去資料分頁和欄位。邀請名單有的欄位這裡都要有，不然搬過來那一欄就不見了
  const 表們 = await 分頁們(env);
  const 名單表 = 表們.find((t) => t.title === 分頁.邀請);
  if (!名單表) throw new Error("找不到邀請名單分頁");
  if (!表們.some((t) => t.title === 分頁.過去)) await 新增分頁(env, 分頁.過去);

  const 名單標題 = (await 標題列(env, 分頁.邀請)).filter(Boolean);
  let 舊標題 = await 標題列(env, 分頁.過去);
  const 要的 = [...名單標題, "搬移時間"];
  if (!舊標題.some(Boolean)) {
    await 寫標題列(env, 分頁.過去, 要的);
  } else {
    const 少的 = 要的.filter((h) => !舊標題.includes(h));
    if (少的.length) await 寫標題列(env, 分頁.過去, [...舊標題, ...少的]);
  }

  // 2. 先複製過去，確認列數對了才往下
  const 時間 = 台北時間();
  const 寫了 = await appendRows(env, 分頁.過去, 要搬.map((r) => ({ ...r, 搬移時間: 時間 })));
  if (寫了 !== 要搬.length) throw new Error(`複製到過去資料只寫進 ${寫了} 列（應該 ${要搬.length} 列），沒有刪原本的`);

  // 3. 再刪原本的。刪之前重讀一次，確認那一列還是同一個代碼——
  //    這中間有人在試算表刪了別的列，列號就會位移，不核對會刪到別人
  const 現在 = await readSheet(env, 分頁.邀請);
  const 對得上 = 要搬.filter((r) => (現在.find((x) => x._row === r._row) || {}).代碼 === r.代碼);
  await 刪除列(env, 名單表.sheetId, 對得上.map((r) => r._row));

  return { 搬了: 要搬, 沒刪: 要搬.length - 對得上.length };
}

/* ── 開啟次數（規格第 3 節）───────────────────── */

async function countOpen(code, env) {
  try {
    // 列號和次數都用「現在」讀到的，不用快取裡的。
    // 快取是兩分鐘前的樣子：這中間有人在試算表刪了一列，
    // 快取裡的列號就會指到下一個人，次數會記到別人頭上
    // 搬到「過去資料」的卡片照樣會被打開，次數就記在那一張分頁
    const 找到 = await 找邀請(env, code);
    if (!找到) return;
    const { r, 分頁: 在 } = 找到;


    // 欄位位置寫死在這裡不安全（欄可能被搬動），所以照標題找欄
    const 標題 = Object.keys(r).filter((k) => k !== "_row");
    const 欄 = (名) => {
      const i = 標題.indexOf(名);
      return i < 0 ? null : 欄名(i);
    };

    const c1 = 欄("開啟次數");
    const c2 = 欄("最後開啟");
    if (c1) await updateCell(env, 在, `${c1}${r._row}`, (Number(r.開啟次數) || 0) + 1);
    if (c2) await updateCell(env, 在, `${c2}${r._row}`, 台北時間());
  } catch (e) {
    // 計數失敗不該影響任何人看卡片
  }
}

/* ── 文案（設定檔分頁）─────────────────────────
   卡片上的字句放試算表，改字不用改程式、不用重新部署。
   沒建分頁或某一則沒填，就用這裡的預設值
   ──────────────────────────────────────────────── */

const 預設文案 = {
  參加按鈕: "我要參加",
  "參加按鈕-多場": "我要參加．{活動}",
  回覆確認: "已經收到了，{邀請人}會再跟你聯絡　🙏",
  "回覆確認-多場": "{活動}　已經收到了 🙏",
  地圖按鈕: "查看地圖",
  附件標題: "Testimony",
  影片標題: "影片",
  // 信件模板下拉的最後一個選項「不套用——只用下面的開場白」。填「否」就不給選
  允許不套用模板: "是",
  // 整個系統的開關：填「否」就所有卡片都不放。只是不顯示，邀請名單裡的資料都還在
  附影片: "是",
  附附件: "是",

  稱呼建議: "阿姨,叔叔,伯父,伯母,學長,學姐,女兒,女婿",
  預設地點: "黎明教會",
  邀請開頭: "{邀請人} 誠摯邀請你",
  署名: "你的朋友　{邀請人}　敬上",
  LINE訊息: "{對象全稱}平安，我是{邀請人}。\n誠摯邀請你參加{活動}，這是給你的邀請卡：\n{網址}",
};

function 文案(來源, 代號, 變數) {
  const 樣板 = (來源 && 來源[代號]) || 預設文案[代號] || "";
  return 代入(樣板, 變數 || {});
}

// 設定檔裡的是／否開關。跟各分頁的「啟用」同一套規則：只有「否」算關
const 開 = (來源, 代號) => String(文案(來源, 代號, {})).trim() !== "否";

// 「用 LINE 傳送」帶的那段話。名單列表和剛新增完都用這一個。
// 稱謂已經拿掉了：{對象全稱} 跟 {對象} 一樣，留著是因為設定檔裡的訊息還在用它
function 叫法(r) {
  return String(r.稱呼 || "").trim() || String(r.對象姓名 || "").trim();
}

function LINE訊息(詞, r, 活動名, 網址) {
  return 文案(詞, "LINE訊息", {
    對象: 叫法(r),
    稱謂: "",
    對象全稱: 叫法(r),
    邀請人: r.邀請人,
    活動: 活動名,
    網址,
  });
}

/* ────────────────────────────────────────────────
   渲染
   ──────────────────────────────────────────────── */

function renderCard(inv, env) {
  const 詞 = inv.文案;                  // 設定檔分頁的文案，附件區與按鈕都會用到

  // 稱呼是「卡片上怎麼叫他」，對象姓名是「名單上他是誰」——兩件事。
  // 填了稱呼就用它，沒填就用姓名。不接稱謂：那個欄位大家一直搞不懂，拿掉了
  const 全名 = esc(叫法(inv));
  const 邀請人 = esc(inv.邀請人);
  const 活動 = inv.活動 || [];
  const 首場 = 活動[0];

  // 開場白永遠在最前面，後面接信件本文——本文可能是模板，
  // 也可能是新增當下就改過的版本（客製內文）
  const 本文 = inv.客製內文
    ? String(inv.客製內文).split(/\n\s*\n/)
    : inv.信件內文 || [];
  const 信 = [inv.個人化開場, ...本文].filter(Boolean).map((p, i) => {
    // 先逃脫整段，再把變數換成 <mark>——順序反了就等於開放試算表注入 HTML
    const 內容 = esc(p)
      .replace(/\{對象\}/g, `<mark>${全名}</mark>`)
      .replace(/\{對象全稱\}/g, `<mark>${全名}</mark>`)
      .replace(/\{邀請人\}/g, `<mark>${邀請人}</mark>`);
    return i === 0 ? `<p class="salut">${內容}</p>` : `<p>${內容}</p>`;
  }).join("\n      ");

  const 活動區 = 活動.map((ev) => `
  <div class="sec">
    <div class="sec-h">Event</div>
    ${ev.海報 ? `<img class="poster" src="/img/${esc(ev.海報)}" alt="${esc(ev.名稱)}海報" loading="lazy">` : ""}
    <div class="ev">
      <div class="ev-name">${esc(ev.名稱)}</div>
      <dl>
        <dt>日期</dt><dd>${esc(ev.日期)}</dd>
        <dt>時間</dt><dd>${esc(ev.時間)}</dd>
        <dt>地點</dt><dd>${esc(ev.地點)}</dd>
      </dl>
      ${ev.標語 ? `<div class="tag">${ev.標語}</div>` : ""}
      ${過去了(ev) ? `<div class="ended">這場活動已經結束了</div>` : ""}
    </div>
  </div>`).join("\n");

  // 影片集中成一個區塊；見證附件維持原本的一份一區
  const 影片區 = 開(詞, "附影片")
    ? 影片區HTML(文案(詞, "影片標題", {}), 影片說明們(詞), inv.影片 || [])
    : "";

  const 附件區 = (開(詞, "附附件") ? inv.附件 || [] : []).map((a) => {
    const 頁 = a.類型 === "圖片集" && Array.isArray(a.檔案)
      ? `<div class="pages">${a.檔案
          .map((id, n) => `<img src="/img/${esc(id)}" alt="${esc(a.名稱)} 第 ${n + 1} 頁" loading="lazy">`)
          .join("")}</div>`
      : "";
    // PDF 走 Google 的預覽頁，不走自家代理：
    // 這些見證是 6 頁掃描、單檔十幾 MB，整份丟給手機下載要等十幾秒。
    // Drive 的檢視器會逐頁串流，點下去就看得到第一頁
    const 主檔 = a.原始檔 || (a.類型 !== "圖片集" ? (a.檔案 || [])[0] : "");
    const 下載 = 主檔
      ? `<a class="attach-card" href="https://drive.google.com/file/d/${esc(主檔)}/preview" target="_blank" rel="noopener">
        <div class="peek"><img src="/thumb/${esc(主檔)}" alt="${esc(a.名稱)} 第一頁" loading="lazy"></div>
        <div class="attach">
          <div class="ic">📖</div>
          <div><div class="t">${esc(a.名稱)}</div><div class="s">${esc(a.說明 || "點開閱讀全文")}</div></div>
        </div>
      </a>`
      : "";
    return `
  <div class="sec">
    <div class="sec-h">${esc(文案(詞, "附件標題", {}))}</div>
    ${頁 ? `<div class="ev-name">${esc(a.名稱)}</div>` : ""}
    ${頁}
    ${下載}
  </div>`;
  }).join("\n");

  const 活動名 = 活動.map((e) => e.名稱).join("、");

  // 一場一顆按鈕。複選時要知道他答應的是哪一場，只寫「我要參加」等於沒寫。
  // 已經結束的場次不給按
  const 還能報 = 活動.filter((ev) => !過去了(ev));
  const 參加鈕 = (活動.length ? 還能報 : [null]).map((ev) => {
    const 代號 = ev ? esc(ev.活動代號) : "";
    const 單場 = !ev || 還能報.length === 1;
    const 變數 = { 邀請人, 對象: 全名, 活動: ev ? esc(ev.名稱) : "" };
    const 字 = 文案(詞, 單場 ? "參加按鈕" : "參加按鈕-多場", 變數);
    const 確認 = 文案(詞, 單場 ? "回覆確認" : "回覆確認-多場", 變數);
    return `<div class="joinbox">
        <button class="btn btn-1 join" type="button"
                data-code="${esc(inv.代碼 || "")}" data-ev="${代號}">${字}</button>
        <div class="joined" hidden>${確認}</div>
      </div>`;
  }).join("\n      ");

  return fill(CARD_HTML, {
    code: esc(inv.代碼 || ""),
    joinButtons: 參加鈕,
    inviteLead: 文案(詞, "邀請開頭", { 邀請人: `<b>${邀請人}</b>` }),
    sign: 文案(詞, "署名", { 邀請人: `<mark>${邀請人}</mark>` }),
    mapLabel: esc(文案(詞, "地圖按鈕", {})),
    churchSite: esc(教會網站(env)),
    pageTitle: `${inv.邀請人} 邀請你參加${首場 ? 首場.名稱 : "聚會"}`,
    ogTitle: `${inv.邀請人} 邀請你參加${活動名 || "聚會"}`,
    ogDesc: 首場 ? `${首場.日期} ${首場.時間}　${首場.地點}` : "",
    ogImage: 首場 && 首場.海報 ? `${env.SITE_ORIGIN || ""}/img/${首場.海報}` : "",
    churchEn: esc(env.CHURCH_NAME_EN || "TRUE JESUS CHURCH"),
    churchZh: esc(env.CHURCH_NAME || "真耶穌教會　黎明教會"),
    churchMeta: `${esc(env.CHURCH_ADDRESS || "")}<br>${esc(env.CHURCH_PHONE || "")}`,
    churchPhone: esc(env.CHURCH_PHONE || ""),
    who: 全名,
    from: 邀請人,
    letter: 信,
    events: 活動區,
    videos: 影片區,
    attachments: 附件區,
    mapUrl: esc(env.CHURCH_MAP || "#"),
  });
}

// {{名稱}} 換成對應的值。值已經是最終 HTML，這裡不再逃脫
/* ────────────────────────────────────────────────
   公開活動頁　—— 給社群分享用，一個人的資料都沒有
   ──────────────────────────────────────────────── */

// 這場活動的見證檔。「見證檔」欄有填就照填的（檔案 ID、分享連結或檔名開頭，逗號分開）；
// 沒填就找見證資料夾裡檔名帶這場日期的 Word 檔，例如「黃柏翰FB專頁定稿(20261024).docx」
function 找見證(e, cfg) {
  const 清單 = (cfg.見證清單 || []).filter((f) => /\.docx$/i.test(f.name));

  const 指定 = 逗號(e.見證檔);
  if (指定.length) {
    return 指定
      .map((v) => 解析檔案(v, 清單))
      .filter(Boolean)
      .map((id) => 清單.find((f) => f.id === id) || { id, name: "" });
  }

  const 日期 = String(e.海報活動日期 || "").trim().replace(/-/g, "");
  if (!日期) return [];
  return 清單.filter((f) => {
    const 檔名日期們 = [...f.name.matchAll(/(20\d{2})[-.]?(\d{2})[-.]?(\d{2})/g)].map((m) => m[1] + m[2] + m[3]);
    return 檔名日期們.includes(日期);
  });
}

// 回傳每一篇見證的段落（docx段落 的格式）。讀不到的那篇就跳過，不讓整頁打不開
async function 讀見證們(e, cfg, env) {
  const 結果 = [];
  for (const f of 找見證(e, cfg)) {
    try {
      const 段落們 = await 見證內容(f, env);
      if (段落們.length) {
        結果.push(段落們.map((s, n) => (s.圖 ? { ...s, 網址: `/wit/${f.id}/${檔案版本(f)}/${n}` } : s)));
      }
    } catch (err) {
      console.error("見證檔讀不到", f.id, f.name, err && err.message);
    }
  }
  return 結果;
}

// Word 檔轉好的段落存三十天。快取名稱帶檔案的修改時間，檔案一改就會重新轉
const 檔案版本 = (f) => String(f.modifiedTime || "").replace(/\D/g, "") || "0";
// 段落的格式改了就換號碼（v2：多了圖片），不然會讀到以前存的、沒有圖片的
const 見證快取鍵 = (id, 版本) => `wit:v2:${id}:${版本}`;

async function 見證內容(f, env) {
  const key = 見證快取鍵(f.id, 檔案版本(f));
  if (env.CACHE) {
    const hit = await env.CACHE.get(key, "json");
    if (hit) return hit;
  }

  const res = await fetchFile(env, f.id);
  if (!res.ok) throw new Error(`下載失敗 ${res.status}`);
  const 段落們 = await docx段落(await res.arrayBuffer());

  if (env.CACHE) {
    await env.CACHE.put(key, JSON.stringify(段落們), { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {});
  }
  return 段落們;
}

// 見證裡的一張圖：/wit/<檔案 ID>/<版本>/<第幾段>。
// 只給得出「某一場活動的見證」裡的圖，不能拿來讀別的檔案
export async function 見證圖片(path, env, ctx) {
  const 沒有 = () => new Response("Not found", { status: 404 });
  const m = path.match(/^([\w-]{10,})\/(\d+)\/(\d+)$/);
  if (!m) return 沒有();
  const [, id, 版本, n] = m;

  const cache = caches.default;
  const key = new Request(`https://wit.local/${id}/${版本}/${n}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  // 頁面打開時已經轉好存著了。剛好過期才重新轉
  let 段落們 = env.CACHE ? await env.CACHE.get(見證快取鍵(id, 版本), "json") : null;
  if (!段落們) {
    const cfg = await loadConfig(env);
    const f = cfg.活動.filter(過去了).flatMap((e) => 找見證(e, cfg)).find((x) => x.id === id);
    if (!f || 檔案版本(f) !== 版本) return 沒有();
    段落們 = await 見證內容(f, env);
  }
  const 圖 = (段落們[n] || {}).圖;
  if (!圖) return 沒有();

  const res = await fetchFile(env, id, `bytes=${圖.起}-${圖.起 + 圖.大小 - 1}`);
  if (!res.ok) return new Response("圖片讀不到", { status: 502 });
  let 片段 = new Uint8Array(await res.arrayBuffer());
  // 206 是只給那一段；200 代表整份都給了，自己切
  if (res.status !== 206) 片段 = 片段.subarray(圖.起, 圖.起 + 圖.大小);

  const 好的 = await docx圖片(片段, 圖.壓縮法).catch(() => null);
  if (!好的) return 沒有();

  const 回 = new Response(好的.資料, {
    headers: { "content-type": 好的.類型, "cache-control": "public, max-age=86400" },
  });
  ctx.waitUntil(cache.put(key, 回.clone()));
  return 回;
}

function 見證HTML(段落們) {
  return 段落們.map((s) => {
    if (s.圖) return `<img src="${esc(s.網址)}" alt="見證圖片" loading="lazy">`;
    const 字 = esc(s.文字).replace(/\n/g, "<br>");
    if (s.級 === 1) return `<h2 class="w1">${字}</h2>`;
    if (s.級 === 2) return `<h3 class="w2">${字}</h3>`;
    if (s.級 === 3) return `<h4 class="w3">${字}</h4>`;
    return `<p>${字}</p>`;
  }).join("\n");
}

// 見證太長，一次全部攤開手機要捲很久，所以切成一頁一頁。
// 盡量在標題的地方換頁；一節太長才在小標題或段落之間切，不會切在段落中間，標題也不會落在頁尾
function 分頁見證(段落們) {
  const 頁們 = [];
  let 頁 = [];
  let 字數 = 0;
  for (const s of 段落們) {
    const 長 = s.圖 ? 150 : s.文字.length; // 一張圖大約佔 150 字的高度
    const 前 = 頁[頁.length - 1];
    // 標題不能落在頁尾；圖下面的短句多半是圖說，要跟圖同一頁
    const 不能分開 = 前 && (前.級 > 0 || (前.圖 && s.級 === 0 && 長 < 60));
    const 該換頁 =
      s.級 === 1 || s.級 === 2 ? 字數 >= 300 :
      s.級 === 3 ? 字數 >= 500 :
      字數 + 長 > 1000;
    if (前 && !不能分開 && 該換頁) {
      頁們.push(頁);
      頁 = [];
      字數 = 0;
    }
    頁.push(s);
    字數 += 長;
  }
  // 最後只剩一兩段就併回前一頁，免得按了下一頁只看到兩行
  if (頁們.length && 字數 < 200) 頁們[頁們.length - 1].push(...頁);
  else if (頁.length) 頁們.push(頁);
  return 頁們;
}

function 見證區HTML(段落們) {
  const 頁們 = 分頁見證(段落們);
  if (頁們.length < 2) {
    return `
    <div class="sec wit">
      <div class="sec-h">見證分享</div>
      ${見證HTML(段落們)}
    </div>`;
  }
  return `
    <div class="sec wit">
      <div class="sec-h">見證分享</div>
      ${頁們.map((頁, i) => `<div class="pg${i === 0 ? " on" : ""}">${見證HTML(頁)}</div>`).join("\n")}
      <div class="pgnav">
        <button type="button" class="btn btn-2 pgprev" disabled>上一頁</button>
        <span class="pgno" aria-live="polite">1 / ${頁們.length}</span>
        <button type="button" class="btn pgnext">下一頁</button>
      </div>
    </div>`;
}

// 活動分頁「影片」欄填的 YouTube 網址（逗號分開），一部一區。名稱去 YouTube 問
async function 這場的影片(e, env) {
  const ids = 逗號(e.影片).map(影片ID).filter(Boolean);
  return Promise.all(ids.map(async (id) => ({ 名稱: await 影片標題(env, id), 說明: "", 影片: [id] })));
}

export async function eventPage(代號, env) {
  const cfg = await loadConfig(env);
  const e = cfg.活動.find((x) => x.活動代號 === 代號);
  if (!e || !有效(e.啟用)) return notFound(env);

  const 海報 = 解析檔案(e.海報, cfg.海報清單);
  const 站台 = env.SITE_ORIGIN || "";
  const 結束了 = 過去了(e);

  // 活動回顧：活動過了，又有見證或這場的影片，同一個網址就改成回顧。
  // 見證只在活動過後才找——檔名日期對到的是這場的見證，活動前不會有
  const 見證們 = 結束了 ? await 讀見證們(e, cfg, env) : [];
  const 活動影片們 = await 這場的影片(e, env);
  const 回顧 = 結束了 && (見證們.length > 0 || 活動影片們.length > 0);

  // 預覽說明放第一篇見證的題目；沒有見證就放日期
  const 見證題目 = 見證們.length ? (見證們[0].find((s) => s.級 === 1) || 見證們[0].find((s) => s.文字) || {}).文字 : "";
  const 名稱 = 回顧 ? `活動回顧｜${e.名稱}` : e.名稱;

  const 介紹 = 開(cfg.文案, "附影片")
    ? 影片區HTML(文案(cfg.文案, "影片標題", {}), 影片說明們(cfg.文案), 介紹影片(cfg))
    : "";

  const html = fill(EVENT_HTML, {
    pageTitle: `${esc(名稱)}｜${esc(env.CHURCH_NAME || "")}`,
    ogTitle: esc(名稱),
    ogDesc: esc(見證題目 || [e.日期, e.時間, e.地點].filter(Boolean).join("　")),
    ogImage: 海報 ? `${站台}/img/${esc(海報)}` : "",

    coverLabel: 回顧 ? "活動回顧" : "誠摯邀請",
    posterImg: 海報
      ? `<img class="poster" src="/img/${esc(海報)}" alt="${esc(e.名稱)}海報">`
      : "",
    endedNote: 結束了
      ? `<div class="ended">${回顧 ? "這場活動已經結束了，下面是活動回顧" : "這場活動已經結束了"}</div>`
      : "",

    name: esc(e.名稱),
    // 標語欄允許 <br> 控制斷行，跟卡片上的處理一致
    tagline: e.標語 ? `<div class="tag">${e.標語}</div>` : "",
    date: esc(e.日期 || ""),
    time: esc(e.時間 || ""),
    place: esc(e.地點 || ""),

    // 活動過了就不用再找路，整區拿掉
    mapSection: 結束了 ? "" : `
    <div class="sec">
      <div class="cta">
        <a class="btn btn-2" href="${esc(e.地圖連結 || env.CHURCH_MAP || "#")}" target="_blank" rel="noopener">${esc(文案(cfg.文案, "地圖按鈕", {}))}</a>
      </div>
    </div>`,

    testimony: 見證們.map(見證區HTML).join(""),
    videos: 影片區HTML("活動影片", [], 活動影片們) + 介紹,

    churchEn: esc(env.CHURCH_NAME_EN || ""),
    churchZh: esc(env.CHURCH_NAME || ""),
    churchAddress: esc(env.CHURCH_ADDRESS || ""),
    churchPhone: esc(env.CHURCH_PHONE || ""),
    churchSite: esc(教會網站(env)),
  });

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

/* ────────────────────────────────────────────────
   維護介面　—— 新增邀請、複製連結、用 LINE 傳送、停用
   ──────────────────────────────────────────────── */

export async function adminPage(url, env) {
  const 站台 = env.SITE_ORIGIN || url.origin;

  const 重整 = url.searchParams.get("refresh") === "1";
  if (重整 && env.CACHE) {
    const 列 = await readSheet(env, 分頁.邀請);
    await Promise.all([
      清設定快取(env),
      ...列.map((r) => env.CACHE.delete(`inv:${String(r.代碼 || "").toLowerCase()}`)),
    ]);
  }

  // 按「從海報資料夾匯入活動」時，順便把活動都過了的邀請卡搬到過去資料。
  // 要在讀名單之前搬，下面列出來的才是搬完的樣子
  const 要匯入 = url.searchParams.get("import") === "1";
  let 搬移訊息 = "";
  if (要匯入) {
    try {
      const { 搬了, 沒刪 } = await 搬過去資料(env, await loadConfig(env, { 即時: true }));
      if (搬了.length) {
        搬移訊息 = `<div class="ask" style="text-align:left">
          已經把 ${搬了.length} 張活動都結束了的邀請卡搬到「過去資料」分頁，連結照樣打得開：<br>
          <span style="font-size:.85rem">${搬了.map((r) => esc(`${r.對象姓名}（${r.邀請人}）`)).join("、")}</span>
          ${沒刪 ? `<br><b>其中 ${沒刪} 張已複製過去，但邀請名單裡的那一列位置變了，沒有刪，請到試算表確認</b>` : ""}
        </div>`;
      }
    } catch (e) {
      搬移訊息 = `<div class="ask" style="text-align:left">搬到過去資料時出了問題，這次沒有搬：${esc(e.message)}</div>`;
    }
  }

  // 名單本身每次都讀最新的（那是這一頁的主角）；活動、模板、附件、設定檔走 30 秒的短快取。
  // 按「重新整理快取」時一律重讀
  const [全部, cfg] = await Promise.all([
    readSheet(env, 分頁.邀請),
    loadConfig(env, 重整 ? { 即時: true } : { 短快取: true }),
  ]);


  // 邀請人清單先算出來，這是唯一會無條件出現在頁面上的名單
  const 邀請人們 = [...全部.reduce((m, r) => {
    const n = String(r.邀請人 || "").trim();
    if (n) m.set(n, (m.get(n) || 0) + 1);
    return m;
  }, new Map())].sort((a, b) => b[1] - a[1]);

  // 沒指定邀請人就什麼都不列。名單是別人的個資，不該一打開就攤在畫面上
  const 查詢 = String(url.searchParams.get("from") || "").trim();
  // 依「建立時間」新的在最上面：剛新增完跳回這一頁，要一眼看到自己剛建的那一筆。
  // 時間先補零再比（舊資料是 2026/9/24 這種寫法）；空白的排最後，同時間再照列號
  const 列 = 查詢
    ? 全部.filter((r) => String(r.邀請人 || "").trim() === 查詢)
        .sort((a, b) => 時間鍵(b.建立時間).localeCompare(時間鍵(a.建立時間)) || b._row - a._row)
    : [];



  const rows = 列
    .filter((r) => r.代碼)
    .map((r) => {
      const inv = 組合(r, cfg);
      const 網址 = `${站台}/${r.代碼}`;
      const 活動名 = inv.活動.map((e) => e.名稱).join("、") || "聚會";
      const 訊息 = LINE訊息(cfg.文案, r, 活動名, 網址);

      const 停用了 = r.狀態 === "已停用";
      const 狀態類 = r.狀態 === "已發送" ? "sent" : 停用了 ? "off" : "";
      const 次數 = Number(r.開啟次數) || 0;

      return `
  <div class="card${停用了 ? " off" : ""}">
    <div class="top">
      <span class="who">${esc(r.對象姓名)}</span>
      ${r.稱呼 ? `<span class="pill">卡片上叫「${esc(r.稱呼)}」</span>` : ""}
      <span class="pill ${狀態類}">${esc(r.狀態 || "草稿")}</span>
      ${次數 ? `<span class="pill opened">開啟 ${次數} 次</span>` : ""}
      ${逗號(r.回覆).map((v) => {
        const e = cfg.活動.find((x) => x.活動代號 === v);
        // 沒勾活動的卡片，回覆欄記的是字面上的「我要參加」
        return `<span class="pill join">${e ? `參加 ${esc(e.名稱)}` : esc(v === "我要參加" ? v : `參加 ${v}`)}</span>`;
      }).join("")}
    </div>
    <div class="meta">${esc(r.邀請人)} 邀請　·　${esc(活動名)}${
      inv.附件.length ? `　·　附 ${esc(inv.附件[0].名稱)}` : ""
    }</div>
    <div class="url">${esc(網址)}</div>
    <div class="acts">
      <a class="lnk" href="${esc(網址)}" target="_blank" rel="noopener">預覽</a>
      <a class="lnk" href="/admin?from=${encodeURIComponent(r.邀請人 || "")}&edit=${encodeURIComponent(r.代碼)}#f">修改</a>
      <a class="lnk" href="https://line.me/R/msg/text/?${encodeURIComponent(訊息)}"
         target="_blank" rel="noopener">用 LINE 傳送</a>
      <button data-copy="${esc(訊息)}">複製訊息</button>
      ${停用了
        ? `<button data-act="草稿" data-code="${esc(r.代碼)}">恢復</button>`
        : `<button data-act="已發送" data-code="${esc(r.代碼)}">標記已發送</button>
      <button data-act="已停用" data-code="${esc(r.代碼)}">停用</button>`}
    </div>
  </div>`;
    })
    .join("\n");

  const 啟用中 = (清單) => 清單.filter((x) => 有效(x.啟用));

  // 活動日期過了就不該再出現在勾選清單裡。沒填日期的一律保留——
  // 少填一個欄位不該讓活動憑空消失
  const 今天 = 台北日期();
  const 還沒過 = (e) => {
    const d = String(e.海報活動日期 || "").trim();
    return !d || d >= 今天;
  };

  // 匯入面板只在按下按鈕後出現，平常不打擾
  let 匯入面板 = "";
  if (要匯入) {
    const { 可匯入, 檔名不符 } = await 海報候選(env, cfg);
    匯入面板 = `
      <div class="find">
        <h2>從海報資料夾匯入活動</h2>
        ${搬移訊息}
        <p class="hint" style="margin:0 0 10px">
          只列出日期還沒到、而且活動分頁裡還沒有的海報。
          匯入後「時間」和「標語」要自己補——那兩樣在海報圖片裡，檔名看不出來。
        </p>
        ${可匯入.length ? `
        <div class="checks">
          ${可匯入.map((x) => `
            <label class="check">
              <input type="checkbox" name="poster" value="${esc(x.id)}" checked>
              <span>${esc(x.名稱)}<br><span class="d">${esc(x.日期)}　代號 ${esc(x.代號)}</span></span>
            </label>`).join("")}
        </div>
        <div class="acts" style="margin-top:11px">
          <button id="doImport" class="go" style="width:auto">匯入勾選的 ${可匯入.length} 場</button>
          <a class="lnk" href="/admin">取消</a>
        </div>` : `<div class="ask">沒有可以匯入的海報——日期還沒到的都已經在活動分頁裡了</div>`}
        ${檔名不符.length ? `
        <p class="hint" style="margin-top:11px">
          這些檔名不符合 <code>yyyy-MM-dd 活動名</code>，沒辦法自動判讀：<br>
          ${檔名不符.map((n) => esc(n)).join("、")}
        </p>` : ""}
      </div>`;
  }

  // 編輯模式：帶 ?edit=<代碼> 就把那一筆填進表單
  const 編輯代碼 = String(url.searchParams.get("edit") || "").toLowerCase();
  const 編輯中 = 編輯代碼
    ? 全部.find((r) => String(r.代碼 || "").toLowerCase() === 編輯代碼)
    : null;
  const v = (k) => esc(編輯中 ? 編輯中[k] || "" : "");

  const 提示 = 查詢
    ? `<div class="ask">${esc(查詢)} 目前沒有邀請</div>`
    : `<div class="ask">選一位邀請人，或在上面輸入姓名<br>
      <span style="font-size:.82rem">名單不會一次全部列出來——那是別人的個資</span></div>`;

  // 說明文字：卡片上放什麼、不放什麼，外加一張真的能點的範例
  const 範例 = 全部.find((r) => r.代碼);
  const 範例連結 = 範例
    ? ` <a href="${站台}/${esc(範例.代碼)}" target="_blank" rel="noopener">看一張範例</a>`
    : "";
  const 說明 =
    "卡片上只有邀請函、活動資訊與見證，沒有電話、地址這類敏感資料。" + 範例連結;

  // 活動的公開頁入口。跟「邀請參加」的勾選清單分開——
  // 那邊是「這張卡片邀哪幾場」，這邊是「把這場貼到社群」
  // 結束了的活動網址多帶 r=1：LINE 會當成新連結重抓預覽，
  // 不然活動前就分享過的話，LINE 顯示的還是那時候存下來的邀請預覽
  const 活動一列 = (e, 補充) => {
    const 網址 = `${站台}/e/${encodeURIComponent(e.活動代號)}${還沒過(e) ? "" : "?r=1"}`;
    return `
    <div class="evrow">
      <div>
        <div class="evname">${esc(e.名稱)}</div>
        <div class="evdate">${esc(e.日期 || "")}${補充 ? `　${esc(補充)}` : ""}</div>
      </div>
      <div class="acts">
        <a class="lnk" href="${esc(網址)}" target="_blank" rel="noopener">看公開頁</a>
      </div>
    </div>`;
  };

  const 活動列 = 啟用中(cfg.活動).filter(還沒過).map((e) => 活動一列(e, "")).join("");

  // 結束了的活動，公開頁會變成活動回顧。新的排前面，只列最近 20 場；
  // 順便標出回顧裡有什麼，見證檔還沒放進資料夾的話一眼就看得出來
  const 回顧列 = 啟用中(cfg.活動)
    .filter((e) => !還沒過(e))
    .sort((a, b) => String(b.海報活動日期).localeCompare(String(a.海報活動日期)))
    .slice(0, 20)
    .map((e) => {
      const 見證數 = 找見證(e, cfg).length;
      const 影片數 = 逗號(e.影片).map(影片ID).filter(Boolean).length;
      const 有的 = [見證數 ? `見證 ${見證數} 篇` : "", 影片數 ? `影片 ${影片數} 部` : ""].filter(Boolean);
      return 活動一列(e, 有的.length ? 有的.join("、") : "還沒有見證或影片");
    })
    .join("");

  const 可選活動 = 啟用中(cfg.活動)
    .filter((e) => 還沒過(e) || (編輯中 && 逗號(編輯中.活動).includes(e.活動代號)));

  // 設定檔可以把「不套用模板」關掉。但正在修改的這一張本來就沒套模板的話，
  // 選項一定要留著，不然它會被迫換成某個模板
  const 不套用中 = !!編輯中 && !String(編輯中.信件模板 || "").trim();
  const 給不套用 = String(文案(cfg.文案, "允許不套用模板", {})).trim() !== "否"
    || 不套用中 || !啟用中(cfg.模板).length;

  // 正在修改的這一張用的模板已經停用了：還是要列出來並選著，
  // 不然瀏覽器會停在第一個模板，一按儲存信就被換掉
  const 原模板 = 編輯中 && !不套用中 && !啟用中(cfg.模板).some((t) => t.模板代號 === 編輯中.信件模板)
    ? (cfg.模板.find((t) => t.模板代號 === 編輯中.信件模板) || { 模板代號: 編輯中.信件模板 })
    : null;
  const 停用的原模板 = 原模板
    ? `<option value="${esc(原模板.模板代號)}" selected>${esc(原模板.名稱 || 原模板.模板代號)}（已停用）</option>`
    : "";


  const html = fill(ADMIN_HTML, {
    count: 全部.length,

    eventLinks: (活動列
      ? `<div class="find"><h2>活動公開頁</h2>
          <p class="hint" style="margin:0 0 10px">
            沒有任何個人資訊，可以貼在粉專、社群或群組。按「看公開頁」打開，再從網址列複製連結貼出去
          </p>${活動列}</div>`
      : "") + (回顧列
      ? `<div class="find"><h2>已結束（活動回顧）</h2>
          <p class="hint" style="margin:0 0 10px">
            活動過後同一個網址會變成回顧：放見證全文和影片。
            見證是把 Word 檔放進福音組 FB 專頁資料夾，檔名帶活動日期就會自動對上；影片填在活動分頁的「影片」欄。
            這裡的連結後面帶 ?r=1，貼到 LINE 才會顯示回顧的預覽，複製時要整串一起
          </p>${回顧列}</div>`
      : ""),
    note: 說明,
    origin: esc(站台),
    from: esc(查詢),
    rows: 匯入面板 + (rows || 提示),

    fromChips: 邀請人們
      .map(([n]) =>
        `<a class="chip${n === 查詢 ? " on" : ""}" href="/admin?from=${encodeURIComponent(n)}">${esc(n)}</a>`)
      .join(""),

    formTitle: 編輯中 ? `修改「${esc(編輯中.對象姓名)}」` : "新增邀請",
    submitLabel: 編輯中 ? "儲存修改" : "產生邀請連結",
    editCode: 編輯中 ? esc(編輯中.代碼) : "",
    cancelRow: 編輯中
      ? `<a class="lnk" href="/admin?from=${encodeURIComponent(編輯中.邀請人 || "")}">取消</a>`
      : "",

    vName: v("對象姓名"),

    vNick: v("稱呼"),
    vFrom: v("邀請人"),
    vOpen: v("個人化開場"),
    vCustom: v("客製內文"),

    // 模板全文給前端用——「以模板為底稿」那顆按鈕要把它填進客製內文
    tmplBodies: JSON.stringify(
      Object.fromEntries([...(原模板 ? [原模板] : []), ...啟用中(cfg.模板)].map((t) => [t.模板代號, t.內文 || ""]))
    ),


    // 只有一場可選的時候，「可複選」這幾個字沒有意義
    eventMulti: 可選活動.length > 1 ? `<span class="opt">（可複選）</span>` : "",
    eventChecks: 可選活動
      .map((e) => `
      <label class="check">
        <input type="checkbox" name="活動" value="${esc(e.活動代號)}"${
          編輯中 && 逗號(編輯中.活動).includes(e.活動代號) ? " checked" : ""}>
        <span>${esc(e.名稱)}<br><span class="d">${esc(e.日期 || "")} ${esc(e.時間 || "")}</span></span>
      </label>`).join(""),

    tmplOptions: 停用的原模板 + 啟用中(cfg.模板)
      .map((t) => `<option value="${esc(t.模板代號)}"${
        編輯中 && 編輯中.信件模板 === t.模板代號 ? " selected" : ""
      }>${esc(t.名稱 || t.模板代號)}</option>`)
      .join("") + (給不套用
        // 修改一張本來就不套用的邀請，要標成已選——沒標的話瀏覽器會停在第一個模板，
        // 一按儲存就把那張卡片的信換掉
        ? `<option value=""${不套用中 ? " selected" : ""}>不套用——只用下面的開場白</option>`
        : ""),
    // 附附件關掉時只是藏起來，不拿掉——修改舊邀請時選單還在、值照樣送出，
    // 已經挑好的見證不會被存成空白
    attachHide: 開(cfg.文案, "附附件") ? "" : " hide",
    noTmplHint: 給不套用
 ? "<br>\n              模板選「不套用」時，這段就是整封信的內容" : "",

    // 54 篇見證照主題分組，不然選單會是一條看不完的長清單
    attachOptions: 分組附件(
      啟用中(cfg.附件).filter((a) => !是影片(a)),
      編輯中 ? 逗號(編輯中.附件) : []
    ),

    // 稱呼的建議清單來自設定檔，維護的人自己加減；仍可自由輸入
    nickOptions: 逗號(文案(cfg.文案, "稱呼建議", {}))
      .map((v) => `<option value="${esc(v)}"></option>`).join(""),

    // 邀請人打過一次就會出現在建議清單裡，避免「陳志成／陳誌成」
    fromOptions: 邀請人們
      .map(([n]) => `<option value="${esc(n)}"></option>`).join(""),
  });

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // 這頁列得出所有人的連結，別讓它被存進任何中間層
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

// 附件代號長這樣：04-04-禱告生活-蘇真玉。中間那段是主題，拿來分組
function 分組附件(附件, 已選 = []) {
  const 群 = new Map();
  for (const a of 附件) {
    const m = String(a.附件代號).match(/^\d+-\d+-([^-]+)-/);
    const 主題 = m ? m[1] : "其他";
    if (!群.has(主題)) 群.set(主題, []);
    群.get(主題).push(a);
  }
  return [...群]
    .map(([主題, 清單]) => `<optgroup label="${esc(主題)}">${清單
      .map((a) => `<option value="${esc(a.附件代號)}"${
        已選.includes(a.附件代號) ? " selected" : ""
      }>${esc(a.名稱)}</option>`)
      .join("")}</optgroup>`)
    .join("");
}

/* ── 從海報資料夾匯入活動 ───────────────────────
   海報檔名的慣例是 yyyy-MM-dd 活動名，日期、名稱、代號、排序
   都能從檔名推出來，檔案 ID 也不用手抄。
   時間和標語推不出來（那些在海報圖片裡），留給人補
   ──────────────────────────────────────────────── */

const 週 = ["日", "一", "二", "三", "四", "五", "六"];

function 解析海報(f) {
  const m = String(f.name).match(/^(\d{4})-(\d{2})-(\d{2})[\s_-]+(.+?)(?:\.[A-Za-z0-9]{1,5})?$/);
  if (!m) return null;
  const [, y, mo, d, 名稱] = m;
  const 星期 = 週[new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDay()];
  return {
    id: f.id,
    檔名: f.name,
    日期字: `${y}-${mo}-${d}`,
    代號: `${y.slice(2)}${mo}-${名稱.trim()}`,
    名稱: 名稱.trim(),
    日期: `${+y} 年 ${+mo} 月 ${+d} 日（${星期}）`,
    排序: Number(`${y.slice(2)}${mo}${d}`),
  };
}

async function 海報候選(env, cfg) {
  if (!env.POSTER_FOLDER) return { 可匯入: [], 檔名不符: [] };

  let files = [];
  try { files = await listFolder(env, env.POSTER_FOLDER); } catch (e) { return { 可匯入: [], 檔名不符: [] }; }

  const 今天 = 台北日期();
  const 有海報 = new Set(cfg.活動.map((e) => e.海報).filter(Boolean));
  const 有代號 = new Set(cfg.活動.map((e) => e.活動代號));

  const 圖 = files.filter((f) => String(f.mimeType || "").startsWith("image/"));
  const 檔名不符 = 圖.filter((f) => !解析海報(f)).map((f) => f.name);

  const 可匯入 = 圖
    .map(解析海報)
    .filter(Boolean)
    .filter((x) => x.日期字 >= 今天)          // 過期的活動不匯入
    .filter((x) => !有海報.has(x.id) && !有代號.has(x.代號))
    .sort((a, b) => a.排序 - b.排序);

  return { 可匯入, 檔名不符 };
}

async function 匯入活動(body, env) {
  const 要的 = new Set((body.檔案 || []).map(String));
  if (!要的.size) return json({ ok: false, error: "沒有勾選任何海報" }, 400);

  // 這裡讀快取會出事：兩個人同時匯入，晚的那個看到的是舊清單，
  // 就會把同一場再寫一次
  const cfg = await loadConfig(env, { 即時: true });
  const { 可匯入 } = await 海報候選(env, cfg);
  const 地點 = 文案(cfg.文案, "預設地點", {}) || "黎明教會";

  const 進去的 = [];
  for (const x of 可匯入) {
    if (!要的.has(x.id)) continue;
    await appendRow(env, 分頁.活動, {
      活動代號: x.代號,
      名稱: x.名稱,
      標語: "",
      日期: x.日期,
      時間: "",
      地點,
      海報: x.id,
      海報活動日期: x.日期字,      // 2026-08-29。用來判斷這場過了沒
      地圖連結: "",
      啟用: "是",
      排序: x.排序,
    });
    進去的.push(x.代號);
  }

  await 清設定快取(env);
  return json({ ok: true, 匯入: 進去的 });
}

/* ────────────────────────────────────────────────
   寫入 API　—— 施做計畫 E1
   ──────────────────────────────────────────────── */

export async function api(動作, request, url, env) {
  if (request.method !== "POST") return json({ ok: false, error: "只收 POST" }, 405);

  try {
    const body = await request.json();
    if (動作 === "setup") return await 補欄位(env);
    if (動作 === "invite") return await 新增邀請(body, env, url);
    if (動作 === "update") return await 修改邀請(body, env);
    if (動作 === "status") return await 改狀態(body, env);
    if (動作 === "import") return await 匯入活動(body, env);
    return notFound(env);
  } catch (e) {
    return json({ ok: false, error: e.message }, 500);
  }
}

// 補上程式需要、但早期試算表沒有的欄位。跑一次就好，重複跑不會有事
async function 補欄位(env) {
  const 加了 = [];

  const 確保欄位 = async (分頁名, 欄位們) => {
    const 列 = await readSheet(env, 分頁名);
    const 標題 = Object.keys(列[0] || {}).filter((k) => k !== "_row");
    for (const 名 of 欄位們) {
      if (標題.includes(名)) continue;
      await updateCell(env, 分頁名, `${欄名(標題.length)}1`, 名);
      標題.push(名);
      加了.push(`${分頁名}.${名}`);
    }
    return 標題;
  };

  await 確保欄位(分頁.邀請, ["稱呼", "回覆", "回覆時間"]);
  const 活動標題 = await 確保欄位(分頁.活動, ["海報活動日期", "影片", "見證檔"]);

  // 舊的活動列是手動建的，沒有機器讀得懂的日期。從中文日期欄回填一次
  const 回填 = [];
  const c = 活動標題.indexOf("海報活動日期");
  if (c >= 0) {
    for (const e of await readSheet(env, 分頁.活動)) {
      if (String(e.海報活動日期 || "").trim()) continue;
      const d = 解析中文日期(e.日期);
      if (!d) continue;
      await updateCell(env, 分頁.活動, `${欄名(c)}${e._row}`, d);
      回填.push(`${e.活動代號} → ${d}`);
    }
  }

  await 清設定快取(env);
  return json({ ok: true, 加了, 回填 });
}

// 「2026 年 9 月 13 日（日）」→ 2026-09-13。抓第一個日期就好
function 解析中文日期(文字) {
  const m = String(文字 || "").match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})/);
  if (!m) return "";
  const [, y, mo, d] = m;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

async function 新增邀請(body, env, url) {
  const 姓名 = String(body.對象姓名 || "").trim();
  const 邀請人 = String(body.邀請人 || "").trim();
  if (!姓名) return json({ ok: false, error: "要填對象姓名" }, 400);
  if (!邀請人) return json({ ok: false, error: "要填邀請人" }, 400);

  // 搬到過去資料的代碼也算用過——新邀請撞到舊代碼，舊連結就會打開別人的卡片
  const [既有, 過去] = await Promise.all([
    readSheet(env, 分頁.邀請),
    readSheet(env, 分頁.過去).catch(() => []),
  ]);
  const 用過 = new Set([...既有, ...過去].map((r) => String(r.代碼 || "").toLowerCase()));


  let 代碼 = "";
  for (let i = 0; i < 20 && !代碼; i++) {
    const 試 = 產生代碼();
    if (!用過.has(試)) 代碼 = 試;
  }
  if (!代碼) return json({ ok: false, error: "產不出沒撞到的代碼，再試一次" }, 500);

  await appendRow(env, 分頁.邀請, {
    代碼,
    對象姓名: 姓名,
    稱呼: String(body.稱呼 || "").trim(),
    邀請人,
    活動: String(body.活動 || "").trim(),
    信件模板: String(body.信件模板 || "").trim(),
    個人化開場: String(body.個人化開場 || "").trim(),
    客製內文: String(body.客製內文 || "").trim(),
    附件: String(body.附件 || "").trim(),
    狀態: "草稿",
    建立時間: 台北時間(),
    建立者: "維護介面",
    開啟次數: 0,
    最後開啟: "",
    回覆: "",
    回覆時間: "",
  });

  // 寫進試算表的同時就把快取清掉，連結產生當下就是對的（規格第 2 節）
  await 清設定快取(env);

  const cfg = await loadConfig(env, { 即時: true });
  const 活動名 = 逗號(body.活動)
    .map((代號) => (cfg.活動.find((e) => e.活動代號 === 代號) || {}).名稱)
    .filter(Boolean)
    .join("、") || "聚會";
  const 網址 = `${env.SITE_ORIGIN || url.origin}/${代碼}`;

  return json({
    ok: true,
    代碼,
    網址,
    訊息: LINE訊息(cfg.文案, {
      對象姓名: 姓名,
      稱呼: body.稱呼,
      邀請人,
    }, 活動名, 網址),
  });
}

// 修改一筆邀請。代碼不動——動了等於換網址，已發出的連結會失效
async function 修改邀請(body, env) {
  const code = String(body.代碼 || "").toLowerCase();
  if (!CODE_RE.test(code)) return json({ ok: false, error: "代碼不對" }, 400);

  const 列 = await readSheet(env, 分頁.邀請);
  const r = 列.find((x) => String(x.代碼 || "").toLowerCase() === code);
  if (!r) return json({ ok: false, error: "找不到這筆邀請" }, 404);

  const 標題 = Object.keys(列[0]).filter((k) => k !== "_row");
  const 可改 = ["對象姓名", "稱呼", "邀請人",
 "活動", "信件模板", "個人化開場", "客製內文", "附件"];

  const 改了 = [];
  for (const 名 of 可改) {
    if (!(名 in body)) continue;
    const i = 標題.indexOf(名);
    if (i < 0) continue;
    const 新值 = String(body[名] ?? "").trim();
    if (新值 === String(r[名] ?? "").trim()) continue;   // 沒變就不寫
    await updateCell(env, 分頁.邀請, `${欄名(i)}${r._row}`, 新值);
    改了.push(名);
  }

  if (env.CACHE) await env.CACHE.delete(`inv:${code}`);
  return json({ ok: true, 改了 });
}

async function 改狀態(body, env) {
  const 代碼 = String(body.代碼 || "").toLowerCase();
  const 狀態 = String(body.狀態 || "").trim();
  if (!["草稿", "已發送", "已停用"].includes(狀態)) {
    return json({ ok: false, error: "狀態只能是草稿／已發送／已停用" }, 400);
  }

  const 列 = await readSheet(env, 分頁.邀請);
  const r = 列.find((x) => String(x.代碼 || "").toLowerCase() === 代碼);
  if (!r) return json({ ok: false, error: "找不到這筆邀請" }, 404);

  const 標題 = Object.keys(列[0]).filter((k) => k !== "_row");
  const i = 標題.indexOf("狀態");
  if (i < 0) return json({ ok: false, error: "試算表沒有「狀態」欄" }, 500);

  await updateCell(env, 分頁.邀請, `${欄名(i)}${r._row}`, 狀態);
  if (env.CACHE) await env.CACHE.delete(`inv:${代碼}`);

  return json({ ok: true, 狀態 });
}

/* ── 我要參加 ─────────────────────────────────────
   公開路徑上唯一會寫入的東西。防線有三道：
   1. 只認完整正確的 12 碼——猜不到就打不到
   2. 同一個代碼一分鐘內只寫一次（KV 擋著）
   3. 已經回覆過就不再寫，重複按沒有意義
   ──────────────────────────────────────────────── */

export async function rsvp(request, env) {
  if (request.method !== "POST") return json({ ok: false }, 405);

  try {
    const body = await request.json();
    const code = String(body.代碼 || "").toLowerCase();
    const 選的 = String(body.活動 || "").trim();
    if (!CODE_RE.test(code)) return json({ ok: false }, 400);

    // 節流的鍵要帶活動——不然複選時按了第一場，第二場會被自己擋掉
    const 鎖 = `rsvp:${code}:${選的}`;
    if (env.CACHE && (await env.CACHE.get(鎖))) return json({ ok: true, 已記錄: true });

    const 列 = await readSheet(env, 分頁.邀請);
    const r = 列.find((x) => String(x.代碼 || "").toLowerCase() === code);
    if (!r || r.狀態 === "已停用") return json({ ok: false }, 404);

    // 只接受這張卡片真的邀了的活動，其他一律不寫
    const 邀了 = 逗號(r.活動);
    if (選的 && !邀了.includes(選的)) return json({ ok: false }, 400);

    const 標題 = Object.keys(列[0]).filter((k) => k !== "_row");
    const c1 = 標題.indexOf("回覆");
    const c2 = 標題.indexOf("回覆時間");
    if (c1 < 0) return json({ ok: false, error: "試算表還沒有「回覆」欄" }, 500);

    const 已回 = 逗號(r.回覆);
    const 這次 = 選的 || (邀了.length === 1 ? 邀了[0] : "我要參加");
    if (!已回.includes(這次)) {
      const 全部 = [...已回, 這次].join(",");
      await updateCell(env, 分頁.邀請, `${欄名(c1)}${r._row}`, 全部);
      if (c2 >= 0) await updateCell(env, 分頁.邀請, `${欄名(c2)}${r._row}`, 台北時間());
    }

    if (env.CACHE) await env.CACHE.put(鎖, "1", { expirationTtl: 60 }).catch(() => {});

    return json({ ok: true });
  } catch (e) {
    return json({ ok: false }, 500);
  }
}

// 0→A、25→Z、26→AA。欄位多起來之後 String.fromCharCode 會算錯
// 見證 PDF 的第一頁預覽。Drive 產的縮圖網址會過期，
// 所以每次快取沒中就重新問一次，抓下來自己快取一天
export async function thumbProxy(fileId, env, ctx) {
  if (!/^[\w-]{10,}$/.test(fileId)) return new Response("Not found", { status: 404 });

  const cache = caches.default;
  const key = new Request(`https://thumb.local/${fileId}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  const url = await thumbnailUrl(env, fileId, 600);
  if (!url) return new Response("沒有預覽圖", { status: 404 });

  const upstream = await fetch(url);
  if (!upstream.ok) return new Response("預覽圖讀不到", { status: 502 });

  const res = new Response(upstream.body, {
    headers: {
      "content-type": upstream.headers.get("content-type") || "image/png",
      "cache-control": "public, max-age=86400",
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/* ────────────────────────────────────────────────
   圖片代理　—— 施做計畫 C3
   ──────────────────────────────────────────────── */

export async function imageProxy(fileId, env, ctx) {
  if (!/^[\w-]{10,}$/.test(fileId)) return new Response("Not found", { status: 404 });

  const cache = caches.default;
  const key = new Request(`https://img.local/${fileId}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  const upstream = await fetchFile(env, fileId);
  if (!upstream.ok) {
    return new Response("圖片讀不到", { status: upstream.status === 404 ? 404 : 502 });
  }

  const res = new Response(upstream.body, {
    headers: {
      "content-type": upstream.headers.get("content-type") || "image/jpeg",
      // 檔案 ID 不變就是同一張圖，放心讓邊緣節點留一天
      "cache-control": "public, max-age=86400",
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
