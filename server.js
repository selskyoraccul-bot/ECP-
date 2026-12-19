const express = require("express");
const Database = require("better-sqlite3");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const app = express();
app.use("/api/ev", express.json({ limit: "10mb" }));
app.use("/api/tk", express.json({ limit: "300kb" }));
app.use(express.json({ limit: "32kb" }));

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
function isWritableDirectory(directory) {
  try {
    if (!fs.existsSync(directory)) return false;
    fs.accessSync(directory, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// On Render, /var/data is persistent only when a paid persistent disk is
// attached there. Otherwise use the app directory (ephemeral on Render).
const renderDiskAvailable = process.env.RENDER === "true" && isWritableDirectory("/var/data");
const defaultDbDirectory = renderDiskAvailable ? "/var/data" : __dirname;
const DB_FILE = process.env.DB_FILE || path.join(defaultDbDirectory, "accounts.sqlite");
if (process.env.RENDER === "true" && !renderDiskAvailable) {
  console.warn("Render persistent disk not detected: SQLite data may be lost after restart, spin-down, or redeploy.");
}

if (!BOT_TOKEN) {
  console.error("Не задан обязательный секрет TELEGRAM_BOT_TOKEN в настройках хостинга.");
  process.exit(1);
}

// Replit предоставляет домен приложения автоматически. PUBLIC_URL оставлен
// как необязательный override для других хостингов.
function detectPublicUrl() {
  const configured = process.env.PUBLIC_URL;
  const renderUrl = process.env.RENDER_EXTERNAL_URL || process.env.RENDER_EXTERNAL_HOSTNAME;
  const replitDomain = String(
    process.env.REPLIT_DOMAINS || process.env.REPLIT_DEV_DOMAIN || ""
  ).split(",").map(x => x.trim()).filter(Boolean)[0];
  let value = configured || renderUrl || replitDomain;
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const PUBLIC_URL = detectPublicUrl();
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS verification_sessions (
  nonce TEXT PRIMARY KEY,
  expected_username TEXT NOT NULL,
  telegram_id TEXT,
  telegram_username TEXT,
  verified_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT,
  telegram_id TEXT NOT NULL UNIQUE,
  referral_code TEXT NOT NULL UNIQUE,
  auth_token TEXT UNIQUE,
  referred_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS users_referred_by_idx ON users(referred_by);
`);

// Миграция уже существующей БД из предыдущей сборки.
const userColumns = db.pragma("table_info(users)").map(column => column.name);
if (!userColumns.includes("auth_token")) {
  db.exec("ALTER TABLE users ADD COLUMN auth_token TEXT");
}
const usersWithoutTokens = db.prepare("SELECT id FROM users WHERE auth_token IS NULL OR auth_token = ''").all();
const updateAuthToken = db.prepare("UPDATE users SET auth_token=? WHERE id=?");
for (const user of usersWithoutTokens) updateAuthToken.run(crypto.randomBytes(32).toString("base64url"), user.id);

function getOrCreateSetting(key, makeValue) {
  const found = db.prepare("SELECT value FROM app_settings WHERE key=?").get(key);
  if (found) return found.value;
  const value = makeValue();
  db.prepare("INSERT INTO app_settings(key,value) VALUES(?,?)").run(key, value);
  return value;
}

// Внутренний webhook-secret создаётся автоматически и хранится в SQLite.
// Пользователю не нужно придумывать или вводить дополнительный пароль.
const WEBHOOK_SECRET = getOrCreateSetting(
  "telegram_webhook_secret",
  () => crypto.randomBytes(32).toString("base64url")
);

const makeNonce = () => crypto.randomBytes(24).toString("base64url");
const makeCode = () => crypto.randomBytes(5).toString("hex").toUpperCase();
const makeAuthToken = () => crypto.randomBytes(32).toString("base64url");
const validUsername = value => /^[a-z0-9_]{5,32}$/i.test(value);
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

let botUsername = "";
let telegramReady = false;
let telegramStartupError = "";

async function tg(method, payload = {}) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new Error(data.description || "Telegram API request failed");
  }
  return data.result;
}

async function initializeTelegram() {
  try {
    const me = await tg("getMe");
    botUsername = String(me.username || "").replace(/^@/, "");
    if (!botUsername) throw new Error("У бота не найден username.");
    if (!PUBLIC_URL) {
      throw new Error("Не удалось определить публичный адрес приложения. Для Render проверьте, что это Web Service, а не Static Site.");
    }
    await tg("setWebhook", {
      url: `${PUBLIC_URL}/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    telegramReady = true;
    console.log("Telegram bot and webhook are ready.");
  } catch (error) {
    telegramStartupError = error.message || "Не удалось настроить Telegram.";
    console.error("Telegram setup error:", telegramStartupError);
  }
}

function requireTelegramReady(res) {
  if (telegramReady) return true;
  res.status(503).json({
    error: telegramStartupError
      ? `Telegram пока не подключён: ${telegramStartupError}`
      : "Telegram ещё запускается. Обновите страницу через несколько секунд."
  });
  return false;
}

app.post("/api/telegram/start", asyncRoute(async (req, res) => {
  if (!requireTelegramReady(res)) return;
  const username = String(req.body.username || "").replace(/^@/, "").toLowerCase();
  if (!validUsername(username)) return res.status(400).json({ error: "Некорректный Telegram username" });
  const nonce = makeNonce();
  db.prepare("INSERT INTO verification_sessions(nonce,expected_username,expires_at) VALUES(?,?,?)")
    .run(nonce, username, Date.now() + 10 * 60 * 1000);
  res.json({ nonce, botUsername, botUrl: `https://t.me/${botUsername}?start=${nonce}` });
}));

app.post("/api/telegram/status", (req, res) => {
  const row = db.prepare("SELECT * FROM verification_sessions WHERE nonce=? AND expires_at>?")
    .get(String(req.body.nonce || ""), Date.now());
  if (!row || !row.verified_at) return res.json({ verified: false });
  res.json({
    verified: true,
    username: row.telegram_username || "",
    telegramId: row.telegram_id,
    matches: (row.telegram_username || "").toLowerCase() === row.expected_username
  });
});

app.post("/api/telegram/complete", (req, res) => {
  const nonce = String(req.body.nonce || "");
  const row = db.prepare("SELECT * FROM verification_sessions WHERE nonce=? AND expires_at>?")
    .get(nonce, Date.now());
  if (!row || !row.verified_at ||
      (row.telegram_username || "").toLowerCase() !== row.expected_username) {
    return res.status(403).json({ error: "Telegram не подтверждён или username не совпадает" });
  }

  let profile = db.prepare("SELECT id,referral_code,auth_token FROM users WHERE telegram_id=?")
    .get(row.telegram_id);

  if (!profile) {
    const refCode = String(req.body.refCode || "").trim().toUpperCase();
    const referrer = refCode
      ? db.prepare("SELECT id FROM users WHERE referral_code=?").get(refCode)
      : null;
    const insert = db.prepare(`INSERT INTO users
      (username,email,telegram_id,referral_code,auth_token,referred_by,created_at)
      VALUES (?,?,?,?,?,?,?)`);
    for (let tries = 0; tries < 8; tries++) {
      try {
        insert.run(
          row.expected_username,
          String(req.body.email || "").trim().toLowerCase(),
          row.telegram_id,
          makeCode(),
          makeAuthToken(),
          referrer ? referrer.id : null,
          Date.now()
        );
        profile = db.prepare("SELECT id,referral_code,auth_token FROM users WHERE telegram_id=?")
          .get(row.telegram_id);
        break;
      } catch (error) {
        if (!String(error.message).includes("UNIQUE")) throw error;
      }
    }
  } else {
    // Разрешаем пользователю изменить username, сохраняя тот же Telegram ID.
    try {
      db.prepare("UPDATE users SET username=? WHERE telegram_id=?")
        .run(row.expected_username, row.telegram_id);
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) {
        return res.status(409).json({ error: "Этот username уже связан с другим аккаунтом." });
      }
      throw error;
    }
    if (!profile.auth_token) {
      const token = makeAuthToken();
      db.prepare("UPDATE users SET auth_token=? WHERE telegram_id=?").run(token, row.telegram_id);
      profile.auth_token = token;
    }
  }

  if (!profile) return res.status(500).json({ error: "Не удалось создать аккаунт" });
  db.prepare("DELETE FROM verification_sessions WHERE nonce=?").run(nonce);
  res.json({ ok: true, referralCode: profile.referral_code, authToken: profile.auth_token });
});

app.post("/api/telegram/referral", (req, res) => {
  const username = String(req.body.username || "").replace(/^@/, "").toLowerCase();
  const authToken = String(req.body.authToken || "");
  if (!authToken) return res.status(401).json({ error: "Повторно подтвердите свой Telegram-аккаунт." });
  const user = db.prepare(`SELECT id,referral_code FROM users
    WHERE username=? COLLATE NOCASE AND auth_token=?`).get(username, authToken);
  if (!user) return res.status(403).json({ error: "Нет доступа. Войдите через подтверждение Telegram." });
  const referrals = db.prepare("SELECT username FROM users WHERE referred_by=? ORDER BY created_at DESC")
    .all(user.id).map(item => item.username);
  res.json({ referralCode: user.referral_code, referrals, botUsername });
});

// Telegram webhook: подлинность запроса проверяется внутренним секретом,
// который приложение само создало и хранит в SQLite.
app.post("/telegram/webhook", asyncRoute(async (req, res) => {
  if (req.get("x-telegram-bot-api-secret-token") !== WEBHOOK_SECRET) {
    return res.status(403).send("forbidden");
  }
  const message = req.body && req.body.message;
  const messageText = String((message && message.text) || "");
  const from = message && message.from;
  if (message && from && messageText.startsWith("/start")) {
    const arg = messageText.trim().split(/\s+/)[1] || "";
    const session = db.prepare("SELECT * FROM verification_sessions WHERE nonce=? AND expires_at>?")
      .get(arg, Date.now());
    if (session) {
      db.prepare(`UPDATE verification_sessions SET telegram_id=?,telegram_username=?,verified_at=?
        WHERE nonce=?`).run(String(from.id), from.username || "", Date.now(), arg);
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: from.username
          ? `Telegram @${from.username} подтверждён. Вернитесь на сайт.`
          : "У вашего Telegram-аккаунта не задан username. Установите его в настройках Telegram и начните проверку заново."
      });
    } else if (arg.startsWith("ref_")) {
      const code = arg.slice(4).toUpperCase();
      const found = db.prepare("SELECT username FROM users WHERE referral_code=?").get(code);
      const link = `${PUBLIC_URL}/?ref=${encodeURIComponent(code)}`;
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: found
          ? `Вас пригласили! Чтобы зарегистрироваться по приглашению @${found.username}, откройте сайт: ${link}`
          : "Ссылка приглашения недействительна."
      });
    } else {
      await tg("sendMessage", {
        chat_id: message.chat.id,
        text: "Откройте страницу регистрации и начните подтверждение Telegram там."
      });
    }
  }
  res.json({ ok: true });
}));


