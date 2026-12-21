const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");
const path = require("path");
const fs = require("fs");
const { execSync } = require("child_process");
const multer = require("multer");
const webpush = require("web-push");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 10 * 1024 * 1024 * 1024 });

const PORT = Number(process.env.PORT) || 3000;
const crypto = require("crypto");
const MESSAGE_EXPIRY = null;
const FILE_EXPIRY = 180 * 24 * 60 * 60 * 1000;
const DATA_DIR = process.env.ANON_DATA_DIR || path.join(__dirname, "Data");
const UPLOAD_DIR = "/tmp/chat-uploads";
const UPLOAD_PUBLIC = path.join(UPLOAD_DIR, "public");
const UPLOAD_PRIVATE = path.join(UPLOAD_DIR, "private");
const MAX_PUBLIC_MB = 200;

// Create Data/public and Data/private folders
const DATA_PUBLIC = path.join(DATA_DIR, "public");
const DATA_PRIVATE = path.join(DATA_DIR, "private");
[DATA_DIR, DATA_PUBLIC, DATA_PRIVATE, UPLOAD_DIR, UPLOAD_PUBLIC, UPLOAD_PRIVATE].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// Auto-detect storage for private room upload limit
function getAvailableGB() {
  try {
    const out = execSync("df -k /tmp | tail -1", { encoding: "utf8" });
    const parts = out.trim().split(/\s+/);
    return Math.floor(parseInt(parts[3]) / 1048576);
  } catch { return 10; }
}
let availableGB = getAvailableGB();
let maxPrivateUploadMB = Math.max(1, (availableGB - 1) * 1024);
console.log("Storage: " + availableGB + "GB available, private upload limit: " + Math.round(maxPrivateUploadMB / 1024) + "GB");
setInterval(() => {
  availableGB = getAvailableGB();
  maxPrivateUploadMB = Math.max(1, (availableGB - 1) * 1024);
}, 300000);

const RATE_LIMIT = {
  maxMessages: 10,
  windowMs: 30000,
  muteDurationMs: 60000,
  maxFileUploads: 5,
  fileWindowMs: 300000,
};
const userMessages = {};
const userUploads = {};
const mutedUsers = {};
const usernames = {};

// Load existing messages
const rooms = {
  public: { messages: loadMessages("public"), users: new Set() },
  private: { messages: loadMessages("private"), users: new Set() }
};
function loadMessages(r) {
  const dir = r === "private" ? DATA_PRIVATE : DATA_PUBLIC;
  try { return JSON.parse(fs.readFileSync(path.join(dir, "messages.json"), "utf8")); } catch { return []; }
}
function saveMessages(r) {
  const dir = r === "private" ? DATA_PRIVATE : DATA_PUBLIC;
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify(rooms[r].messages, null, 2));
}

try {
  fs.readdirSync(UPLOAD_DIR).forEach(f => {
    const fp = path.join(UPLOAD_DIR, f);
    try { if (Date.now() - fs.statSync(fp).mtimeMs > FILE_EXPIRY) fs.unlinkSync(fp); } catch {}
  });
} catch {}

// Trust proxy headers (X-Forwarded-*) so WebAuthn origin/RP ID are correct
// when TLS is terminated by Caddy/Nginx in front of the app.
app.set("trust proxy", true);
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads/public", express.static(UPLOAD_PUBLIC));
app.use("/uploads/private", express.static(UPLOAD_PRIVATE));
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

