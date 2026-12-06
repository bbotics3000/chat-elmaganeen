require("dotenv").config();
const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const session = require("express-session");
const SQLiteStoreFactory = require("connect-sqlite3");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";
const secret = process.env.SESSION_SECRET;

if (!secret || secret.length < 32) {
  console.error("ضع SESSION_SECRET بطول 32 حرفاً على الأقل داخل ملف .env");
  process.exit(1);
}

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "chat.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);
const SQLiteStore = SQLiteStoreFactory(session);
const sessionMiddleware = session({
  store: new SQLiteStore({ db: "sessions.sqlite", dir: dataDir }),
  secret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdn.socket.io"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'", "ws:", "wss:"]
    }
  }
}));
app.use(express.json({ limit: "10kb" }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, "public")));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 25, standardHeaders: true, legacyHeaders: false });
const messageLimiter = rateLimit({ windowMs: 60 * 1000, limit: 45, standardHeaders: true, legacyHeaders: false });

function cleanUser(user) {
  return user ? { id: user.id, username: user.username } : null;
}
function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "سجّل الدخول أولاً." });
  next();
}

app.get("/api/me", (req, res) => res.json({ user: cleanUser(req.session.user) }));

app.post("/api/register", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!/^[\p{L}\p{N}_]{3,18}$/u.test(username)) {
    return res.status(400).json({ error: "اسم المستخدم من 3 إلى 18 حرفاً أو رقماً، بدون مسافات." });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "كلمة المرور يجب أن تكون من 8 إلى 72 حرفاً." });
  }
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(username, hash);
    req.session.user = { id: Number(result.lastInsertRowid), username };
    res.json({ user: cleanUser(req.session.user) });
  } catch (error) {
    if (String(error.code).includes("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "اسم المستخدم مستخدم بالفعل." });
    console.error(error);
    res.status(500).json({ error: "حدث خطأ. حاول مرة أخرى." });
  }
});

app.post("/api/login", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة." });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: "تعذر تسجيل الدخول." });
    req.session.user = { id: user.id, username: user.username };
    req.session.save(() => res.json({ user: cleanUser(req.session.user) }));
  });
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/users", requireAuth, (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.username,
      (SELECT body FROM messages m WHERE m.user_id = u.id ORDER BY m.id DESC LIMIT 1) AS last_message,
      (SELECT created_at FROM messages m WHERE m.user_id = u.id ORDER BY m.id DESC LIMIT 1) AS last_time
    FROM users u WHERE u.id != ? ORDER BY u.username COLLATE NOCASE
  `).all(req.session.user.id);
  res.json({ users });
});

app.get("/api/messages", requireAuth, (req, res) => {
  const messages = db.prepare(`
    SELECT m.id, m.body, m.created_at, u.id AS user_id, u.username
    FROM messages m JOIN users u ON u.id = m.user_id
    ORDER BY m.id DESC LIMIT 100
  `).all().reverse();
  res.json({ messages });
});

const wrap = (middleware) => (socket, next) => middleware(socket.request, {}, next);
io.use(wrap(sessionMiddleware));
io.use((socket, next) => {
  if (!socket.request.session.user) return next(new Error("يجب تسجيل الدخول"));
  socket.user = socket.request.session.user;
  next();
});

io.on("connection", (socket) => {
  socket.emit("presence", { online: io.engine.clientsCount });
  socket.broadcast.emit("presence", { online: io.engine.clientsCount });

  socket.on("chat:send", (payload, callback) => {
    const body = String(payload?.body || "").trim();
    if (!body || body.length > 1000) {
      if (typeof callback === "function") callback({ error: "الرسالة يجب أن تكون بين حرف واحد و1000 حرف." });
      return;
    }
    const result = db.prepare("INSERT INTO messages (user_id, body) VALUES (?, ?)").run(socket.user.id, body);
    const message = {
      id: Number(result.lastInsertRowid),
      body,
      created_at: new Date().toISOString(),
      user_id: socket.user.id,
      username: socket.user.username
    };
    io.emit("chat:new", message);
    if (typeof callback === "function") callback({ ok: true });
  });
});

server.listen(PORT, () => console.log(`شات المجانين يعمل على http://localhost:${PORT}`));