// ===== Мероприятия: бронь мест =====
// Вход берётся из существующей Telegram-авторизации (username + authToken).
db.exec(`
CREATE TABLE IF NOT EXISTS ev_docs (
  path TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  by_user INTEGER,
  ts INTEGER
);
CREATE TABLE IF NOT EXISTS ev_people (username TEXT PRIMARY KEY COLLATE NOCASE);
`);
const EV_ADMINS = String(process.env.EV_ADMINS || "twynxsz").toLowerCase().split(",")
  .map(s => s.trim().replace(/^@/, "")).filter(Boolean);
const EV_PATH = /^[\w\-.~:@+]+(\/[\w\-.~:@+]+){0,3}$/;
// [чтение, запись]: 0 все, 1 вошедший, 2 рабочий, 3 админ
const EV_RULES = { shows: [0, 3], arrivals: [0, 2], bookings: [2, 2], seats: [0, 1], holders: [0, 1],
  hallreq: [0, 1], hallstatus: [0, 3], halls: [0, 3], hallcfg: [0, 3] };

function evUser(req) {
  const name = String(req.get("x-ev-user") || "").replace(/^@/, "");
  const token = String(req.get("x-ev-token") || "");
  if (!name || !token) return null;
  return db.prepare("SELECT id,username,telegram_id FROM users WHERE username=? COLLATE NOCASE AND auth_token=?")
    .get(name, token) || null;
}
function evRole(u) {
  const n = u.username.toLowerCase();
  if (EV_ADMINS.includes(n)) return "admin";
  return db.prepare("SELECT 1 FROM ev_people WHERE username=?").get(n) ? "worker" : "guest";
}
function evLevel(u) { if (!u) return 0; const r = evRole(u); return r === "admin" ? 3 : r === "worker" ? 2 : 1; }
function evNeed(p, u, write) {
  const s = p.split("/");
  if (s[0] === "bookings" && s[1] && u && s[1] === String(u.id)) return 1;
  return (EV_RULES[s[0]] || [0, 1])[write ? 1 : 0];
}
function evTell(chat, text) { if (chat) tg("sendMessage", { chat_id: chat, text }).catch(() => {}); }
function evNotify(u, oldData, newData) {
  const seen = new Set(((oldData || {}).list || []).map(b => b.code));
  ((newData || {}).list || []).filter(b => !seen.has(b.code)).forEach(b => {
    const head = `${b.title || ""} · ${b.date || ""} ${b.time || ""}`;
    evTell(u.telegram_id, `Бронь подтверждена. Код: ${b.code}\n${head}\n` +
      (b.seats || []).map(s => `Ряд ${s.id.split("-")[0]}, место ${s.id.split("-")[1]} — ${s.tg}`).join("\n"));
    (b.seats || []).forEach(s => {
      const other = db.prepare("SELECT telegram_id FROM users WHERE username=? COLLATE NOCASE")
        .get(String(s.tg).replace(/^@/, ""));
      if (other && other.telegram_id !== u.telegram_id) {
        const p = s.id.split("-");
        evTell(other.telegram_id, `Ваше место ${p[0]} ряд, ${p[1]} место. Просим занимать только его!\n${head}`);
      }
    });
  });
}

