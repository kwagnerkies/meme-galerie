'use strict';

// Meme-Galerie – kleiner Webserver ohne externe Abhängigkeiten.
// Bilder liegen in DATA_DIR/uploads, Metadaten in DATA_DIR/memes.json.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TYPES, processImage } = require('./image');
const video = require('./video');
const { createOidcClient } = require('./oidc');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
// Raw video uploads wait here for ffmpeg; inside DATA_DIR because the container root is read-only
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const DB_FILE = path.join(DATA_DIR, 'memes.json');
const SESSION_FILE = path.join(DATA_DIR, 'sessions.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CHANGELOG_FILE = path.join(__dirname, 'changelog.json');
// Optional Flow UI (web/, built with `npm run build` there). Users opt in with the "ui=flow" cookie.
const FLOW_DIR = path.join(__dirname, 'web', 'dist');
const FLOW_INDEX = path.join(FLOW_DIR, 'index.html');

const USERNAME = process.env.APP_USERNAME || 'cloud';
const PASSWORD = process.env.APP_PASSWORD || 'hosting';
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024;
const MAX_VIDEO_BYTES = Number(process.env.MAX_VIDEO_MB || 100) * 1024 * 1024;
// Hinter dem mittwald-Proxy kommt die echte Client-IP aus X-Forwarded-For
const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';

// OpenID Connect (e.g. Keycloak): optional, enabled when OIDC_ISSUER is set. The password login
// for the standard user stays available in addition.
const OIDC_ISSUER = process.env.OIDC_ISSUER || '';
const OIDC_CLIENT_ID = process.env.OIDC_CLIENT_ID || '';
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');
const OIDC_ENABLED = Boolean(OIDC_ISSUER);
if (OIDC_ENABLED && (!OIDC_CLIENT_ID || !/^https?:\/\/[^/]+$/.test(APP_URL))) {
  console.error('FEHLER: Für OIDC müssen OIDC_CLIENT_ID und APP_URL (z. B. https://memes.example.de) gesetzt sein.');
  process.exit(1);
}
const oidc = OIDC_ENABLED
  ? createOidcClient({
      issuer: OIDC_ISSUER,
      clientId: OIDC_CLIENT_ID,
      clientSecret: process.env.OIDC_CLIENT_SECRET || '',
      redirectUri: `${APP_URL}/auth/callback`,
      scope: process.env.OIDC_SCOPE || 'openid profile email',
    })
  : null;
const OIDC_PENDING_S = 10 * 60;

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
// OIDC sessions are short: re-login is a single SSO redirect, and users removed in the
// identity provider lose access soon.
const OIDC_SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 120;
const MAX_COMMENT_LENGTH = 500;
const MAX_COMMENTS = 200; // pro Meme, damit memes.json nicht unbegrenzt wächst
const MAX_PARALLEL_UPLOADS = 4;
const MAX_PARALLEL_TRANSCODES = 2; // ffmpeg is CPU-heavy
const MAX_VOTES = 5000; // per meme, keeps memes.json bounded

const EXT_TO_MIME = { ...Object.fromEntries(Object.entries(TYPES).map(([mime, t]) => [t.ext, mime])), '.mp4': 'video/mp4' };
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const FLOW_ASSET_MIME = { ...STATIC_MIME, '.woff2': 'font/woff2', '.woff': 'font/woff' };
// Flow (React Aria) sets inline style attributes and ships its own fonts
const FLOW_CSP = "default-src 'none'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const PUBLIC_WITHOUT_LOGIN = new Set([
  '/style.css', '/login.js', '/pwa.js', '/sw.js', '/offline.html', '/manifest.webmanifest',
  '/icon.svg', '/icon-180.png', '/icon-192.png', '/icon-512.png',
]);