// --- Web Push (VAPID) ---
// Generate a valid keypair at runtime so web-push never crashes on bogus/missing hardcoded keys.
let vapidKeys;
try {
  if (fs.existsSync(path.join(__dirname, ".vapidkeys"))) {
    vapidKeys = JSON.parse(fs.readFileSync(path.join(__dirname, ".vapidkeys"), "utf8"));
  } else {
    vapidKeys = webpush.generateVAPIDKeys();
    fs.writeFileSync(path.join(__dirname, ".vapidkeys"), JSON.stringify(vapidKeys));
  }
} catch (e) {
  vapidKeys = webpush.generateVAPIDKeys();
}
try {
  webpush.setVapidDetails("mailto:anon-chat@example.com", vapidKeys.publicKey, vapidKeys.privateKey);
  console.log("Web Push VAPID ready");
} catch (e) {
  console.error("Web Push VAPID setup failed:", e.message);
}
const pushStore = require("./push-store");
app.get("/vapid-public-key", (req, res) => res.json({ key: vapidKeys.publicKey }));
app.post("/push-subscribe", (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: "Bad subscription" });
  pushStore.add(sub);
  res.json({ ok: true });
});
app.post("/push-unsubscribe", (req, res) => {
  const sub = req.body && req.body.subscription;
  if (sub && sub.endpoint) pushStore.remove(sub.endpoint);
  res.json({ ok: true });
});
function sendPushToAll(payload) {
  const subs = pushStore.getAll();
  if (!subs.length) return;
  subs.forEach(sub => {
    webpush.sendNotification(sub, payload).catch(err => {
      if (err.statusCode === 404 || err.statusCode === 410) pushStore.remove(sub.endpoint);
    });
  });
}

// --- Private room password (scrypt hash in Data/private/password.json) ---
const passwordUtil = require("./password-util");
const passkeyStore = require("./passkey-store");

function loadStoredPassword() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_PRIVATE, "password.json"), "utf8")); }
  catch { return null; }
}
function checkPrivatePassword(password) {
  return passwordUtil.verifyPassword(password, loadStoredPassword());
}