function evNotifyAdmins(d, u) {
  const n = ((d.layout || {}).rows || []).reduce((a, r) => a + r.length / 2, 0);
  EV_ADMINS.forEach(a => {
    const r = db.prepare("SELECT telegram_id FROM users WHERE username=? COLLATE NOCASE").get(a);
    if (r) evTell(r.telegram_id, `Новая заявка на зал «${String(d.name || "").slice(0, 60)}» от @${u.username} (мест: ${n}). Откройте раздел «Заявки» на сайте.`);
  });
}
function evNotifyStatus(id, status) {
  const row = db.prepare("SELECT data FROM ev_docs WHERE path=?").get("hallreq/" + id);
  if (!row) return;
  const d = JSON.parse(row.data);
  const r = db.prepare("SELECT telegram_id FROM users WHERE username=? COLLATE NOCASE").get(String(d.tg || ""));
  if (r) evTell(r.telegram_id, `Заявка на зал «${d.name}»: ${status === "approved" ? "одобрена" : "отклонена"}.`);
}

// Владелец зала (тот, чью заявку одобрили) управляет только своим залом и шоу в нём.
function evOwnerOk(u, seg, q, row) {
  const me = u.username.toLowerCase();
  if (seg[0] === "shows") {
    if (q.op === "delete") return !!row && row.by_user === u.id;
    const hid = q.data && q.data.hall;
    if (!hid || !/^[\w-]{1,40}$/.test(String(hid))) return false;
    const h = db.prepare("SELECT data FROM ev_docs WHERE path=?").get("halls/" + hid);
    if (!h || String(JSON.parse(h.data).tg || "").toLowerCase() !== me) return false;
    return !row || row.by_user === u.id;
  }
  if (!row) return false;
  const old = JSON.parse(row.data);
  if (String(old.tg || "").toLowerCase() !== me) return false;
  if (q.op === "delete") return true;
  return !!q.data && q.data.tg === old.tg && JSON.stringify(q.data.layout) === JSON.stringify(old.layout);
}

