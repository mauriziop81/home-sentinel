import crypto from "crypto";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import { OAuth2Client } from "google-auth-library";
import webpush from "web-push";
import { WebSocketServer } from "ws";
import { matchFaceFromDataUrl } from "./face-matcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = path.join(ROOT_DIR, "data");
const MEDIA_DIR = path.join(DATA_DIR, "media");
const STATE_PATH = path.join(DATA_DIR, "state.json");
const ENV_PATH = path.join(ROOT_DIR, ".env");

// Load .env without overwriting existing process.env variables (cloud-friendly)
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

fs.mkdirSync(MEDIA_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 3443);
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || "").trim();
const ENV_CAMERA_PIN = (process.env.CAMERA_PIN || "").trim();
const ENV_ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const googleOAuthClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// --- Default Persistent State ---
function createDefaultState() {
  const vapid =
    process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
      ? {
          publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
          privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
        }
      : webpush.generateVAPIDKeys();
  return {
    pinHash: hashPin(ENV_CAMERA_PIN || "1234"),
    vapid,
    config: {
      mode: "disarmed", // disarmed | night | away
      cameraName: "Salotto (Xiaomi 11T Pro)",
      motionSensitivity: 60,
      audioEnabled: true,
      audioThreshold: 65,
      faceRecognitionEnabled: true,
      faceMatchThreshold: 0.54,
      cooldownSeconds: 18,
      clipDurationSeconds: 7,
      autoSirenOnUnknown: false,
      autoFlashOnUnknown: false,
      videoQuality: "720p",
      retentionDays: 14,
      schedule: {
        enabled: false,
        armTime: "23:00",
        disarmTime: "07:00",
        targetMode: "night",
      },
      // 6 columns x 4 rows = 24 detection zones (all active by default)
      zones: Array(24).fill(true),
    },
    faces: [],
    events: [],
    pushSubscriptions: [],
  };
}

function hashPin(pin) {
  return crypto.createHash("sha256").update(`home-sentinel:${pin}`).digest("hex");
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    const init = createDefaultState();
    saveState(init);
    return init;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
    const def = createDefaultState();
    return {
      ...def,
      ...raw,
      config: {
        ...def.config,
        ...(raw.config || {}),
        schedule: { ...def.config.schedule, ...(raw.config?.schedule || {}) },
      },
    };
  } catch {
    const init = createDefaultState();
    saveState(init);
    return init;
  }
}

let cameraSocket = null;
const controllerSockets = new Map(); // clientId -> ws
let vaultBackupTimer = null;
const pendingMediaFetches = new Map(); // filename -> Array<{ resolve, reject, timer }>

function buildVaultSnapshot() {
  return {
    config: state.config,
    faces: state.faces,
    events: state.events,
    pushSubscriptions: state.pushSubscriptions,
    vapid: state.vapid,
    allowedEmails: state.allowedEmails,
  };
}

function scheduleVaultBackup() {
  if (!cameraSocket || cameraSocket.readyState !== 1) return;
  clearTimeout(vaultBackupTimer);
  vaultBackupTimer = setTimeout(() => {
    if (cameraSocket && cameraSocket.readyState === 1) {
      sendToCamera({ type: "vault_backup", state: buildVaultSnapshot() });
    }
  }, 600);
}

function saveState(st = state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2), "utf-8");
  scheduleVaultBackup();
}

function signMediaFilename(filename) {
  const safe = path.basename(String(filename || ""));
  return crypto
    .createHmac("sha256", state.pinHash || "home-sentinel")
    .update(`media:${safe}`)
    .digest("hex")
    .slice(0, 24);
}

function verifyMediaSig(filename, sig) {
  if (!filename || !sig) return false;
  const expected = signMediaFilename(filename);
  return String(sig) === expected;
}

function fetchMediaFromCamera(safeName) {
  if (!cameraSocket || cameraSocket.readyState !== 1) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const list = pendingMediaFetches.get(safeName) || [];
      pendingMediaFetches.set(
        safeName,
        list.filter((w) => w.resolve !== resolve)
      );
      resolve(false);
    }, 12000);

    const existing = pendingMediaFetches.get(safeName);
    if (existing && existing.length > 0) {
      existing.push({ resolve, timer });
      return;
    }
    pendingMediaFetches.set(safeName, [{ resolve, timer }]);
    sendToCamera({ type: "vault_fetch_media", filename: safeName });
  });
}