// --- Short-lived HMAC token: proves a passkey sign-in without retyping the password ---
function loadTokenSecret() {
  const file = path.join(DATA_PRIVATE, ".token-secret");
  try {
    const s = fs.readFileSync(file, "utf8");
    if (/^[0-9a-f]{64}$/.test(s)) return s;
  } catch {}
  const s = crypto.randomBytes(32).toString("hex");
  try { fs.writeFileSync(file, s, { mode: 0o600 }); } catch {}
  return s;
}
const TOKEN_SECRET = loadTokenSecret();
function issuePrivateToken() {
  const exp = Date.now() + 5 * 60 * 1000; // valid 5 minutes, per join attempt
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update("private:" + exp).digest("hex");
  return exp + "." + sig;
}
function verifyPrivateToken(token) {
  if (typeof token !== "string" || !/^\d{13}\.[0-9a-f]{64}$/.test(token)) return false;
  const expStr = token.slice(0, 13);
  if (Date.now() > Number(expStr)) return false;
  const expect = crypto.createHmac("sha256", TOKEN_SECRET).update("private:" + expStr).digest("hex");
  try {
    const a = Buffer.from(token.slice(14), "hex");
    const b = Buffer.from(expect, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// --- Passkeys (WebAuthn) — passwordless unlock for #Private ---
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");
const { isoBase64URL } = require("@simplewebauthn/server/helpers");

// WebAuthn needs a secure context (HTTPS or localhost) — the UI hides passkey
// features otherwise, but the endpoints stay harmless if called directly.
function webAuthnOrigin(req) {
  const host = req.get("x-forwarded-host") || req.get("host") || req.hostname;
  return req.protocol + "://" + host;
}
function webAuthnRpID(req) {
  return req.hostname;
}

const CHALLENGE_TTL = 5 * 60 * 1000;
const pendingChallenges = new Map(); // challenge -> { type: "reg" | "auth", expires }
function putChallenge(type, challenge) {
  const now = Date.now();
  for (const [k, v] of pendingChallenges) if (v.expires < now) pendingChallenges.delete(k);
  pendingChallenges.set(challenge, { type, expires: now + CHALLENGE_TTL });
}
function takeChallenge(type, challenge) {
  if (!challenge) return null;
  const c = pendingChallenges.get(challenge);
  if (!c || c.type !== type || c.expires < Date.now()) return null;
  pendingChallenges.delete(challenge);
  return challenge;
}
function parseClientData(response) {
  try {
    const buf = isoBase64URL.toBuffer(response.response.clientDataJSON);
    return JSON.parse(Buffer.from(buf).toString("utf8"));
  } catch { return null; }
}

// Step 1 of registration: prove the room password, then get WebAuthn options.
app.post("/passkey/register/options", (req, res) => {
  const { password, label } = req.body || {};
  if (!checkPrivatePassword(password)) return res.status(401).json({ error: "Wrong password" });
  const rpID = webAuthnRpID(req);
  const existing = passkeyStore.getAll().filter(c => !c.rpId || c.rpId === rpID);
  generateRegistrationOptions({
    rpName: "Anon Chat",
    rpID,
    userName: String(label || "anon-passkey").substring(0, 64),
    userID: crypto.randomBytes(16),
    attestationType: "none",
    excludeCredentials: existing.map(c => ({ id: c.id, transports: c.transports })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    timeout: 60000,
  }).then(options => {
    putChallenge("reg", options.challenge);
    res.json({ options });
  }).catch(e => {
    console.error("passkey register options:", e);
    res.status(500).json({ error: "Could not create passkey options" });
  });
});

// Step 2 of registration: verify the authenticator's attestation and store the public key.
app.post("/passkey/register/verify", (req, res) => {
  const { response, label } = req.body || {};
  if (!response || !response.response || !response.response.clientDataJSON) {
    return res.status(400).json({ error: "Bad passkey response" });
  }
  const clientData = parseClientData(response);
  if (!clientData || clientData.type !== "webauthn.create") {
    return res.status(400).json({ error: "Bad client data" });
  }
  const expectedChallenge = takeChallenge("reg", clientData.challenge);
  if (!expectedChallenge) return res.status(400).json({ error: "Passkey challenge expired — try again" });
  const rpID = webAuthnRpID(req);
  const origin = webAuthnOrigin(req);
  verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: false,
  }).then(result => {
    if (!result.verified || !result.registrationInfo) {
      return res.status(400).json({ error: "Passkey verification failed" });
    }
    const cred = result.registrationInfo.credential;
    passkeyStore.add({
      id: cred.id,
      publicKey: isoBase64URL.fromBuffer(cred.publicKey),
      counter: cred.counter || 0,
      transports: cred.transports || (response.response && response.response.transports) || [],
      rpId: rpID,
      label: String(label || "Passkey").substring(0, 64),
      createdAt: new Date().toISOString(),
    });
    res.json({ ok: true });
  }).catch(e => {
    console.error("passkey register verify:", e.message || e);
    res.status(400).json({ error: "Passkey verification failed" });
  });
});

// Sign-in step 1: challenge (401 if no passkey was ever saved for this site).
app.post("/passkey/login/options", (req, res) => {
  const rpID = webAuthnRpID(req);
  const creds = passkeyStore.getAll().filter(c => c.rpId === rpID);
  if (!creds.length) return res.status(401).json({ error: "No passkey saved for this site yet" });
  generateAuthenticationOptions({
    rpID,
    allowCredentials: creds.map(c => ({ id: c.id, transports: c.transports })),
    userVerification: "preferred",
    timeout: 60000,
  }).then(options => {
    putChallenge("auth", options.challenge);
    res.json({ options });
  }).catch(e => {
    console.error("passkey login options:", e);
    res.status(500).json({ error: "Could not create sign-in options" });
  });
});

// Sign-in step 2: verify the assertion and hand back a short-lived join token.
app.post("/passkey/login/verify", (req, res) => {
  const { response } = req.body || {};
  if (!response || !response.response || !response.response.clientDataJSON) {
    return res.status(400).json({ error: "Bad passkey response" });
  }
  const clientData = parseClientData(response);
  if (!clientData || clientData.type !== "webauthn.get") {
    return res.status(400).json({ error: "Bad client data" });
  }
  const expectedChallenge = takeChallenge("auth", clientData.challenge);
  if (!expectedChallenge) return res.status(400).json({ error: "Passkey challenge expired — try again" });
  const rpID = webAuthnRpID(req);
  const origin = webAuthnOrigin(req);
  const cred = passkeyStore.find(response.id);
  if (!cred || cred.rpId !== rpID) return res.status(401).json({ error: "Unknown passkey for this site" });
  verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: {
      id: cred.id,
      publicKey: isoBase64URL.toBuffer(cred.publicKey),
      counter: cred.counter || 0,
      transports: cred.transports,
    },
    requireUserVerification: false,
  }).then(result => {
    if (!result.verified) return res.status(401).json({ error: "Passkey verification failed" });
    const newCounter = result.authenticationInfo.newCounter || 0;
    // Reject cloned authenticators (both counters known and not increasing).
    if (newCounter > 0 && (cred.counter || 0) > 0 && newCounter <= cred.counter) {
      return res.status(401).json({ error: "Passkey failed a security check" });
    }
    passkeyStore.updateCounter(cred.id, newCounter);
    res.json({ token: issuePrivateToken() });
  }).catch(e => {
    console.error("passkey login verify:", e.message || e);
    res.status(401).json({ error: "Passkey verification failed" });
  });
});