// ---------- Datenhaltung ----------

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
// Leftovers from an interrupted transcode
fs.rmSync(TMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
try {
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch {
  console.error(`FEHLER: ${DATA_DIR} ist nicht beschreibbar. Volume-Berechtigungen prüfen.`);
  process.exit(1);
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let memes = readJson(DB_FILE, []);
const saveDb = () => writeJson(DB_FILE, memes);

function cleanName(value, maxLength = MAX_NAME_LENGTH) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '') // Steuer- und Bidi-Zeichen
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

// ---------- Login / Session ----------

// Sessions liegen serverseitig: Logout macht sie sofort ungültig, und eine Änderung
// von Benutzername/Passwort meldet automatisch alle Geräte ab.
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const sessionStore = readJson(SESSION_FILE, {});
const credentialSalt = sessionStore.salt || crypto.randomBytes(16).toString('hex');
// Switching login mode, issuer or client also logs out all devices
const credentialInput = `${USERNAME}\n${PASSWORD}` + (OIDC_ENABLED ? `\noidc\n${OIDC_ISSUER}\n${OIDC_CLIENT_ID}` : '');
const credentialHash = crypto.scryptSync(credentialInput, credentialSalt, 32).toString('hex');
let sessions = sessionStore.credentialHash === credentialHash ? sessionStore.sessions || {} : {};

// Sessions are stored as { expires, user }; older ones are a plain expiry timestamp
function sessionExpires(session) {
  return typeof session === 'number' ? session : session.expires;
}

function saveSessions() {
  const now = Date.now();
  for (const [id, session] of Object.entries(sessions)) if (sessionExpires(session) < now) delete sessions[id];
  writeJson(SESSION_FILE, { salt: credentialSalt, credentialHash, sessions });
}
saveSessions();
setInterval(saveSessions, 60 * 60 * 1000).unref();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // ungültiges Cookie ignorieren
      }
    }
  }
  return out;
}

function sessionId(req) {
  const token = parseCookies(req).session;
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? sha256(token) : null;
}

// The user shown as uploader/comment author. With password login everybody shares one account.
const PASSWORD_USER = { id: 'local', name: USERNAME };


function currentUser(req) {
  const id = sessionId(req);
  const session = id && sessions[id];
  if (!session || sessionExpires(session) <= Date.now()) return null;
  return typeof session === 'number' ? PASSWORD_USER : session.user;
}

function isHttps(req) {
  return TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https';
}

function sessionCookie(req, value, maxAgeSeconds) {
  const secure = isHttps(req) ? '; Secure' : '';
  return `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function oidcPendingCookie(req, value, maxAgeSeconds) {
  const secure = isHttps(req) ? '; Secure' : '';
  return `oidc_pending=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function createSession(req, res, user, lifetimeMs, extraCookies = []) {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions[sha256(token)] = { expires: Date.now() + lifetimeMs, user };
  saveSessions();
  return redirect(req, res, '/', { 'Set-Cookie': [sessionCookie(req, token, lifetimeMs / 1000), ...extraCookies] });
}

function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) {
    // Letzter Eintrag = vom Reverse-Proxy gesetzt, nicht vom Client fälschbar
    return String(req.headers['x-forwarded-for']).split(',').pop().trim();
  }
  return req.socket.remoteAddress || '';
}

// Schutz gegen Passwort-Raten: 10 Fehlversuche pro IP -> 15 Minuten Sperre.
const LOCK_MS = 15 * 60 * 1000;
const failedLogins = new Map();
function isBlocked(ip) {
  const entry = failedLogins.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > LOCK_MS) {
    failedLogins.delete(ip);
    return false;
  }
  return entry.count >= 10;
}
function recordFailure(ip) {
  if (failedLogins.size > 10000) failedLogins.clear(); // Speicher begrenzen
  const entry = failedLogins.get(ip) || { count: 0, first: Date.now() };
  entry.count++;
  failedLogins.set(ip, entry);
}
setInterval(() => {
  for (const [ip, entry] of failedLogins) if (Date.now() - entry.first > LOCK_MS) failedLogins.delete(ip);
}, LOCK_MS).unref();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP-Helfer ----------

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Content-Security-Policy': "default-src 'none'; img-src 'self' blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function headersFor(req, extra) {
  const h = { ...BASE_HEADERS, ...extra };
  if (isHttps(req)) h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}