function evDb(u, q) {
  if (!EV_PATH.test(String(q.path || ""))) return [400, { error: "path" }];
  const lv = evLevel(u), seg = q.path.split("/");
  const once = (seg[0] === "seats" || seg[0] === "holders" || seg[0] === "hallreq") && seg.length === 2;
  const row = db.prepare("SELECT data,by_user FROM ev_docs WHERE path=?").get(q.path);
  if (q.op === "get") {
    if (lv < evNeed(q.path, u, false)) return [403, { error: "denied" }];
    return [200, { doc: row ? JSON.parse(row.data) : null }];
  }
  if (q.op === "list") {
    if (lv < evNeed(q.path, u, false)) return [403, { error: "denied" }];
    const pre = q.path + "/";
    let out = db.prepare("SELECT path,data FROM ev_docs WHERE substr(path,1,?)=?").all(pre.length, pre)
      .filter(r => !r.path.slice(pre.length).includes("/"))
      .map(r => ({ id: r.path.slice(pre.length), data: JSON.parse(r.data) }));
    (q.where || []).forEach(w => { out = out.filter(d => d.data[w[0]] === w[2]); });
    if (q.order) out.sort((a, b) => (a.data[q.order] > b.data[q.order]) - (a.data[q.order] < b.data[q.order]));
    return [200, { docs: out }];
  }
  if (!u) return [403, { error: "denied" }];
  if (seg[0] === "shows" && seg.length === 2 && q.op === "set") {
    const hid = q.data && q.data.hall;
    if (!hid || !/^[\w-]{1,40}$/.test(String(hid)) || !db.prepare("SELECT 1 FROM ev_docs WHERE path=?").get("halls/" + hid)) return [400, { error: "hall" }];
  }
  const guarded = (seg[0] === "shows" || seg[0] === "halls") && seg.length === 2;
  if (guarded ? (lv < 3 && !evOwnerOk(u, seg, q, row)) : lv < evNeed(q.path, u, true)) return [403, { error: "denied" }];
  if (q.op === "set") {
    if (!q.data || typeof q.data !== "object" || Array.isArray(q.data)) return [400, { error: "data" }];
    if (once && row) return [409, { error: "exists" }];
    db.prepare("INSERT OR REPLACE INTO ev_docs(path,data,by_user,ts) VALUES(?,?,?,?)")
      .run(q.path, JSON.stringify(q.data), u.id, Date.now());
    if (seg[0] === "bookings" && seg.length === 2) evNotify(u, row && JSON.parse(row.data), q.data);
    if (seg[0] === "hallreq" && seg.length === 2 && !row && evRole(u) !== "admin") evNotifyAdmins(q.data, u);
    if (seg[0] === "hallstatus" && seg.length === 2) evNotifyStatus(seg[1], q.data.status);
    return [200, { ok: true }];
  }
  if (q.op === "delete") {
    if (row && once && row.by_user !== u.id && lv < 2) return [403, { error: "denied" }];
    db.prepare("DELETE FROM ev_docs WHERE path=?").run(q.path);
    return [200, { ok: true }];
  }
  return [400, { error: "op" }];
}