const sanitize = (name) => name.replace(/[^a-zA-Z0-9._-]/g, "_").substring(0, 100);
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const room = req.body.room || "public";
    const dir = room === "private" ? UPLOAD_PRIVATE : UPLOAD_PUBLIC;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});
const upload = multer({ storage });
const uploadStore = require("./upload-store");

app.get("/limits", (req, res) => {
  res.json({ maxPrivateUploadMB, maxPublicMB: MAX_PUBLIC_MB });
});

app.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file" });
  const room = req.body.room || "public";
  if (room === "public" && req.file.size > MAX_PUBLIC_MB * 1024 * 1024) {
    fs.unlinkSync(req.file.path);
    return res.status(413).json({ error: "Public chat max " + MAX_PUBLIC_MB + "MB." });
  }
  if (room === "private" && req.file.size > maxPrivateUploadMB * 1024 * 1024) {
    fs.unlinkSync(req.file.path);
    return res.status(413).json({ error: "File exceeds " + Math.round(maxPrivateUploadMB / 1024) + "GB storage limit." });
  }
  const id = path.parse(req.file.filename).name;
  const safeName = sanitize(req.file.originalname);
  uploadStore.saveFile(id, safeName, req.file.mimetype, req.file.filename, req.file.size);
  const uploadUrl = room === "private" ? "/uploads/private/" + req.file.filename : "/uploads/public/" + req.file.filename;
  console.log("Uploaded:", safeName, Math.round(req.file.size / 1024) + "KB", "[" + room + "]");
  res.json({ url: uploadUrl, name: safeName, type: req.file.mimetype, expires: Date.now() + FILE_EXPIRY });
});

app.get("/file/:id", (req, res) => {
  const file = uploadStore.getFile(req.params.id);
  if (!file) return res.status(404).json({ error: "Not found" });
  res.redirect("/uploads/" + file.diskName);
});


const adjectives = ["Cool","Sneaky","Wild","Calm","Bold","Swift","Dark","Bright","Lone","Free","Happy","Clever"];
const nouns = ["Panda","Fox","Wolf","Eagle","Tiger","Owl","Bear","Hawk","Lynx","Raven","Cat","Dog"];
function randomName() {
  return adjectives[Math.floor(Math.random() * adjectives.length)] + nouns[Math.floor(Math.random() * nouns.length)] + Math.floor(Math.random() * 99);
}