function resolvePendingMediaFetch(safeName, ok) {
  const waiters = pendingMediaFetches.get(safeName) || [];
  pendingMediaFetches.delete(safeName);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve(ok);
  }
}

function setupWebPush() {
  try {
    if (state.vapid?.publicKey && state.vapid?.privateKey) {
      webpush.setVapidDetails(
        "mailto:sentinel@home.local",
        state.vapid.publicKey,
        state.vapid.privateKey
      );
    }
  } catch (err) {
    console.warn("VAPID setup warning:", err.message);
  }
}

const state = loadState();
if (!Array.isArray(state.allowedEmails)) state.allowedEmails = [];
if (!state.sessions || typeof state.sessions !== "object") {
  state.sessions = {};
  // Migrate any legacy PIN tokens as camera-only when Google OAuth is active
  if (Array.isArray(state.tokens)) {
    for (const t of state.tokens) {
      state.sessions[t] = {
        role: GOOGLE_CLIENT_ID ? "camera" : "controller",
        createdAt: Date.now(),
      };
    }
  }
  saveState();
}

function getEffectiveAllowedEmails() {
  const set = new Set([
    ...ENV_ALLOWED_EMAILS,
    ...(state.allowedEmails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean),
  ]);
  return Array.from(set);
}

function addSession(token, meta) {
  state.sessions[token] = { ...meta, createdAt: Date.now() };
  const entries = Object.entries(state.sessions).sort(
    (a, b) => (b[1]?.createdAt || 0) - (a[1]?.createdAt || 0)
  );
  state.sessions = Object.fromEntries(entries.slice(0, 30));
  saveState();
}

function removeSession(token) {
  if (token && state.sessions[token]) {
    delete state.sessions[token];
    saveState();
  }
}

function getSession(token) {
  if (!token) return null;
  return state.sessions[token] || null;
}

// Simple rate limit for camera PIN login (anti brute-force)
const loginAttempts = new Map(); // ip -> { count, resetAt }
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) return true;
  return rec.count < 8;
}
function recordLoginFailure(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    rec.count += 1;
  }
}

setupWebPush();

// --- Camera Live Runtime State ---
let cameraStatus = {
  online: false,
  lastSeen: null,
  batteryPct: null,
  charging: null,
  stealth: false,
  torchOn: false,
  sirenOn: false,
  aiReady: false,
  facingMode: "environment",
  resolution: "",
  audioLevel: 0,
};

function broadcastToControllers(payload) {
  const msg = JSON.stringify(payload);
  for (const ws of controllerSockets.values()) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

function sendToCamera(payload) {
  if (cameraSocket && cameraSocket.readyState === 1) {
    cameraSocket.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function broadcastAll(payload) {
  broadcastToControllers(payload);
  sendToCamera(payload);
}

async function sendWebPush(title, body, data = {}, image = null) {
  if (!state.pushSubscriptions.length) return;
  const payload = JSON.stringify({ title, body, image, data });
  const dead = [];
  await Promise.all(
    state.pushSubscriptions.map(async (sub, idx) => {
      try {
        await webpush.sendNotification(sub, payload);
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          dead.push(idx);
        }
      }
    })
  );
  if (dead.length) {
    state.pushSubscriptions = state.pushSubscriptions.filter((_, i) => !dead.includes(i));
    saveState();
  }
}

function pruneOldEvents() {
  const days = Math.max(1, Number(state.config.retentionDays || 14));
  const cutoff = Date.now() - days * 86400 * 1000;
  const kept = [];
  for (const ev of state.events) {
    if (ev.timestamp >= cutoff) {
      kept.push(ev);
    } else {
      deleteEventMedia(ev);
    }
  }
  // Also cap max events at 250
  while (kept.length > 250) {
    const old = kept.pop();
    deleteEventMedia(old);
  }
  if (kept.length !== state.events.length) {
    state.events = kept;
    saveState();
  }
}

function deleteEventMedia(ev) {
  const removed = [];
  for (const field of ["photoFile", "clipFile"]) {
    if (ev[field]) {
      const safe = path.basename(ev[field]);
      removed.push(safe);
      const fp = path.join(MEDIA_DIR, safe);
      if (fs.existsSync(fp)) {
        try { fs.unlinkSync(fp); } catch {}
      }
    }
  }
  if (removed.length) {
    sendToCamera({ type: "vault_delete_media", files: removed });
  }
}

function saveBase64Media(dataUrl, prefix, defaultExt) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1];
  let ext = defaultExt;
  if (mime.includes("jpeg") || mime.includes("jpg")) ext = "jpg";
  else if (mime.includes("png")) ext = "png";
  else if (mime.includes("webp")) ext = "webp";
  else if (mime.includes("mp4")) ext = "mp4";
  else if (mime.includes("webm")) ext = "webm";

  const filename = `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`;
  const buf = Buffer.from(match[2], "base64");
  fs.writeFileSync(path.join(MEDIA_DIR, filename), buf);
  return filename;
}

