// Google 存取層：簽 JWT → 換權杖 → 讀試算表／讀雲端硬碟
//
// Worker 不是人，沒辦法用 Google 帳號登入。做法是拿服務帳戶的私鑰簽一張
// JWT，向 Google 換一小時效期的 access token。Workers 內建 WebCrypto，
// 不需要任何第三方套件。

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets",
  // 心得回饋要上傳檔案，所以不能只有 readonly。
  // 注意：完整範圍不等於看得到整個雲端硬碟——仍然只碰得到分享給服務帳戶的東西
  "https://www.googleapis.com/auth/drive",
].join(" ");

// 快取鍵帶著範圍的版本號。改了 SCOPES 就要跟著加號碼——
// 否則舊範圍的權杖會繼續被拿來用，症狀是莫名其妙的 403 insufficient scopes
const TOKEN_KEY = "tok:v2-drive";

// 同一個 isolate 內重複使用，省下 KV 的往返
let memoToken = null; // { token, exp }

export async function getAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);

  if (memoToken && memoToken.exp > now + 60) return memoToken.token;

  if (env.CACHE) {
    const cached = await env.CACHE.get(TOKEN_KEY, "json");
    if (cached && cached.exp > now + 60) {
      memoToken = cached;
      return cached.token;
    }
  }

  const key = parseKey(env.GOOGLE_KEY);
  const claim = {
    iss: key.client_email,
    scope: SCOPES,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  };

  const header = { alg: "RS256", typ: "JWT" };
  const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claim))}`;
  const signature = await sign(body, key.private_key);
  const assertion = `${body}.${signature}`;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    // Google 的錯誤訊息很有用，原樣往上丟。最常見的是 invalid_grant：
    // 十之八九是私鑰格式壞了（\n 沒還原），不是權限問題
    throw new Error(`換權杖失敗 ${res.status}：${JSON.stringify(data)}`);
  }

  const token = data.access_token;
  const exp = now + (data.expires_in || 3600);
  memoToken = { token, exp };
  if (env.CACHE) {
    // 存不進快取（例如當天的 KV 寫入額度用完）就算了，權杖本身是好的
    await env.CACHE.put(TOKEN_KEY, JSON.stringify(memoToken), {
      expirationTtl: Math.max(60, (data.expires_in || 3600) - 300),
    }).catch(() => {});
  }
  return token;
}

// secret 存的是整份服務帳戶 JSON
function parseKey(raw) {
  if (!raw) throw new Error("找不到 GOOGLE_KEY，先跑 wrangler secret put GOOGLE_KEY");
  let key;
  try {
    key = JSON.parse(raw);
  } catch {
    throw new Error("GOOGLE_KEY 不是合法的 JSON，應該貼整份金鑰檔");
  }
  if (!key.client_email || !key.private_key) {
    throw new Error("GOOGLE_KEY 缺少 client_email 或 private_key");
  }
  return key;
}

async function sign(data, pem) {
  const der = pemToBinary(pem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(data)
  );
  return b64url(sig);
}

function pemToBinary(pem) {
  // JSON 裡的私鑰是 "-----BEGIN PRIVATE KEY-----\n..." 這種形式。
  // 若金鑰被貼成單行（\n 變成字面上的反斜線 n），這裡一併救回來。
  const text = pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
  const body = text
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

function b64url(input) {
  let bin;
  if (typeof input === "string") {
    bin = String.fromCharCode(...new TextEncoder().encode(input));
  } else {
    bin = String.fromCharCode(...new Uint8Array(input));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* ── 試算表 ───────────────────────────────────── */

// 讀一張分頁，回傳物件陣列。第一列是標題列，用標題文字當 key，
// 所以欄位順序可以隨意調、加欄位也不會壞。
// 每筆多帶一個 _row（試算表列號），寫回去時才不用重新找列。
//
// 範圍只寫分頁名，不寫 A1:Z1000——以前寫死的時候，第 1001 列以後會安靜地讀不到
export async function readSheet(env, tab, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const range = encodeURIComponent(`'${tab}'`);
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${試算表 || env.SHEET_ID}` +
    `/values/${range}?majorDimension=ROWS`;

  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(`讀分頁「${tab}」失敗 ${res.status}：${JSON.stringify(data)}`);

  const rows = data.values || [];
  if (!rows.length) return [];
  const head = rows[0].map((h) => String(h).trim());

  return rows.slice(1)
    .map((r, i) => {
      const o = { _row: i + 2 };
      head.forEach((h, n) => { if (h) o[h] = (r[n] ?? "").toString().trim(); });
      return o;
    })
    .filter((o) => head.some((h) => h && o[h]));  // 整列空白就跳過
}

// 更新單一儲存格。開啟次數用得到
export async function updateCell(env, tab, a1, value, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const range = encodeURIComponent(`${tab}!${a1}`);
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${試算表 || env.SHEET_ID}` +
    `/values/${range}?valueInputOption=RAW`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ values: [[value]] }),
  });
  if (!res.ok) throw new Error(`寫入 ${tab}!${a1} 失敗 ${res.status}`);
}

/* ── 雲端硬碟 ─────────────────────────────────── */

// 列出資料夾內容，依檔名排序。多頁掃描件靠檔名帶頁碼決定頁序
export async function listFolder(env, folderId) {
  const token = await getAccessToken(env);
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  // supportsAllDrives / includeItemsFromAllDrives：若資料夾在「共用雲端硬碟」，
  // 少了這兩個參數 Drive 會回傳空清單而且不報錯——很難查的一種錯
  const url =
    `https://www.googleapis.com/drive/v3/files?q=${q}` +
    `&fields=files(id,name,mimeType,size,modifiedTime)&orderBy=name&pageSize=200` +
    `&supportsAllDrives=true&includeItemsFromAllDrives=true`;

  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(`列出資料夾失敗 ${res.status}：${JSON.stringify(data)}`);
  return data.files || [];
}