io.on("connection", (socket) => {
  const ip = socket.handshake.headers["x-forwarded-for"] || socket.handshake.address;
  let username = randomName();
  usernames[socket.id] = username;
  console.log("Connect:", ip, "| Online:", Object.keys(usernames).length);
  socket.emit("welcome", { username });

  socket.on("set-name", (data) => {
    const oldName = usernames[socket.id];
    const newName = (data.name || "").trim().substring(0, 20) || randomName();
    usernames[socket.id] = newName;
    username = newName;
    socket.emit("name-changed", { username: newName });
    Object.keys(rooms).forEach(r => {
      if (rooms[r].users.has(socket.id)) io.to(r).emit("user-renamed", { oldName, newName });
    });
  });

  socket.on("join-room", (data) => {
    const { room, password, passkeyToken } = data;
    if (room === "private") {
      // Unlock with either the room password or a fresh passkey sign-in token.
      const unlocked = verifyPrivateToken(passkeyToken) || checkPrivatePassword(password);
      if (!unlocked) {
        socket.emit("error-msg", { message: "Wrong password" });
        return;
      }
    }
    socket.rooms.forEach(r => { if (r !== socket.id) socket.leave(r); });
    socket.join(room);
    if (!rooms[room]) rooms[room] = { messages: [], users: new Set() };
    rooms[room].users.add(socket.id);
    socket.emit("room-joined", { room, users: rooms[room].users.size, messages: rooms[room].messages.slice(-100) });
    socket.to(room).emit("user-joined", { username, users: rooms[room].users.size });
  });

  socket.on("message", (data) => {
    const { room, text, file } = data;
    const ip = socket.handshake.headers["x-forwarded-for"] || socket.handshake.address || "unknown";
    const now = Date.now();
    const sid = socket.id;
    if (room !== "private") {
      if (mutedUsers[sid] && now < mutedUsers[sid]) {
        socket.emit("error-msg", { message: "Slow down! Wait " + Math.ceil((mutedUsers[sid] - now) / 1000) + "s" });
        return;
      }
      delete mutedUsers[sid];
      if (!userMessages[sid]) userMessages[sid] = [];
      userMessages[sid] = userMessages[sid].filter(t => now - t < RATE_LIMIT.windowMs);
      if (userMessages[sid].length >= RATE_LIMIT.maxMessages) {
        mutedUsers[sid] = now + RATE_LIMIT.muteDurationMs;
        socket.emit("error-msg", { message: "Too many messages! Muted for 1 minute." });
        return;
      }
      userMessages[sid].push(now);
      if (file) {
        if (!userUploads[sid]) userUploads[sid] = [];
        userUploads[sid] = userUploads[sid].filter(t => now - t < RATE_LIMIT.fileWindowMs);
        if (userUploads[sid].length >= RATE_LIMIT.maxFileUploads) {
          socket.emit("error-msg", { message: "Too many uploads! Wait 5 minutes." });
          return;
        }
        userUploads[sid].push(now);
      }
      if (text && rooms[room]) {
        const lastMsgs = rooms[room].messages.slice(-20);
        const dup = lastMsgs.filter(m => m.username === usernames[sid] && m.text === text).length;
        if (dup >= 6) { socket.emit("error-msg", { message: "Stop spamming!" }); return; }
      }
    }
    const msg = { id: uuidv4(), username: usernames[sid], text, file, ip, time: new Date().toISOString(), room };
    if (rooms[room]) {
      rooms[room].messages.push(msg);
      if (rooms[room].messages.length > 10000) rooms[room].messages.shift();
      saveMessages(room);
    }
    io.to(room).emit("message", msg);
    // Push notifications only fire for #private messages
    if (room === "private") {
      sendPushToAll(JSON.stringify({
        title: "Anon Chat",
        body: (msg.username ? msg.username + ": " : "") + (msg.text || (msg.file ? "📎 " + (msg.file.name || "File") : "New message")),
        room: "private"
      }));
    }
    if (MESSAGE_EXPIRY) {
      setTimeout(() => {
        if (rooms[room]) {
          rooms[room].messages = rooms[room].messages.filter(m => m.id !== msg.id);
          io.to(room).emit("message-deleted", { id: msg.id });
          saveMessages(room);
        }
      }, MESSAGE_EXPIRY);
    }
  });

  socket.on("disconnect", () => {
    Object.keys(rooms).forEach(r => {
      if (rooms[r].users.has(socket.id)) {
        rooms[r].users.delete(socket.id);
        io.to(r).emit("user-left", { username: usernames[socket.id], users: rooms[r].users.size });
      }
    });
    delete usernames[socket.id];
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Anon Chat on http://0.0.0.0:" + PORT);
});