// --- Express App ---
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "35mb" }));

// Health check for Render / Cloud
app.get("/health", (_req, res) => {
  res.json({ ok: true, cameraOnline: cameraStatus.online });
});

// Static PWA files
app.use(express.static(PUBLIC_DIR, { etag: false, maxAge: 0 }));

function extractToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  if (req.query?.token) return String(req.query.token);
  return "";
}

function requireAuth(req, res, next) {
  const token = extractToken(req);
  const session = getSession(token);
  if (!session || session.role !== "controller") {
    return res.status(401).json({ error: "Autenticazione Google richiesta" });
  }
  req.session = session;
  next();
}

function requireAnyAuth(req, res, next) {
  const token = extractToken(req);
  const session = getSession(token);
  if (!session) {
    return res.status(401).json({ error: "Autenticazione richiesta" });
  }
  req.session = session;
  next();
}

// --- Auth Endpoints ---
app.get("/api/auth/info", (_req, res) => {
  res.json({
    googleEnabled: Boolean(GOOGLE_CLIENT_ID),
    googleClientId: GOOGLE_CLIENT_ID || null,
  });
});

app.post("/api/auth/google", async (req, res) => {
  if (!googleOAuthClient) {
    return res.status(400).json({ error: "Login Google non configurato sul server" });
  }
  const credential = String(req.body?.credential || "").trim();
  if (!credential) {
    return res.status(400).json({ error: "Token Google mancante" });
  }
  try {
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const email = String(payload?.email || "").trim().toLowerCase();
    if (!email || !payload?.email_verified) {
      return res.status(403).json({ error: "Email Google non verificata" });
    }

    const allowed = getEffectiveAllowedEmails();
    if (allowed.length === 0) {
      // First Google user to log in becomes initial owner in whitelist
      state.allowedEmails = [email];
      saveState();
    } else if (!allowed.includes(email)) {
      return res.status(403).json({
        error: `Accesso negato: ${email} non è nella lista email autorizzate.`,
      });
    }

    const token = crypto.randomBytes(24).toString("hex");
    const user = {
      email,
      name: payload?.name || email,
      picture: payload?.picture || "",
    };
    addSession(token, { role: "controller", ...user });
    res.json({ ok: true, token, user });
  } catch (err) {
    console.warn("Google auth error:", err.message);
    res.status(401).json({ error: "Verifica token Google fallita" });
  }
});

app.post("/api/auth/login", (req, res) => {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (!checkLoginRateLimit(ip)) {
    return res.status(429).json({ error: "Troppi tentativi, riprova tra 15 minuti" });
  }
  const pin = String(req.body?.pin || "").trim();
  if (!pin || hashPin(pin) !== state.pinHash) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: "Chiave / PIN non valido" });
  }
  const token = crypto.randomBytes(24).toString("hex");
  // When Google Login is active, PIN login ONLY authenticates the Xiaomi camera (never the Controller!)
  const role = GOOGLE_CLIENT_ID ? "camera" : "controller";
  addSession(token, { role });
  res.json({ ok: true, token, role });
});

app.post("/api/auth/logout", requireAnyAuth, (req, res) => {
  removeSession(extractToken(req));
  res.json({ ok: true });
});