function send(req, res, status, body, headers = {}) {
  res.writeHead(status, headersFor(req, headers));
  res.end(body);
}

function sendJson(req, res, status, data) {
  send(req, res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}

function redirect(req, res, location, headers = {}) {
  send(req, res, 303, '', { Location: location, 'Cache-Control': 'no-store', ...headers });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) {
      reject(Object.assign(new Error('too large'), { status: 413, limit }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('too large'), { status: 413, limit }));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Streams the request body into a file (videos are too big to buffer)
function writeBodyToFile(req, file, limit) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => Object.assign(new Error('too large'), { status: 413, limit });
    if (Number(req.headers['content-length']) > limit) return reject(tooLarge());
    const out = fs.createWriteStream(file, { mode: 0o600 });
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      req.pause();
      out.destroy();
      reject(err);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) fail(tooLarge());
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (!failed) resolve(size);
    });
    req.pipe(out);
  });
}

// `range: true` answers Range requests with 206, which Safari needs to play videos
function serveFile(req, res, filePath, headers, { range = false } = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return send(req, res, 404, 'Nicht gefunden');
    const match = range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) headers = { ...headers, 'Accept-Ranges': 'bytes' };
    if (match && (match[1] || match[2])) {
      let start;
      let end;
      if (match[1]) {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      } else {
        // Suffix range: the last n bytes
        start = Math.max(stat.size - Number(match[2]), 0);
        end = stat.size - 1;
      }
      if (start > end || start >= stat.size) {
        return send(req, res, 416, '', { ...headers, 'Content-Range': `bytes */${stat.size}` });
      }
      res.writeHead(206, headersFor(req, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${stat.size}` }));
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
    res.writeHead(200, headersFor(req, { ...headers, 'Content-Length': stat.size }));
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveStatic(req, res, name) {
  const type = STATIC_MIME[path.extname(name)];
  if (!type) return send(req, res, 404, 'Nicht gefunden');
  serveFile(req, res, path.join(PUBLIC_DIR, path.basename(name)), { 'Content-Type': type, 'Cache-Control': 'no-cache' });
}

function wantsFlow(req) {
  return parseCookies(req).ui === 'flow' && fs.existsSync(FLOW_INDEX);
}

function serveFlowIndex(req, res) {
  serveFile(req, res, FLOW_INDEX, { 'Content-Type': STATIC_MIME['.html'], 'Cache-Control': 'no-cache', 'Content-Security-Policy': FLOW_CSP });
}

// Gegen CSRF: schreibende Anfragen müssen von der eigenen Seite kommen.
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || (TRUST_PROXY && host === req.headers['x-forwarded-host']);
  } catch {
    return false;
  }
}

// ---------- Routen ----------

let activeUploads = 0;

// Everybody shares the password login user, so votes are keyed per browser: the client sends a
// random voter id (kept in localStorage) in X-Voter-Id. OIDC users vote with their account.
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function voterKey(req, user) {
  if (user.id !== PASSWORD_USER.id) return `u:${user.id}`;
  const id = String(req.headers['x-voter-id'] || '').toLowerCase();
  return UUID_RE.test(id) ? `b:${id}` : null;
}

// API view of a meme: vote totals and the caller's own vote instead of the raw voter map
function publicMeme(meme, key) {
  // `awards` is left over from a removed feature in older memes.json files
  const { votes = {}, awards: _removed, ...rest } = meme;
  let up = 0;
  let down = 0;
  for (const v of Object.values(votes)) {
    if (v > 0) up++;
    else down++;
  }
  return { ...rest, up, down, score: up - down, myVote: (key && votes[key]) || 0 };
}

// Liest ein Bild aus dem Request-Body, bereinigt und speichert es.
// Ergebnis: { id, file } oder { status, error }.
async function storeUpload(req) {
  if (activeUploads >= MAX_PARALLEL_UPLOADS) return { status: 503, error: 'Gerade viel los – bitte gleich nochmal versuchen' };
  activeUploads++;
  let body;
  try {
    body = await readBody(req, MAX_UPLOAD_BYTES);
  } finally {
    activeUploads--;
  }
  const image = processImage(body);
  if (!image) return { status: 415, error: 'Nur gültige JPG-, PNG-, GIF- oder WebP-Bilder erlaubt' };
  const id = crypto.randomUUID();
  const file = id + image.ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), image.data, { mode: 0o600 });
  return { id, file };
}

// Reads a video from the request body and lets ffmpeg shrink it.
// Result: { id, file, poster } or { status, error }.
let activeTranscodes = 0;
async function storeVideo(req) {
  if (!video.available) return { status: 501, error: 'Videos gehen auf diesem Server nicht (ffmpeg fehlt)' };
  if (activeTranscodes >= MAX_PARALLEL_TRANSCODES) return { status: 503, error: 'Gerade werden schon Videos verarbeitet – bitte gleich nochmal versuchen' };
  activeTranscodes++;
  const id = crypto.randomUUID();
  const raw = path.join(TMP_DIR, id);
  const file = id + '.mp4';
  const poster = crypto.randomUUID() + '.jpg';
  const out = path.join(UPLOAD_DIR, file);
  const posterOut = path.join(UPLOAD_DIR, poster);
  try {
    await writeBodyToFile(req, raw, MAX_VIDEO_BYTES);
    if (!(await video.processVideo(raw, out, posterOut))) {
      return { status: 415, error: 'Nur MP4-, MOV- oder WebM-Videos erlaubt' };
    }
    return { id, file, poster };
  } catch (err) {
    fs.rmSync(out, { force: true });
    fs.rmSync(posterOut, { force: true });
    if (err.status) throw err;
    console.error(`Video-Verarbeitung fehlgeschlagen: ${err.message}`);
    return { status: 422, error: 'Das Video konnte nicht verarbeitet werden' };
  } finally {
    activeTranscodes--;
    fs.rm(raw, { force: true }, () => {});
  }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/healthz') return send(req, res, 200, 'ok', { 'Content-Type': 'text/plain' });

  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) {
    return sendJson(req, res, 403, { error: 'Ungültige Herkunft' });
  }

  if (pathname === '/login' && method === 'GET') {
    if (currentUser(req)) return redirect(req, res, '/');
    if (wantsFlow(req)) return serveFlowIndex(req, res);
    // With OIDC the page additionally offers the button for the identity provider
    return serveStatic(req, res, OIDC_ENABLED ? 'login-oidc.html' : 'login.html');
  }

  if (OIDC_ENABLED && pathname === '/auth/login' && method === 'GET') {
    let start;
    try {
      start = await oidc.startLogin();
    } catch (err) {
      console.error(err.message);
      return redirect(req, res, '/login?error=oidc');
    }
    const value = Buffer.from(JSON.stringify(start.pending)).toString('base64url');
    return redirect(req, res, start.url, { 'Set-Cookie': oidcPendingCookie(req, value, OIDC_PENDING_S) });
  }

  if (OIDC_ENABLED && pathname === '/auth/callback' && method === 'GET') {
    const clear = { 'Set-Cookie': oidcPendingCookie(req, '', 0) };
    let pending;
    try {
      pending = JSON.parse(Buffer.from(parseCookies(req).oidc_pending || '', 'base64url').toString());
    } catch {
      pending = null;
    }
    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    if (url.searchParams.get('error')) {
      console.warn(`OIDC-Login abgebrochen: ${cleanName(url.searchParams.get('error'), 100)}`);
      return redirect(req, res, '/login?error=oidc', clear);
    }
    if (!pending || typeof pending.state !== 'string' || !state || !safeEqual(state, pending.state) || !code) {
      console.warn(`OIDC-Callback mit ungültigem state von ${clientIp(req)}`);
      return redirect(req, res, '/login?error=oidc', clear);
    }
    let claims;
    try {
      claims = await oidc.finishLogin(code, pending);
    } catch (err) {
      console.error(err.message);
      return redirect(req, res, '/login?error=oidc', clear);
    }
    const user = {
      id: String(claims.sub),
      name: cleanName(claims.name || claims.preferred_username || claims.email || claims.sub, 100),
    };
    console.log(`OIDC-Login: ${user.name} (${user.id})`);
    return createSession(req, res, user, OIDC_SESSION_MS, [clear['Set-Cookie']]);
  }

  if (pathname === '/login' && method === 'POST') {
    const ip = clientIp(req);
    if (isBlocked(ip)) return redirect(req, res, '/login?error=blocked');
    const params = new URLSearchParams((await readBody(req, 4 * 1024)).toString());
    const userOk = safeEqual(params.get('username') || '', USERNAME);
    const passOk = safeEqual(params.get('password') || '', PASSWORD);
    if (!(userOk && passOk)) {
      recordFailure(ip);
      console.warn(`Fehlgeschlagener Login von ${ip}`);
      await sleep(1000);
      return redirect(req, res, '/login?error=1');
    }
    failedLogins.delete(ip);
    return createSession(req, res, PASSWORD_USER, SESSION_MS);
  }

  if (pathname === '/logout' && method === 'POST') {
    const id = sessionId(req);
    if (id && sessions[id]) {
      delete sessions[id];
      saveSessions();
    }
    return redirect(req, res, '/login', { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  // Login-Seite braucht CSS und JS ohne Anmeldung, ebenso alles für die installierbare App (PWA):
  // Browser laden das Manifest ohne Cookies, der Service Worker zeigt offline eine eigene Seite
  if (PUBLIC_WITHOUT_LOGIN.has(pathname) && (method === 'GET' || method === 'HEAD')) return serveStatic(req, res, pathname.slice(1));

  // Flow UI bundle (also needed by its login page); hashed file names, so cache forever
  if (pathname.startsWith('/flow/assets/') && method === 'GET') {
    const file = pathname.slice('/flow/assets/'.length);
    const type = FLOW_ASSET_MIME[path.extname(file)];
    if (!type || !/^[A-Za-z0-9_.-]+$/.test(file)) return send(req, res, 404, 'Nicht gefunden');
    const headers = { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', Vary: 'Accept-Encoding' };
    // Pre-compressed by the build (web/compress.mjs): the main bundle shrinks from ~1.7 MB to ~0.4 MB
    const accepted = String(req.headers['accept-encoding'] || '');
    for (const [encoding, ext] of [['br', '.br'], ['gzip', '.gz']]) {
      const compressed = path.join(FLOW_DIR, 'assets', file + ext);
      if (accepted.includes(encoding) && fs.existsSync(compressed)) {
        return serveFile(req, res, compressed, { ...headers, 'Content-Encoding': encoding });
      }
    }
    return serveFile(req, res, path.join(FLOW_DIR, 'assets', file), headers);
  }
  if (pathname === '/api/login-config' && method === 'GET') return sendJson(req, res, 200, { oidc: OIDC_ENABLED });

  // Ab hier nur mit Login
  const user = currentUser(req);
  if (!user) {
    if (pathname.startsWith('/api/')) return sendJson(req, res, 401, { error: 'Nicht angemeldet' });
    return redirect(req, res, '/login');
  }

  if (pathname === '/' && method === 'GET') return wantsFlow(req) ? serveFlowIndex(req, res) : serveStatic(req, res, 'index.html');
  if (pathname === '/app.js' && method === 'GET') return serveStatic(req, res, 'app.js');

  if (pathname.startsWith('/uploads/') && method === 'GET') {
    const file = pathname.slice('/uploads/'.length);
    const mime = EXT_TO_MIME[path.extname(file)];
    if (!mime || !/^[a-f0-9-]{36}\.[a-z0-9]+$/.test(file)) return send(req, res, 404, 'Nicht gefunden');
    return serveFile(req, res, path.join(UPLOAD_DIR, file), {
      'Content-Type': mime,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    }, { range: true });
  }

  if (pathname === '/api/me' && method === 'GET') return sendJson(req, res, 200, user);

  if (pathname === '/api/changelog' && method === 'GET') {
    return serveFile(req, res, CHANGELOG_FILE, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  }

  if (pathname === '/api/memes' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    const list = q ? memes.filter((m) => m.name.toLowerCase().includes(q)) : memes;
    const key = voterKey(req, user);
    const sorted = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return sendJson(req, res, 200, sorted.map((m) => publicMeme(m, key)));
  }

  // Upload: Bild oder Video als roher Request-Body, Name als Query-Parameter.
  // Videos (Content-Type video/*) werden mit ffmpeg verkleinert und bekommen ein Vorschaubild.
  if (pathname === '/api/memes' && method === 'POST') {
    const name = cleanName(url.searchParams.get('name'));
    if (!name) return sendJson(req, res, 400, { error: 'Bitte einen Namen angeben' });
    const isVideo = String(req.headers['content-type'] || '').startsWith('video/');
    const up = isVideo ? await storeVideo(req) : await storeUpload(req);
    if (up.error) return sendJson(req, res, up.status, { error: up.error });
    const meme = { id: up.id, name, file: up.file, createdAt: new Date().toISOString(), uploadedBy: user };
    if (up.poster) meme.poster = up.poster;
    memes.push(meme);
    saveDb();
    return sendJson(req, res, 201, publicMeme(meme, null));
  }

  const voteMatch = pathname.match(/^\/api\/memes\/([a-f0-9-]{36})\/vote$/);
  if (voteMatch && method === 'POST') {
    const meme = memes.find((m) => m.id === voteMatch[1]);
    if (!meme) return sendJson(req, res, 404, { error: 'Meme nicht gefunden' });
    const key = voterKey(req, user);
    if (!key) return sendJson(req, res, 400, { error: 'Ungültige Voter-ID' });
    let body;
    try {
      body = JSON.parse((await readBody(req, 1024)).toString() || '{}') || {};
    } catch {
      return sendJson(req, res, 400, { error: 'Ungültige Anfrage' });
    }
    if (!memes.includes(meme)) return sendJson(req, res, 404, { error: 'Meme nicht gefunden' });

    const vote = body.vote;
    if (vote !== 1 && vote !== -1 && vote !== 0) return sendJson(req, res, 400, { error: 'Ungültige Stimme' });
    meme.votes = meme.votes || {}; // older memes have no field yet
    if (vote === 0) delete meme.votes[key];
    else if (key in meme.votes || Object.keys(meme.votes).length < MAX_VOTES) meme.votes[key] = vote;
    else return sendJson(req, res, 400, { error: 'Zu viele Stimmen an diesem Meme' });
    if (!Object.keys(meme.votes).length) delete meme.votes;
    saveDb();
    return sendJson(req, res, 200, publicMeme(meme, key));
  }

  const match = pathname.match(/^\/api\/memes\/([a-f0-9-]{36})(\/comments(?:\/([a-f0-9-]{36}))?)?$/);
  if (match) {
    const meme = memes.find((m) => m.id === match[1]);
    if (!meme) return sendJson(req, res, 404, { error: 'Meme nicht gefunden' });
    const isComment = Boolean(match[2]);
    const commentId = match[3];

    // Only the author may delete a comment (with password login everybody shares one user)
    if (commentId && method === 'DELETE') {
      const comment = (meme.comments || []).find((c) => c.id === commentId);
      if (!comment) return sendJson(req, res, 404, { error: 'Kommentar nicht gefunden' });
      if (!comment.author || comment.author.id !== user.id) {
        return sendJson(req, res, 403, { error: 'Nur eigene Kommentare können gelöscht werden' });
      }
      meme.comments = meme.comments.filter((c) => c !== comment);
      saveDb();
      if (comment.file) fs.rm(path.join(UPLOAD_DIR, comment.file), { force: true }, () => {});
      return sendJson(req, res, 200, publicMeme(meme, voterKey(req, user)));
    }
    if (commentId) return send(req, res, 404, 'Nicht gefunden');

    // Kommentar: Text URL-kodiert im Header (landet so nicht in Proxy-Logs),
    // optional ein Bild als roher Request-Body (wie beim Upload)
    if (isComment && method === 'POST') {
      let text;
      try {
        text = cleanName(decodeURIComponent(req.headers['x-comment-text'] || ''), MAX_COMMENT_LENGTH);
      } catch {
        return sendJson(req, res, 400, { error: 'Ungültige Anfrage' });
      }
      // Reine Text-Kommentare belegen keinen Upload-Platz
      const hasBody = Number(req.headers['content-length']) > 0 || 'transfer-encoding' in req.headers;
      const up = hasBody ? await storeUpload(req) : {};
      if (up.error) return sendJson(req, res, up.status, { error: up.error });
      // Erst nach dem Upload prüfen: währenddessen kann das Meme gelöscht oder voll geworden sein
      const gone = !memes.includes(meme);
      if (gone || (meme.comments || []).length >= MAX_COMMENTS) {
        if (up.file) fs.rm(path.join(UPLOAD_DIR, up.file), { force: true }, () => {});
        return gone
          ? sendJson(req, res, 404, { error: 'Meme nicht gefunden' })
          : sendJson(req, res, 400, { error: 'Zu viele Kommentare an diesem Meme' });
      }
      if (!text && !up.file) return sendJson(req, res, 400, { error: 'Bitte einen Kommentar eingeben oder ein Bild anhängen' });
      const comment = { id: crypto.randomUUID(), text, createdAt: new Date().toISOString(), author: user };
      if (up.file) comment.file = up.file;
      meme.comments = meme.comments || []; // ältere Memes haben noch kein Feld
      meme.comments.push(comment);
      saveDb();
      return sendJson(req, res, 201, publicMeme(meme, voterKey(req, user)));
    }

    if (method === 'PATCH' && !isComment) {
      let body;
      try {
        body = JSON.parse((await readBody(req, 4 * 1024)).toString() || '{}');
      } catch {
        return sendJson(req, res, 400, { error: 'Ungültige Anfrage' });
      }
      const name = cleanName(body && body.name);
      if (!name) return sendJson(req, res, 400, { error: 'Bitte einen Namen angeben' });
      meme.name = name;
      saveDb();
      return sendJson(req, res, 200, publicMeme(meme, voterKey(req, user)));
    }

    if (method === 'DELETE' && !isComment) {
      memes = memes.filter((m) => m.id !== meme.id);
      saveDb();
      const files = [meme.file, meme.poster, ...(meme.comments || []).map((c) => c.file)].filter(Boolean);
      for (const file of files) fs.rm(path.join(UPLOAD_DIR, file), { force: true }, () => {});
      return send(req, res, 204, '');
    }
  }

  return send(req, res, 404, 'Nicht gefunden');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) return res.destroy();
    if (err.status === 413) {
      // Antwort senden, dann Verbindung schließen statt den Rest der Datei anzunehmen
      res.setHeader('Connection', 'close');
      res.on('finish', () => req.destroy());
      return sendJson(req, res, 413, { error: `Datei zu groß (max. ${Math.round((err.limit || MAX_UPLOAD_BYTES) / 1024 / 1024)} MB)` });
    }
    console.error(err);
    sendJson(req, res, 500, { error: 'Interner Fehler' });
  });
});

// Langsame oder hängende Verbindungen nicht ewig offen halten
server.headersTimeout = 20 * 1000;
server.requestTimeout = 10 * 60 * 1000; // großzügig für Video-Uploads über langsame Leitungen
server.keepAliveTimeout = 5 * 1000;

server.listen(PORT, () => {
  console.log(`Meme-Galerie läuft auf Port ${PORT}, Daten in ${DATA_DIR}`);
  if (!video.available) console.warn('WARNUNG: ffmpeg mit libx264/aac nicht gefunden, Video-Uploads sind abgeschaltet.');
  if (OIDC_ENABLED) console.log(`Login zusätzlich per OIDC über ${OIDC_ISSUER}, Redirect-URI ${APP_URL}/auth/callback`);
  if (PASSWORD === 'hosting' || PASSWORD.length < 12) {
    console.warn('WARNUNG: Schwaches Passwort. Für den Betrieb APP_PASSWORD auf ein langes, zufälliges Passwort setzen.');
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