app.get("/api/ev/me", (req, res) => {
  const u = evUser(req);
  res.json(u ? { id: String(u.id), tg: u.username, role: evRole(u), verified: true } : {});
});
app.all("/api/ev/db", (req, res) => {
  const r = evDb(evUser(req), req.method === "POST" ? (req.body || {}) : req.query);
  res.status(r[0]).json(r[1]);
});
app.post("/api/ev/hallreq/decide", (req, res) => {
  const u = evUser(req);
  if (!u || evRole(u) !== "admin") return res.status(403).json({ error: "denied" });
  const id = String((req.body || {}).id || ""), ok = !!(req.body || {}).ok;
  if (!/^[\w-]{1,40}$/.test(id)) return res.status(400).json({ error: "id" });
  const row = db.prepare("SELECT data FROM ev_docs WHERE path=?").get("hallreq/" + id);
  if (!row) return res.status(404).json({ error: "none" });
  const d = JSON.parse(row.data), now = Date.now();
  const put = db.prepare("INSERT OR REPLACE INTO ev_docs(path,data,by_user,ts) VALUES(?,?,?,?)");
  if (ok) put.run("halls/" + id, JSON.stringify({ name: d.name, layout: d.layout, tg: d.tg }), u.id, now);
  put.run("hallstatus/" + id, JSON.stringify({ status: ok ? "approved" : "rejected" }), u.id, now);
  evNotifyStatus(id, ok ? "approved" : "rejected");
  res.json({ ok: true });
});
function evHallList(all, u) {
  const out = [];
  db.prepare("SELECT path,data FROM ev_docs WHERE path LIKE 'hallreq/%'").all().forEach(r => {
    const d = JSON.parse(r.data), id = r.path.slice(8);
    if (!all && String(d.tg || "").toLowerCase() !== u.username.toLowerCase()) return;
    const st = db.prepare("SELECT data FROM ev_docs WHERE path=?").get("hallstatus/" + id);
    out.push({ id, name: d.name, tg: d.tg, ts: d.ts, status: st ? JSON.parse(st.data).status : "pending",
      rows: ((d.layout || {}).rows || []).length, seats: ((d.layout || {}).rows || []).reduce((a, x) => a + x.length / 2, 0) });
  });
  return out;
}
app.get("/api/ev/halls/mine", (req, res) => {
  const u = evUser(req);
  if (!u) return res.status(403).json({ error: "denied" });
  res.json({ items: evHallList(false, u) });
});
app.get("/api/ev/halls/all", (req, res) => {
  const u = evUser(req);
  if (!u || evRole(u) !== "admin") return res.status(403).json({ error: "denied" });
  res.json({ items: evHallList(true, u) });
});
app.use("/api/ev/people", (req, res) => {
  const u = evUser(req);
  if (!u || evRole(u) !== "admin") return res.status(403).json({ error: "denied" });
  if (req.method === "GET") {
    return res.json({ people: db.prepare("SELECT username FROM ev_people ORDER BY username").all().map(r => r.username) });
  }
  const name = String((req.body || {}).tg || "").replace(/^@/, "").toLowerCase();
  if (!validUsername(name)) return res.status(400).json({ error: "nick" });
  if (req.path === "/remove") db.prepare("DELETE FROM ev_people WHERE username=?").run(name);
  else db.prepare("INSERT OR IGNORE INTO ev_people(username) VALUES(?)").run(name);
  res.json({ ok: true });
});