app.put("/api/auth/allowed-emails", requireAuth, (req, res) => {
  const raw = Array.isArray(req.body?.emails) ? req.body.emails : [];
  const clean = Array.from(
    new Set(
      raw
        .map((e) => String(e).trim().toLowerCase())
        .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    )
  );
  const myEmail = req.session?.email?.toLowerCase();
  if (myEmail && !clean.includes(myEmail)) {
    clean.unshift(myEmail);
  }
  if (!clean.length) {
    return res.status(400).json({ error: "Inserisci almeno un indirizzo email valido" });
  }
  state.allowedEmails = clean;
  // Revoke any controller sessions whose email was removed
  const effective = new Set(getEffectiveAllowedEmails());
  for (const [tok, sess] of Object.entries(state.sessions)) {
    if (sess.role === "controller" && sess.email && !effective.has(sess.email.toLowerCase())) {
      delete state.sessions[tok];
    }
  }
  saveState();
  res.json({ ok: true, allowedEmails: getEffectiveAllowedEmails() });
});

app.put("/api/auth/pin", requireAuth, (req, res) => {
  const currentPin = String(req.body?.currentPin || "").trim();
  const newPin = String(req.body?.newPin || "").trim();
  if (hashPin(currentPin) !== state.pinHash) {
    return res.status(400).json({ error: "Chiave/PIN attuale errato" });
  }
  if (newPin.length < 4) {
    return res.status(400).json({ error: "La nuova chiave deve avere almeno 4 caratteri" });
  }
  state.pinHash = hashPin(newPin);
  saveState();
  res.json({ ok: true });
});

// --- Media Serving (Controller auth OR signed Push notification link; auto-fetches from Xiaomi Vault if Render restarted!) ---
app.get("/media/:filename", async (req, res) => {
  const safeName = path.basename(req.params.filename);
  const token = extractToken(req);
  const session = getSession(token);
  const sigOk = verifyMediaSig(safeName, req.query?.sig);
  if ((!session || session.role !== "controller") && !sigOk) {
    return res.status(401).json({ error: "Autenticazione richiesta" });
  }

  const fullPath = path.join(MEDIA_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    const fetched = await fetchMediaFromCamera(safeName);
    if (!fetched || !fs.existsSync(fullPath)) {
      return res.status(404).end();
    }
  }
  res.setHeader("Cache-Control", "private, max-age=604800");
  res.sendFile(fullPath);
});

// --- Xiaomi Vault On-Demand Media Upload ---
app.post("/api/vault/media/:filename", requireAnyAuth, (req, res) => {
  const safeName = path.basename(req.params.filename);
  const b64 = String(req.body?.dataBase64 || "");
  if (!safeName || !b64) {
    resolvePendingMediaFetch(safeName, false);
    return res.status(400).json({ error: "Dati media mancanti" });
  }
  try {
    fs.writeFileSync(path.join(MEDIA_DIR, safeName), Buffer.from(b64, "base64"));
    resolvePendingMediaFetch(safeName, true);
    res.json({ ok: true });
  } catch (err) {
    resolvePendingMediaFetch(safeName, false);
    res.status(500).json({ error: err.message });
  }
});

// --- Bootstrap ---
app.get("/api/bootstrap", requireAuth, (req, res) => {
  pruneOldEvents();
  res.json({
    config: state.config,
    faces: state.faces,
    events: state.events,
    cameraStatus,
    vapidPublicKey: state.vapid.publicKey,
    googleEnabled: Boolean(GOOGLE_CLIENT_ID),
    allowedEmails: getEffectiveAllowedEmails(),
    currentUser: req.session?.email
      ? { email: req.session.email, name: req.session.name, picture: req.session.picture }
      : null,
  });
});

// --- Config ---
app.put("/api/config", requireAuth, (req, res) => {
  const patch = req.body || {};
  state.config = {
    ...state.config,
    ...patch,
    schedule: {
      ...state.config.schedule,
      ...(patch.schedule || {}),
    },
  };
  saveState();
  broadcastAll({ type: "config_updated", config: state.config });
  res.json({ ok: true, config: state.config });
});