// 範圍填 "bytes=起-迄" 就只抓那一段
export async function fetchFile(env, fileId, 範圍) {
  const token = await getAccessToken(env);
  // 見證檔在「共用雲端硬碟」裡，要加 supportsAllDrives 才讀得到
  return fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, {
    headers: { authorization: `Bearer ${token}`, ...(範圍 && { range: 範圍 }) },
  });
}

// 新增一列。照標題列的順序組值，所以欄位順序被調動也不會錯位
export async function appendRow(env, tab, 資料, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const 表 = 試算表 || env.SHEET_ID;

  const head = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${表}` +
      `/values/${encodeURIComponent(`'${tab}'!1:1`)}`,

    { headers: { authorization: `Bearer ${token}` } }
  ).then((r) => r.json());

  const 標題 = (head.values && head.values[0]) || [];
  if (!標題.length) throw new Error(`分頁「${tab}」沒有標題列`);
  const values = [標題.map((h) => 資料[String(h).trim()] ?? "")];

  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${表}` +
    `/values/${encodeURIComponent(`${tab}!A1`)}:append` +
    `?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ values }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`新增到「${tab}」失敗 ${res.status}：${JSON.stringify(data)}`);
  return data;
}

// Drive 會自動幫 PDF 產第一頁的縮圖。網址是短效的，所以每次都要重新問，
// 拿到之後由 Worker 抓下來快取——外面不會看到 Google 的網址
export async function thumbnailUrl(env, fileId, size = 600) {
  const token = await getAccessToken(env);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}` +
      `?fields=thumbnailLink&supportsAllDrives=true`,
    { headers: { authorization: `Bearer ${token}` } }
  );
  if (!res.ok) return "";
  const data = await res.json();
  if (!data.thumbnailLink) return "";
  return data.thumbnailLink.replace(/=s\d+.*$/, `=s${size}`);
}

/* ── 搬資料用 ─────────────────────────────────────
   「過去資料」要把列從一張分頁搬到另一張：先整批複製過去，確認寫進去了才刪原本的。
   順序不能反——刪了才發現沒寫進去，那幾列就真的沒了
   ──────────────────────────────────────────────── */

const 表網址 = (env, 試算表) => `https://sheets.googleapis.com/v4/spreadsheets/${試算表 || env.SHEET_ID}`;

// 標題列原樣回傳（空白的欄也保留，位置才對得上）
export async function 標題列(env, tab, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(`${表網址(env, 試算表)}/values/${encodeURIComponent(`'${tab}'!1:1`)}`,
    { headers: { authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(`讀「${tab}」標題列失敗 ${res.status}`);
  return ((data.values && data.values[0]) || []).map((h) => String(h).trim());
}

// 整列覆寫標題列。新分頁第一次用
export async function 寫標題列(env, tab, 標題, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(
    `${表網址(env, 試算表)}/values/${encodeURIComponent(`'${tab}'!A1`)}?valueInputOption=RAW`,
    {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ values: [標題] }),
    });
  if (!res.ok) throw new Error(`寫「${tab}」標題列失敗 ${res.status}`);
}

// 一次新增好幾列，照目標分頁的標題列組值。回傳實際寫進去的列數
export async function appendRows(env, tab, 清單, { 試算表 } = {}) {
  if (!清單.length) return 0;
  const token = await getAccessToken(env);
  const 標題 = await 標題列(env, tab, { 試算表 });
  if (!標題.some(Boolean)) throw new Error(`分頁「${tab}」沒有標題列`);
  const values = 清單.map((資料) => 標題.map((h) => (h ? 資料[h] ?? "" : "")));
  const res = await fetch(
    `${表網址(env, 試算表)}/values/${encodeURIComponent(`'${tab}'!A1`)}:append` +
      `?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ values }),
    });
  const data = await res.json();
  if (!res.ok) throw new Error(`新增到「${tab}」失敗 ${res.status}：${JSON.stringify(data)}`);
  return (data.updates && data.updates.updatedRows) || 0;
}

// 有哪些分頁，各自的 sheetId（刪列要用 sheetId，不是名稱）
export async function 分頁們(env, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(`${表網址(env, 試算表)}?fields=sheets.properties(title,sheetId)`,
    { headers: { authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(`讀分頁清單失敗 ${res.status}`);
  return (data.sheets || []).map((s) => ({ title: s.properties.title, sheetId: s.properties.sheetId }));
}

export async function 新增分頁(env, 名稱, { 試算表 } = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(`${表網址(env, 試算表)}:batchUpdate`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: 名稱 } } }] }),
  });
  if (!res.ok) throw new Error(`新增分頁「${名稱}」失敗 ${res.status}`);
}

// 刪掉幾列（試算表列號，從 1 起算）。由下往上刪，前面的列號才不會跟著位移；
// 全部放在同一個 batchUpdate，要嘛都成功、要嘛都不動
export async function 刪除列(env, sheetId, 列號們, { 試算表 } = {}) {
  const 由下往上 = [...new Set(列號們)].filter((n) => n > 1).sort((a, b) => b - a);
  if (!由下往上.length) return;
  const token = await getAccessToken(env);
  const res = await fetch(`${表網址(env, 試算表)}:batchUpdate`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      requests: 由下往上.map((n) => ({
        deleteDimension: { range: { sheetId, dimension: "ROWS", startIndex: n - 1, endIndex: n } },
      })),
    }),
  });
  if (!res.ok) throw new Error(`刪列失敗 ${res.status}：${(await res.text()).slice(0, 200)}`);
}
