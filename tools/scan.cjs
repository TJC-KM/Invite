// 檢查 worker/*.js 有沒有「呼叫了，卻沒宣告也沒 import」的函式。
//
// 為什麼要有這支：node --check 和 wrangler 打包只看語法，
// 用到別的檔案的東西卻忘了 import，要等到那一行真的被執行才會炸。
// 2026-09 拆檔時 CODE_RE 留在 index.js，「我要參加」和「修改邀請」因此壞了五天沒人發現。
//
// 用法（在 repo 最外層）：
//   node tools/scan.cjs
// 每個檔案印 OK，或列出可疑的名稱。有可疑的就結束碼 1。
//
// 這是粗略的文字比對，不是真的解析 JavaScript：
// 字串、樣板字串、正規式、註解的內容會先清掉再找，剩下的誤報可以加進下面的「不用管」。

const fs = require("fs");
const path = require("path");

const 資料夾 = path.join(__dirname, "..", "worker");

// 內建的、本來就不用宣告的
const 不用管 = new Set((
  "String Number Math Date JSON Object Array Promise Response Request Headers URL URLSearchParams " +
  "Set Map Error TypeError fetch encodeURIComponent decodeURIComponent parseInt parseFloat isNaN " +
  "atob btoa crypto caches TextEncoder TextDecoder Uint8Array console setTimeout clearTimeout Boolean RegExp " +
  "Blob DecompressionStream DataView " +
  "if for while switch return catch function typeof new await async import export"
).split(" "));

// 把字串、樣板字串的文字部分、正規式、註解換成空白，只留程式碼。
// 樣板字串裡 ${ } 的內容是程式碼，要保留
function 只留程式碼(src) {
  let out = "";
  let i = 0;
  const 模板深度 = [];   // 每進一層 ${ 記一次目前的 { 層數
  let 括號 = 0;
  let 上一個 = "";       // 上一個不是空白的字，用來判斷 / 是除號還是正規式
  const 換掉 = (s) => s.replace(/[^\n]/g, " ");

  while (i < src.length) {
    const c = src[i], d = src[i + 1];

    if (c === "/" && d === "/") {
      const j = src.indexOf("\n", i); const e = j < 0 ? src.length : j;
      out += 換掉(src.slice(i, e)); i = e; continue;
    }
    if (c === "/" && d === "*") {
      const j = src.indexOf("*/", i + 2); const e = j < 0 ? src.length : j + 2;
      out += 換掉(src.slice(i, e)); i = e; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out += 換掉(src.slice(i, j + 1)); i = j + 1; 上一個 = "a"; continue;
    }
    if (c === "`" || (c === "}" && 模板深度.length && 模板深度[模板深度.length - 1] === 括號)) {
      if (c === "}") 模板深度.pop();
      let j = i + 1;
      while (j < src.length && src[j] !== "`" && !(src[j] === "$" && src[j + 1] === "{")) j += src[j] === "\\" ? 2 : 1;
      if (src[j] === "$") { 模板深度.push(括號); out += 換掉(src.slice(i, j)) + "  "; i = j + 2; 上一個 = "{"; }
      else { out += 換掉(src.slice(i, j + 1)); i = j + 1; 上一個 = "a"; }
      continue;
    }
    if (c === "/" && (上一個 === "" || "(,=:[!&|?{};+-*%<>~^".includes(上一個) || /\breturn$/.test(out.trimEnd()))) {
      let j = i + 1, 類別 = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") 類別 = true; else if (src[j] === "]") 類別 = false;
        else if (src[j] === "/" && !類別) break;
        j++;
      }
      j++; while (/[a-z]/i.test(src[j] || "")) j++;
      out += 換掉(src.slice(i, j)); i = j; 上一個 = "a"; continue;
    }
    if (c === "{") 括號++;
    if (c === "}") 括號--;
    if (!/\s/.test(c)) 上一個 = c;
    out += c; i++;
  }
  return out;
}

let 有問題 = false;
for (const f of fs.readdirSync(資料夾).filter((x) => x.endsWith(".js")).sort()) {
  const s = 只留程式碼(fs.readFileSync(path.join(資料夾, f), "utf8"));
  const 有宣告 = new Set();

  for (const m of s.matchAll(/(?:function\s*\*?\s*|const\s+|let\s+|var\s+|class\s+)([\p{L}_$][\p{L}\p{N}_$]*)/gu)) 有宣告.add(m[1]);
  for (const m of s.matchAll(/import\s*(?:([\p{L}_$][\p{L}\p{N}_$]*)|\{([^}]*)\})\s*from/gu)) {
    if (m[1]) 有宣告.add(m[1]);
    if (m[2]) m[2].split(",").forEach((x) => 有宣告.add(x.trim().split(/\s+as\s+/).pop()));
  }
  // 參數和解構的名稱，粗略收集就好
  for (const m of s.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) m[1].split(/[,{}=\s.\[\]]+/).forEach((x) => x && 有宣告.add(x));
  for (const m of s.matchAll(/([\p{L}_$][\p{L}\p{N}_$]*)\s*=>/gu)) 有宣告.add(m[1]);

  const 可疑 = new Set();
  for (const m of s.matchAll(/(?<![.\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/gu)) {
    if (!有宣告.has(m[1]) && !不用管.has(m[1])) 可疑.add(m[1]);
  }

  if (可疑.size) 有問題 = true;
  console.log(f.padEnd(14), 可疑.size ? "沒宣告就呼叫：" + [...可疑].join(", ") : "OK");
}
process.exit(有問題 ? 1 : 0);