// --- Familiar Faces Registry ---
app.post("/api/faces", requireAuth, (req, res) => {
  const { name, role, descriptor, descriptors, avatarDataUrl, existingFaceId } = req.body || {};
  const descList = Array.isArray(descriptors)
    ? descriptors
    : Array.isArray(descriptor)
      ? [descriptor]
      : [];

  if (!descList.length || !Array.isArray(descList[0]) || descList[0].length < 64) {
    return res.status(400).json({ error: "Impronta facciale (descriptor) non valida" });
  }

  // Append sample to existing person
  if (existingFaceId) {
    const face = state.faces.find((f) => f.id === existingFaceId);
    if (!face) return res.status(404).json({ error: "Persona non trovata" });
    face.descriptors.push(...descList);
    if (face.descriptors.length > 10) face.descriptors = face.descriptors.slice(-10);
    saveState();
    broadcastAll({ type: "faces_updated", faces: state.faces });
    return res.json({ ok: true, face, faces: state.faces });
  }

  const cleanName = String(name || "").trim();
  if (!cleanName) return res.status(400).json({ error: "Nome obbligatorio" });

  // Merge if same name already exists (case-insensitive)
  const same = state.faces.find((f) => f.name.toLowerCase() === cleanName.toLowerCase());
  if (same) {
    same.descriptors.push(...descList);
    if (same.descriptors.length > 10) same.descriptors = same.descriptors.slice(-10);
    if (avatarDataUrl && !same.avatarFile) {
      same.avatarFile = saveBase64Media(avatarDataUrl, "face", "jpg");
    }
    saveState();
    broadcastAll({ type: "faces_updated", faces: state.faces });
    return res.json({ ok: true, face: same, faces: state.faces });
  }

  const avatarFile = avatarDataUrl ? saveBase64Media(avatarDataUrl, "face", "jpg") : null;
  if (avatarFile && avatarDataUrl) {
    sendToCamera({ type: "vault_save_media", filename: avatarFile, dataUrl: avatarDataUrl });
  }
  const face = {
    id: crypto.randomUUID(),
    name: cleanName,
    role: String(role || "Familiare").trim(),
    avatarFile,
    descriptors: descList,
    createdAt: Date.now(),
  };
  state.faces.push(face);
  saveState();
  broadcastAll({ type: "faces_updated", faces: state.faces });
  res.json({ ok: true, face, faces: state.faces });
});

app.delete("/api/faces/:id", requireAuth, (req, res) => {
  const idx = state.faces.findIndex((f) => f.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Non trovato" });
  const [removed] = state.faces.splice(idx, 1);
  if (removed.avatarFile) {
    const fp = path.join(MEDIA_DIR, path.basename(removed.avatarFile));
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch {}
    }
  }
  saveState();
  broadcastAll({ type: "faces_updated", faces: state.faces });
  res.json({ ok: true, faces: state.faces });
});

// --- Events & Alerts ---
app.post("/api/events", requireAnyAuth, async (req, res) => {
  let {
    type = "motion",
    label = "Movimento rilevato",
    personName = null,
    confidence = null,
    faceDescriptor = null,
    photoDataUrl = null,
    clipDataUrl = null,
    notify = true,
  } = req.body || {};

  // Native Android camera detected a face via ML Kit -> verify Familiar vs Unknown using exact 128D model!
  if (type === "face_check" && photoDataUrl) {
    try {
      const matched = await matchFaceFromDataUrl(
        photoDataUrl,
        state.faces,
        Number(state.config.faceMatchThreshold || 0.54)
      );
      if (matched?.faceFound) {
        faceDescriptor = matched.descriptor;
        confidence = matched.confidence;
        if (matched.isFamiliar) {
          type = "familiar";
          personName = matched.matchedName;
          label = `Volto familiare: ${matched.matchedName} (${matched.confidence}%)`;
          notify = false;
        } else {
          type = "unknown";
          label = "Volto sconosciuto rilevato";
          notify = true;
        }
      } else {
        type = "unknown";
        label = "Volto sconosciuto rilevato";
        notify = true;
      }
    } catch (err) {
      console.warn("Face match fallback:", err.message);
      type = "unknown";
      label = "Volto sconosciuto rilevato";
      notify = true;
    }
  }

  const photoFile = photoDataUrl ? saveBase64Media(photoDataUrl, "snap", "jpg") : null;
  const clipFile = clipDataUrl ? saveBase64Media(clipDataUrl, "clip", "webm") : null;

  const ev = {
    id: crypto.randomUUID(),
    type, // unknown | familiar | motion | audio | manual
    label,
    personName,
    confidence,
    faceDescriptor: Array.isArray(faceDescriptor) ? faceDescriptor : null,
    photoFile,
    clipFile,
    timestamp: Date.now(),
  };

  state.events.unshift(ev);
  pruneOldEvents();
  saveState();

  broadcastToControllers({ type: "new_event", event: ev });

  if (notify && (type === "unknown" || type === "motion" || type === "audio")) {
    const title =
      type === "unknown"
        ? "🚨 Volto sconosciuto rilevato!"
        : type === "audio"
          ? "🔊 Rumore anomalo rilevato"
          : "👁️ Movimento rilevato";
    const imageUrl = photoFile
      ? `/media/${encodeURIComponent(photoFile)}?sig=${signMediaFilename(photoFile)}`
      : null;
    sendWebPush(title, `${label} — ${state.config.cameraName}`, { eventId: ev.id, photoFile }, imageUrl);
  }

  res.json({ ok: true, event: ev });
});