// ===== Покупка билетов: рейсы, места, коды (бывший проект «Функция») =====
db.exec(`
CREATE TABLE IF NOT EXISTS tk_flights (id INTEGER PRIMARY KEY, t TEXT, a TEXT, b TEXT, d TEXT, e TEXT, m INTEGER, p INTEGER, s TEXT, is_open INTEGER DEFAULT 1, created INTEGER);
CREATE TABLE IF NOT EXISTS tk_tickets (code TEXT PRIMARY KEY, flight_id INTEGER, travel_date TEXT, first TEXT, last TEXT, seat TEXT, buyer TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS tk_seats (flight_id INTEGER, travel_date TEXT, seat TEXT, PRIMARY KEY (flight_id, travel_date, seat));
CREATE INDEX IF NOT EXISTS tk_tickets_flight ON tk_tickets(flight_id);
`);
const tkParse = (() => {
// ---------- разбор текста с рейсами ----------
const T_ALIAS = { 'самолет': 'plane', 'самолёт': 'plane', 'авиа': 'plane', plane: 'plane', 'поезд': 'train', 'жд': 'train', train: 'train', 'автобус': 'bus', bus: 'bus', 'авто': 'car', 'автомобиль': 'car', 'такси': 'car', 'машина': 'car', car: 'car' };
function parseFlights(txt) {
  const nz = x => x.trim().toLowerCase().replace(/ё/g, 'е'), cap = x => x.charAt(0).toUpperCase() + x.slice(1),
    known = new Set(['москва', 'санкт-петербург', 'казань', 'сочи', 'екатеринбург', 'каир', 'стамбул', 'дубай', 'минск']),
    TM = /(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})(?:\s*\(?\+(\d)\)?)?/,
    list = [], errs = []; let rec = {}, cnt = 0;
  const split = r => {
    r = r.replace(/\s+/g, ' ').trim(); const m = r.split(/\s*(?:[–—→]|\s-\s)\s*/); if (m.length === 2) return m;
    const h = r.split('-').map(x => x.trim()); if (h.length === 2) return h;
    for (const both of [true, false]) for (let i = 1; i < h.length; i++) {
      const a = h.slice(0, i).join('-'), b = h.slice(i).join('-'), ka = known.has(nz(a)), kb = known.has(nz(b));
      if (both ? ka && kb : ka || kb) return [a, b];
    }
    return null;
  };
  const flush = () => {
    const r = rec; rec = {}; if (!Object.keys(r).length) return; cnt++; const miss = [];
    if (!r.ab) miss.push('маршрут (например, Минск-Москва)'); if (!r.tm) miss.push('время (например, 5:20-9:50)');
    if (!r.p) miss.push('цену (например, от 9000)'); if (!r.t) miss.push('транспорт');
    if (miss.length) { errs.push('Рейс ' + cnt + (r.route ? ' («' + r.route + '»)' : '') + ': не указано — ' + miss.join(', ')); return; }
    const [h1, m1, h2, m2, dd] = r.tm, dep = h1 * 60 + m1; let arr = h2 * 60 + m2 + dd * 1440; if (!dd && arr <= dep) arr += 1440;
    const pad = (h, m) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
    list.push({ t: r.t, a: r.ab[0], b: r.ab[1], d: pad(h1, m1), e: pad(h2, m2), m: arr - dep, p: r.p, s: r.act || (r.wow ? 'Вау-скидка!' : '') });
  };
  txt.split('\n').forEach(raw => {
    const L = raw.replace(/\u00a0/g, ' ').trim();
    if (!L) { flush(); return; } if (/^(#|\/\/)/.test(L)) return;
    const tm = L.match(TM), pos = [tm ? tm.index : -1, L.search(/от\s*\d/i), L.search(/цена/i), L.search(/вау/i), L.search(/акци/i), L.search(/транспорт/i)].filter(i => i >= 0),
      head = L.slice(0, pos.length ? Math.min(...pos) : L.length).trim(), priceOnly = /^\d+(?:\s\d{3})*\s*(?:₽|руб\.?|р\.?)?$/i.test(L);
    let ab = null; if (head && !/[\d:]/.test(head) && /[-–—→]/.test(head)) { ab = split(head); if (!ab) errs.push('Не удалось разделить города: «' + head + '». Используйте «-» или «—»'); }
    if (ab && rec.ab) flush(); if (tm && rec.tm) flush();
    if (ab) { rec.route = head; rec.ab = ab.map(x => cap(x.trim())); rec.ab.forEach(x => known.add(nz(x))); }
    else if (!tm && !pos.length && !priceOnly && !head.includes('-')) errs.push('Не понял строку: «' + L + '»');
    if (tm) { const v = [+tm[1], +tm[2], +tm[3], +tm[4], tm[5] ? +tm[5] : 0]; if (v[0] < 24 && v[2] < 24 && v[1] < 60 && v[3] < 60) rec.tm = v; else errs.push('Неверное время: «' + tm[0] + '»'); }
    const pm = L.match(/(?:от|цена)\s*[:=]?\s*(\d+(?:\s\d{3})*)/i) || (priceOnly && L.match(/^(\d+(?:\s\d{3})*)/)); if (pm) rec.p = +pm[1].replace(/\s/g, '');
    const wm = L.match(/вау[-\s]*скидк[а-яё]*\s*[:=]?\s*([A-Za-zА-Яа-яЁё]+)/i); if (wm) rec.wow = /^(да|yes|есть|true|y)$/i.test(wm[1]);
    const am = L.match(/акци[а-яё]*\s*[:=]\s*(.+?)(?=\s+(?:транспорт|вау|цена)|\s+от\s*\d|$)/i); if (am) rec.act = am[1].trim().slice(0, 80);
    const tr = L.match(/транспорт\s*[:=]?\s*([A-Za-zА-Яа-яЁё]+)/i);
    if (tr) { const t = T_ALIAS[nz(tr[1])]; if (t) rec.t = t; else errs.push('Неизвестный транспорт «' + tr[1] + '». Допустимо: Самолёт, Поезд, Автобус, Авто'); }
  });
  flush(); return { list, errs };
}
function flightId(f) { let k = 0; for (const ch of [f.a, f.b, f.d, f.e, f.t].join('|')) k = (Math.imul(k, 31) + ch.charCodeAt(0)) >>> 0; return k % 900000000 + 100000000; }

  return { parseFlights, flightId };
})();

const TK_ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const tkCode = () => { let s = ""; for (const x of crypto.randomBytes(8)) s += TK_ALPHA[x & 31]; return "RB-" + s.slice(0, 4) + "-" + s.slice(4); };
const TK_NAME = /^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё' -]{0,38}[A-Za-zА-Яа-яЁё]$/;
const TK_SEAT = /^\d{1,3}[A-Za-zА-Яа-яЁё]$/;
const tkClean = s => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
const tkRate = new Map();
function tkLimited(key, limit, ms) {
  const now = Date.now(), a = (tkRate.get(key) || []).filter(t => now - t < ms);
  a.push(now); tkRate.set(key, a); return a.length > limit;
}
const tkFlightRow = r => ({ id: r.id, t: r.t, a: r.a, b: r.b, d: r.d, e: r.e, m: r.m, p: r.p, s: r.s === "-" ? "" : (r.s || ""), open: r.is_open === 1 });
const tkTaken = (fid, date) => db.prepare("SELECT seat FROM tk_seats WHERE flight_id=? AND travel_date=?").all(fid, date).map(r => r.seat);
function tkAdmin(req, res) {
  const u = evUser(req);
  if (!u) { res.status(401).json({ error: "Нужен вход" }); return null; }
  if (evRole(u) !== "admin") { res.status(403).json({ error: "Только для администратора" }); return null; }
  return u;
}

app.get("/api/tk/flights", (req, res) => {
  res.json(db.prepare("SELECT * FROM tk_flights ORDER BY created, id").all().map(tkFlightRow));
});
app.get("/api/tk/seats", (req, res) => {
  const fid = Number(req.query.flight), date = tkClean(req.query.date);
  if (!Number.isInteger(fid) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Не выбран рейс или дата" });
  res.json({ taken: tkTaken(fid, date) });
});
app.post("/api/tk/book", (req, res) => {
  const u = evUser(req);
  if (!u) return res.status(401).json({ error: "Нужен вход" });
  if (tkLimited("book:" + u.id, 30, 3600000)) return res.status(429).json({ error: "Слишком много заказов. Попробуйте позже." });
  const body = req.body || {}, fid = Number(body.flight), date = tkClean(body.date), ps = Array.isArray(body.passengers) ? body.passengers : [];
  const lo = new Date(Date.now() - 864e5).toISOString().slice(0, 10), hi = new Date(Date.now() + 400 * 864e5).toISOString().slice(0, 10);
  if (!Number.isInteger(fid)) return res.status(400).json({ error: "Не выбран рейс" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < lo || date > hi || isNaN(new Date(date))) return res.status(400).json({ error: "Неверная дата поездки" });
  if (ps.length < 1 || ps.length > 9) return res.status(400).json({ error: "Пассажиров может быть от 1 до 9" });
  const people = ps.map(x => ({
    first: tkClean(x && x.first), last: tkClean(x && x.last),
    seat: tkClean(x && x.seat).replace(/[^0-9A-Za-zА-Яа-яЁё ]/g, "").slice(0, 12).toUpperCase() || "-"
  }));
  if (people.some(p => !TK_NAME.test(p.first) || !TK_NAME.test(p.last))) return res.status(400).json({ error: "Проверьте имя и фамилию: только буквы, пробел и дефис" });
  const seated = people.map(p => p.seat).filter(s => TK_SEAT.test(s));
  if (new Set(seated).size !== seated.length) return res.status(400).json({ error: "Одно и то же место выбрано для двух пассажиров" });
  const f = db.prepare("SELECT * FROM tk_flights WHERE id=?").get(fid);
  if (!f) return res.status(404).json({ error: "Такого рейса нет" });
  if (f.is_open !== 1) return res.status(409).json({ error: "Регистрация на этот рейс закрыта" });
  const busy = () => {
    const taken = tkTaken(fid, date), clash = seated.filter(s => taken.includes(s));
    return clash.length ? { error: "Место " + clash.join(", ") + " уже занято. Выберите другое.", taken } : null;
  };
  const c0 = busy(); if (c0) return res.status(409).json(c0);
  const codes = people.map(tkCode), now = Date.now();
  try {
    db.transaction(() => {
      people.forEach((p, i) => {
        if (TK_SEAT.test(p.seat)) db.prepare("INSERT INTO tk_seats(flight_id,travel_date,seat) VALUES(?,?,?)").run(fid, date, p.seat);
        db.prepare("INSERT INTO tk_tickets(code,flight_id,travel_date,first,last,seat,buyer,created) VALUES(?,?,?,?,?,?,?,?)")
          .run(codes[i], fid, date, p.first, p.last, p.seat, String(u.id), now);
      });
    })();
  } catch (e) {
    const c = busy(); if (c) return res.status(409).json(c);
    throw e;
  }
  res.json({ tickets: people.map((p, i) => ({ first: p.first, last: p.last, code: codes[i] })) });
});
app.get("/api/tk/my", (req, res) => {
  const u = evUser(req);
  if (!u) return res.status(401).json({ error: "Нужен вход" });
  const rows = db.prepare("SELECT t.code,t.first,t.last,t.seat,t.travel_date,f.a,f.b,f.d FROM tk_tickets t LEFT JOIN tk_flights f ON f.id=t.flight_id WHERE t.buyer=? ORDER BY t.created DESC").all(String(u.id));
  res.json({ tickets: rows.map(r => ({ code: r.code, first: r.first, last: r.last, seat: r.seat === "-" ? "" : r.seat, date: r.travel_date, a: r.a || "", b: r.b || "", d: r.d || "" })) });
});

app.get("/api/tk/admin/flights", (req, res) => {
  if (!tkAdmin(req, res)) return;
  const sold = {};
  db.prepare("SELECT flight_id, COUNT(*) c FROM tk_tickets GROUP BY flight_id").all().forEach(r => { sold[r.flight_id] = r.c; });
  res.json(db.prepare("SELECT * FROM tk_flights ORDER BY created, id").all().map(r => Object.assign(tkFlightRow(r), { sold: sold[r.id] || 0 })));
});
app.get("/api/tk/admin/tickets", (req, res) => {
  if (!tkAdmin(req, res)) return;
  const id = Number(req.query.flight);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Не выбран рейс" });
  res.json(db.prepare("SELECT code,first,last,seat,travel_date FROM tk_tickets WHERE flight_id=? ORDER BY travel_date, created").all(id)
    .map((r, i) => ({ id: i + 1, travel_date: r.travel_date, first: r.first, last: r.last, seat: r.seat === "-" ? "" : r.seat, code: r.code })));
});
app.post("/api/tk/admin/:op(flight/status|flight/reset|flight/delete|flights/add)", (req, res) => {
  if (!tkAdmin(req, res)) return;
  const b = req.body || {}, id = Number(b.id), op = req.params.op;
  const wipe = fid => { db.prepare("DELETE FROM tk_tickets WHERE flight_id=?").run(fid); db.prepare("DELETE FROM tk_seats WHERE flight_id=?").run(fid); };
  if (op === "flight/status") {
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Не выбран рейс" });
    db.prepare("UPDATE tk_flights SET is_open=? WHERE id=?").run(b.open ? 1 : 0, id);
    return res.json({ ok: true });
  }
  if (op === "flight/reset") {
    if (b.id === "all") { db.prepare("DELETE FROM tk_tickets").run(); db.prepare("DELETE FROM tk_seats").run(); }
    else if (Number.isInteger(id)) wipe(id);
    else return res.status(400).json({ error: "Не выбран рейс" });
    return res.json({ ok: true });
  }
  if (op === "flight/delete") {
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Не выбран рейс" });
    wipe(id); db.prepare("DELETE FROM tk_flights WHERE id=?").run(id);
    return res.json({ ok: true });
  }
  const text = String(b.text == null ? "" : b.text);
  if (!text.trim() || text.length > 20000) return res.status(400).json({ error: "Вставьте текст с рейсами (до 20 000 символов)" });
  const { list, errs } = tkParse.parseFlights(text);
  if (list.length > 100) return res.status(400).json({ error: "За один раз можно добавить до 100 рейсов" });
  let added = 0, now = Date.now();
  const ins = db.prepare("INSERT OR IGNORE INTO tk_flights(id,t,a,b,d,e,m,p,s,is_open,created) VALUES(?,?,?,?,?,?,?,?,?,1,?)");
  for (const f of list) added += ins.run(tkParse.flightId(f), f.t, f.a, f.b, f.d, f.e, f.m, f.p, f.s || "-", now++).changes;
  res.json({ added, skipped: list.length - added, errors: errs });
});

// ===== Резервная копия всей базы в Supabase (зашифрована) =====
// На Render без платного диска файл SQLite стирается при перезапуске и деплое.
// Раз в минуту (и при остановке сервера) база сохраняется в таблицу state,
// а при пустой базе восстанавливается оттуда.
const zlib = require("zlib");
const BK_URL = process.env.SUPABASE_URL || "https://bcmnktypnnnkivqoabuv.supabase.co";
const BK_KEY = process.env.SUPABASE_KEY || "sb_publishable_T1id5uMj1NpTE-ZyHjgLSg_xEW_jjpT";
const BK_SECRET = crypto.createHash("sha256").update("bk:" + String(process.env.BACKUP_SECRET || BOT_TOKEN)).digest();
function bkEncrypt(buf) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", BK_SECRET, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}
function bkDecrypt(o) {
  const d = crypto.createDecipheriv("aes-256-gcm", BK_SECRET, Buffer.from(o.iv, "base64"));
  d.setAuthTag(Buffer.from(o.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(o.ct, "base64")), d.final()]);
}
function bkDump() {
  const out = {};
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    .forEach(t => { out[t.name] = db.prepare('SELECT * FROM "' + t.name + '"').all(); });
  return out;
}
function bkRestoreTables(tables) {
  const known = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name));
  db.transaction(() => {
    for (const [t, rows] of Object.entries(tables)) {
      if (!known.has(t)) continue;
      for (const r of rows) {
        const cols = Object.keys(r);
        if (!cols.length) continue;
        db.prepare('INSERT OR IGNORE INTO "' + t + '"(' + cols.map(c => '"' + c + '"').join(",") + ") VALUES(" + cols.map(() => "?").join(",") + ")")
          .run(...cols.map(c => r[c]));
      }
    }
  })();
}
const bkCount = t => db.prepare('SELECT COUNT(*) c FROM "' + t + '"').get().c;
const bkFresh = bkCount("users") === 0 && bkCount("ev_docs") === 0;
let bkReady = !bkFresh, bkSlot = 0, bkLast = "";
const bkHeaders = { apikey: BK_KEY, "Content-Type": "application/json" };
async function bkRestore() {
  try {
    const r = await fetch(BK_URL + "/rest/v1/state?id=in.(srv_backup_0,srv_backup_1)&select=id,data", { headers: bkHeaders });
    const rows = await r.json();
    if (!r.ok || !Array.isArray(rows)) throw new Error("нет ответа от Supabase");
    let best = null;
    for (const row of rows) {
      try { const j = JSON.parse(zlib.gunzipSync(bkDecrypt(row.data)).toString()); if (!best || j.ts > best.ts) best = j; } catch (e) {}
    }
    if (best) { bkRestoreTables(best.tables); console.log("База восстановлена из резервной копии"); }
    bkReady = true;
  } catch (e) { console.warn("Восстановление из копии не удалось, повтор через минуту:", e.message); }
}
async function bkPush() {
  if (!bkReady) return;
  try {
    const tables = JSON.stringify(bkDump()), h = crypto.createHash("sha1").update(tables).digest("hex");
    if (h === bkLast) return;
    const payload = zlib.gzipSync(Buffer.from('{"ts":' + Date.now() + ',"tables":' + tables + "}"));
    const r = await fetch(BK_URL + "/rest/v1/state?on_conflict=id", {
      method: "POST", headers: Object.assign({ Prefer: "resolution=merge-duplicates" }, bkHeaders),
      body: JSON.stringify([{ id: "srv_backup_" + bkSlot, data: bkEncrypt(payload) }])
    });
    if (r.ok) { bkLast = h; bkSlot ^= 1; } else console.warn("Резервная копия не сохранена:", r.status);
  } catch (e) { console.warn("Резервная копия не сохранена:", e.message); }
}
if (bkFresh) bkRestore();
setInterval(() => { if (bkReady) bkPush(); else bkRestore(); }, 60000);
setTimeout(() => { bkPush(); }, 15000);
process.on("SIGTERM", async () => {
  try { await Promise.race([bkPush(), new Promise(r => setTimeout(r, 4000))]); } catch (e) {}
  process.exit(0);
});

app.get("/health", (req, res) => res.status(200).json({ ok: true }));
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((error, req, res, next) => {
  console.error("Request error:", error.message || error);
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`App listening on ${PORT}`);
  initializeTelegram();
});