app.patch("/api/events/:id/clip", requireAnyAuth, (req, res) => {
  const ev = state.events.find((e) => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: "Evento non trovato" });
  const clipFile = saveBase64Media(req.body?.clipDataUrl, "clip", "webm");
  if (clipFile) {
    ev.clipFile = clipFile;
    saveState();
    broadcastToControllers({ type: "event_updated", event: ev });
  }
  res.json({ ok: true, event: ev });
});

app.post("/api/events/delete-batch", requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? new Set(req.body.ids.map(String)) : new Set();
  if (!ids.size) return res.json({ ok: true, deleted: 0 });
  const kept = [];
  let deleted = 0;
  for (const ev of state.events) {
    if (ids.has(ev.id)) {
      deleteEventMedia(ev);
      deleted++;
    } else {
      kept.push(ev);
    }
  }
  state.events = kept;
  saveState();
  broadcastToControllers({ type: "events_deleted_batch", ids: Array.from(ids) });
  res.json({ ok: true, deleted });
});

app.delete("/api/events/:id", requireAuth, (req, res) => {
  const idx = state.events.findIndex((e) => e.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Evento non trovato" });
  const [removed] = state.events.splice(idx, 1);
  deleteEventMedia(removed);
  saveState();
  broadcastToControllers({ type: "event_deleted", id: req.params.id });
  res.json({ ok: true });
});

app.delete("/api/events", requireAuth, (_req, res) => {
  for (const ev of state.events) deleteEventMedia(ev);
  state.events = [];
  saveState();
  broadcastToControllers({ type: "events_cleared" });
  res.json({ ok: true });
});

// --- Web Push Subscription ---
app.post("/api/push/subscribe", requireAuth, (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint) return res.status(400).json({ error: "Subscription non valida" });
  const exists = state.pushSubscriptions.some((s) => s.endpoint === sub.endpoint);
  if (!exists) {
    state.pushSubscriptions.push(sub);
    saveState();
  }
  res.json({ ok: true });
});

// --- HTTP + WebSocket Server ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get("token") || "";
  const role = url.searchParams.get("role") || "controller";
  const clientId = crypto.randomUUID();

  const session = getSession(token);
  if (!session || (role !== "camera" && session.role !== "controller")) {
    ws.close(4001, "Unauthorized");
    return;
  }

  if (role === "camera") {
    if (cameraSocket && cameraSocket.readyState === 1) {
      try { cameraSocket.close(4002, "Replaced by newer camera connection"); } catch {}
    }
    cameraSocket = ws;
    cameraStatus = { ...cameraStatus, online: true, lastSeen: Date.now() };
    broadcastToControllers({ type: "camera_status", status: cameraStatus });
    const isFreshBoot =
      state.faces.length === 0 &&
      state.events.length === 0 &&
      state.pushSubscriptions.length === 0;
    if (isFreshBoot) {
      // Ask Xiaomi local vault to restore saved faces, events, config & push subscriptions after Render restart
      ws.send(JSON.stringify({ type: "vault_request_restore" }));
    } else {
      ws.send(JSON.stringify({ type: "config_updated", config: state.config }));
      ws.send(JSON.stringify({ type: "faces_updated", faces: state.faces }));
      ws.send(JSON.stringify({ type: "vault_backup", state: buildVaultSnapshot() }));
    }
  } else {
    controllerSockets.set(clientId, ws);
    ws.send(JSON.stringify({ type: "welcome", clientId, cameraStatus }));
  }

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (role === "camera") {
      if (msg.type === "heartbeat") {
        cameraStatus = {
          ...cameraStatus,
          ...msg.status,
          online: true,
          lastSeen: Date.now(),
        };
        broadcastToControllers({ type: "camera_status", status: cameraStatus });
      } else if (msg.targetId && controllerSockets.has(msg.targetId)) {
        // Relay WebRTC answer / ICE / snapshot directly to requesting controller
        const target = controllerSockets.get(msg.targetId);
        if (target.readyState === 1) target.send(JSON.stringify(msg));
      } else if (msg.type === "zone_preview" || msg.type === "live_frame" || msg.type === "live_audio") {
        broadcastToControllers(msg);
      } else if (msg.type === "vault_media_missing" && msg.filename) {
        resolvePendingMediaFetch(path.basename(String(msg.filename)), false);
      } else if (msg.type === "vault_restore" && msg.state) {
        const v = msg.state;
        const isFresh =
          state.faces.length === 0 &&
          state.events.length === 0 &&
          state.pushSubscriptions.length === 0;
        if (isFresh) {
          if (v.config) {
            state.config = {
              ...state.config,
              ...v.config,
              schedule: { ...state.config.schedule, ...(v.config.schedule || {}) },
            };
          }
          if (Array.isArray(v.faces)) state.faces = v.faces;
          if (Array.isArray(v.events)) state.events = v.events;
          if (Array.isArray(v.pushSubscriptions)) state.pushSubscriptions = v.pushSubscriptions;
          if (v.vapid?.publicKey && v.vapid?.privateKey && !process.env.VAPID_PRIVATE_KEY) {
            state.vapid = v.vapid;
            setupWebPush();
          }
          if (Array.isArray(v.allowedEmails) && v.allowedEmails.length) {
            state.allowedEmails = Array.from(
              new Set([...state.allowedEmails, ...v.allowedEmails])
            );
          }
          fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf-8");
          console.log(
            `Vault ripristinato dallo Xiaomi: ${state.faces.length} volti, ${state.events.length} eventi, ${state.pushSubscriptions.length} push`
          );
        }
        ws.send(JSON.stringify({ type: "config_updated", config: state.config }));
        ws.send(JSON.stringify({ type: "faces_updated", faces: state.faces }));
        broadcastToControllers({ type: "config_updated", config: state.config });
        broadcastToControllers({ type: "faces_updated", faces: state.faces });
      }
    } else {
      // Controller -> Camera commands & streaming signaling
      if (
        [
          "webrtc_start",
          "webrtc_offer",
          "webrtc_ice",
          "webrtc_stop",
          "live_start",
          "live_stop",
          "intercom_audio",
          "cmd",
        ].includes(msg.type)
      ) {
        sendToCamera({ ...msg, fromId: clientId });
      }
    }
  });

  ws.on("close", () => {
    if (role === "camera" && cameraSocket === ws) {
      cameraSocket = null;
      cameraStatus = { ...cameraStatus, online: false, lastSeen: Date.now() };
      broadcastToControllers({ type: "camera_status", status: cameraStatus });
      if (state.config.mode !== "disarmed") {
        sendWebPush(
          "⚠️ Telecamera Offline!",
          `${state.config.cameraName} ha perso la connessione.`
        );
      }
    } else {
      controllerSockets.delete(clientId);
      sendToCamera({ type: "webrtc_stop", fromId: clientId });
    }
  });
});

// --- Automatic Schedule Checker (every 30s) ---
setInterval(() => {
  const sched = state.config.schedule;
  if (!sched?.enabled) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  if (hhmm === sched.armTime && state.config.mode === "disarmed") {
    state.config.mode = sched.targetMode || "night";
    saveState();
    broadcastAll({ type: "config_updated", config: state.config });
  } else if (hhmm === sched.disarmTime && state.config.mode !== "disarmed") {
    state.config.mode = "disarmed";
    saveState();
    broadcastAll({ type: "config_updated", config: state.config });
  }
}, 30000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Home Sentinel attivo su http://localhost:${PORT}`);
});
