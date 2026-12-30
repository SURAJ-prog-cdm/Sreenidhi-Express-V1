// server/index.js — hardened TransitPulse API (Express 5). Replaces the previous file.
try { process.loadEnvFile?.(); } catch {}
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, DB_FILE_PATH, EXCEL_FILE_PATH, generateExcelFileFromDb, getExcelSummary, appendSheetRow, maskPhoneNumber, getAllStudents, createSqliteBackup } from './excelStorage.js';
import { createExtras } from './dbExtras.js';
import {
  isTursoConfigured,
  getTursoSyncStatus,
  uploadSqliteSnapshotToTurso,
  scheduleTursoSnapshotUpload,
  flushTursoSnapshotNow,
} from './tursoSnapshot.js';
import { sendTelegramAlert } from './telegramNotifier.js';
import { getRouteStops, ROUTE_TOPOLOGY, resolveStopForStudent } from './routeTopology.js';
import * as webpushModule from 'web-push';
import {
  IS_PROD, signToken, verifyToken, requireAuth, requireRole, setAccessTokenValidator, hashPassword, verifyPassword, verifyDummy, rateLimit,
  buildCorsOptions, escapeHtml, normalizeRoute, haversineKm, gateToken, verifyGateToken, GATE_STEP_SECONDS,
  validateEvent, utcStamp, HttpError, CSP_HEADER,
} from './security.js';

const wp = webpushModule.default || webpushModule;
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:transport@sreenidhi.edu.in';
const CARTO_API_KEY = (process.env.CARTO_API_KEY || '').trim();

let vapidConfigured = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    wp.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    vapidConfigured = true;
  } catch (err) {
    console.warn('[WebPush] Failed to configure VAPID:', err.message);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, '../dist');
const PORT = Number(process.env.PORT) || 3001;

const extras = createExtras(db);
const migrateResult = extras.migrate();
if (migrateResult?.openRegPurged) {
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 1000);
}

async function sendWebPush({ roll, routeId, userType, title, body, url = '/' } = {}) {
  if (!vapidConfigured) return;
  try {
    const subs = extras.listPushSubscriptions({ roll, routeId, userType });
    if (!subs || subs.length === 0) return;

    const payload = JSON.stringify({
      title: title || 'Sreenidhi Express',
      body: body || '',
      url: url || '/',
    });

    await Promise.allSettled(
      subs.map(async (sub) => {
        const pushSubscription = {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        };
        try {
          await wp.sendNotification(pushSubscription, payload);
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            extras.deletePushSubscription(sub.endpoint);
          }
        }
      })
    );
  } catch (err) {
    console.warn('[WebPush] Error dispatching push:', err.message);
  }
}

setAccessTokenValidator((user) => {
  if (user.role === 'ADMIN' && user.adminSource === 'DATABASE') {
    const adminRow = extras.getAdminUser(user.sub);
    if (!adminRow || !adminRow.active) return false;
    if (adminRow.session_version !== Number(user.sessionVersion || 0)) return false;
    return true;
  }
  if (user.role === 'DRIVER') {
    const drvVer = extras.getDriverSessionVersion(user.routeId || 'route-51');
    if (drvVer !== Number(user.sessionVersion || 0)) return false;
    return true;
  }
  if (user.role === 'PARENT') {
    const wardRoll = typeof user.wardRoll === 'string' ? user.wardRoll.trim().toUpperCase() : '';
    if (!wardRoll) return false;
    const row = extras.getStudentRow(wardRoll);
    if (!row) return false;
    if (row.verification_status && row.verification_status !== 'VERIFIED') return false;
    if (row.session_version !== Number(user.sessionVersion || 0)) return false;
    if (Number(row.parent_session_version || 0) !== Number(user.parentSessionVersion || 0)) return false;
    return true;
  }
  if (user.role !== 'STUDENT') return true;
  const row = extras.getStudentRow(user.sub);
  if (!row) return false;
  if (row.verification_status && row.verification_status !== 'VERIFIED') return false;
  if (row.session_version !== Number(user.sessionVersion || 0)) return false;
  if (row.must_change_password && !user.mustChangePassword) return false;
  return true;
});

const app = express();
const trustProxyRaw = String(process.env.TRUST_PROXY ?? (process.env.RENDER === 'true' ? '1' : '')).trim().toLowerCase();
if (trustProxyRaw && trustProxyRaw !== '0' && trustProxyRaw !== 'false') {
  app.set('trust proxy', Number(trustProxyRaw) || 1);
}
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': CSP_HEADER,
  });
  if (IS_PROD) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.use(cors(buildCorsOptions()));
app.use((req, res, next) => {
  if (req.path === '/api/admin/students/bulk-import') {
    return next();
  }
  express.json({ limit: '32kb' })(req, res, next);
});

// Request logging for API visibility and debugging
app.use((req, res, next) => {
  const t0 = Date.now();
  const url = req.originalUrl || req.url;
  res.on('finish', () => {
    if (!url.startsWith('/assets/')) {
      console.log(`[HTTP] ${req.method} ${url} -> ${res.statusCode} (${Date.now() - t0}ms) from ${req.ip}`);
    }
  });
  next();
});

// Schedule debounced Turso snapshot upload after successful mutating API calls
const TURSO_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TURSO_HIGH_FREQ_PATHS = new Set([
  '/api/bus/telemetry',
  '/api/bus/crowd-telemetry',
  '/api/bus/stream-ticket',
  '/api/auth/refresh',
]);
app.use((req, res, next) => {
  if (TURSO_MUTATING_METHODS.has(req.method) && !TURSO_HIGH_FREQ_PATHS.has(req.path)) {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        scheduleTursoSnapshotUpload(db, DB_FILE_PATH);
      }
    });
  }
  next();
});

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
let lastExport = 0;
const invalidateExcelExportCache = () => {
  lastExport = 0;
};
const str = (v, max, name) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new HttpError(400, `${name} is required (max ${max} chars)`);
  return v.trim();
};
const sameStopName = (a, b) =>
  String(a || '').trim().toLowerCase().replace(/\s+/g, ' ') ===
  String(b || '').trim().toLowerCase().replace(/\s+/g, ' ');
const sameStopForRoute = (routeId, a, b, { allowCampus = false } = {}) => {
  const normRoute = normalizeRoute(routeId);
  const ra = resolveStopForStudent(normRoute, a, { allowSubstring: false });
  const rb = resolveStopForStudent(normRoute, b, { allowSubstring: false });
  if (allowCampus && rb?.areaClusterId === 'cluster-campus') return true;
  if (ra && rb) return ra.stopId === rb.stopId;
  return sameStopName(a, b);
};
const resolveStudentRoll = (user) => {
  if (!user) throw new HttpError(401, 'Unauthorized');
  if (user.role === 'PARENT') {
    if (!user.wardRoll || typeof user.wardRoll !== 'string' || !user.wardRoll.trim()) {
      throw new HttpError(403, 'Parent token missing wardRoll');
    }
    return user.wardRoll.trim().toUpperCase();
  }
  return user.sub;
};
const rowToStudent = (s, { maskPhone = true } = {}) => ({
  'Roll Number': s.roll_number,
  'Student Name': s.name,
  'Department / Program': s.program,
  'Assigned Route': s.route_id,
  'Pickup Stop': s.pickup_stop,
  'Parent Name': s.parent_name,
  'Parent Phone': maskPhone ? maskPhoneNumber(s.parent_phone) : s.parent_phone,
  'Registered At': s.registered_at,
  'Last Active': s.last_active,
  email: s.email || '',
  mustChangePassword: Boolean(s.must_change_password),
  studentPhone: s.student_phone || '',
  studentPhoneVerified: Boolean(s.student_phone_verified),
  parentPhoneVerified: Boolean(s.parent_phone_verified),
  riderType: (s.rider_type || 'STUDENT').toUpperCase(),
  gender: s.gender || 'M',
  verificationStatus: s.verification_status || 'VERIFIED',
  boardedToday: extras.isBoardedToday(s.roll_number, s.route_id),
});

/* ---------------- limiters ---------------- */
const loginKey = (req) => {
  if (req.path === '/api/parents/login') return `${req.ip}|PARENT_CODE`;
  const rawRoute = req.body?.routeId ? normalizeRoute(req.body.routeId) : '';
  return `${req.ip}|${String(req.body?.rollNumber ?? req.body?.adminId ?? (rawRoute || '')).trim().toUpperCase()}`;
};
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, max: IS_PROD ? 8 : 100, key: loginKey, message: 'Too many attempts. Try again in 15 minutes.' });
const ipLoginLimiter = rateLimit({ windowMs: 15 * 60_000, max: IS_PROD ? 300 : 500 }); // blunt IP-wide cap against credential stuffing (300 in prod for campus Wi-Fi & CGNAT)
const registerLimiter = rateLimit({ windowMs: 15 * 60_000, max: IS_PROD ? 50 : 100, message: 'Too many registration attempts. Please try again in 15 minutes.' });
const driverBroadcastLimiter = rateLimit({ windowMs: 60_000, max: IS_PROD ? 12 : 100, key: (r) => r.user?.sub ?? r.ip, message: 'Too many broadcast updates. Wait a moment before sending another.' });
const apiLimiter = rateLimit({ windowMs: 60_000, max: 240, key: (r) => r.user?.sub ?? r.ip });
const telemetryLimiter = rateLimit({ windowMs: 60_000, max: 120, key: (r) => r.user?.sub ?? r.ip });
const alertLimiter = rateLimit({ windowMs: 60_000, max: 10, key: (r) => r.user?.sub ?? r.ip, message: 'Alert rate limit reached' });
const otpRequestLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: 3,
  key: (r) => `${r.ip}|${r.user?.sub || 'anonymous'}|${String(r.body?.userType || (r.user?.role === 'PARENT' ? 'PARENT' : 'STUDENT')).trim().toUpperCase()}`,
  message: 'Too many OTP requests. Please wait 10 minutes.',
});
const authLimiter = rateLimit({ windowMs: 15 * 60_000, max: IS_PROD ? 10 : 120, key: loginKey, message: 'Too many password reset requests. Please try again later.' });
const dispatchLimiter = rateLimit({ windowMs: 60_000, max: 5, key: (r) => r.user?.sub ?? r.ip, message: 'Too many notification dispatches' });
const tileLimiter = rateLimit({ windowMs: 60_000, max: 600, key: (r) => r.ip });

/* ---------------- Server-Side CARTO Tile Proxy & LRU Cache ---------------- */
const TILE_CACHE_MAX = 1500;
const TILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const tileCache = new Map();
let warnedNoCartoKey = false;

app.get('/api/tiles/:theme/:z/:x/:y', tileLimiter, async (req, res) => {
  const { theme, z: rawZ, x: rawX, y: rawY } = req.params;
  if (theme !== 'voyager' && theme !== 'dark_all') {
    return res.status(400).json({ error: 'Invalid tile theme' });
  }

  const cleanY = String(rawY || '').replace(/\.png$/i, '');
  if (!/^\d+$/.test(String(rawZ)) || !/^\d+$/.test(String(rawX)) || !/^\d+$/.test(cleanY)) {
    return res.status(400).json({ error: 'Invalid tile coordinates' });
  }

  const z = Number.parseInt(rawZ, 10);
  const x = Number.parseInt(rawX, 10);
  const y = Number.parseInt(cleanY, 10);

  if (!Number.isInteger(z) || z < 0 || z > 19) {
    return res.status(400).json({ error: 'Invalid tile coordinates' });
  }

  const maxCoord = 1 << z;
  if (!Number.isInteger(x) || x < 0 || x >= maxCoord || !Number.isInteger(y) || y < 0 || y >= maxCoord) {
    return res.status(400).json({ error: 'Invalid tile coordinates' });
  }

  const cacheKey = `${theme}/${z}/${x}/${y}`;
  const cached = tileCache.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.timestamp < TILE_CACHE_TTL_MS) {
      tileCache.delete(cacheKey);
      tileCache.set(cacheKey, cached);
      res.set({
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400',
      });
      return res.send(cached.buffer);
    }
    tileCache.delete(cacheKey);
  }

  if (!CARTO_API_KEY && !warnedNoCartoKey) {
    warnedNoCartoKey = true;
    console.warn('[tiles] CARTO_API_KEY not set — CARTO will watermark tiles');
  }

  const baseUrl = theme === 'dark_all'
    ? `https://a.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}.png`
    : `https://a.basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
  const upstreamUrl = CARTO_API_KEY ? `${baseUrl}?key=${encodeURIComponent(CARTO_API_KEY)}` : baseUrl;

  try {
    const upstreamRes = await fetch(upstreamUrl, {
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'SreenidhiExpress/1.0',
      },
    });

    const ctype = upstreamRes.headers.get('content-type') || '';
    if (!upstreamRes.ok || !ctype.startsWith('image/')) {
      return res.status(502).json({ error: 'Tile upstream unavailable' });
    }

    const arrayBuffer = await upstreamRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (tileCache.size >= TILE_CACHE_MAX) {
      const oldestKey = tileCache.keys().next().value;
      if (oldestKey) tileCache.delete(oldestKey);
    }
    tileCache.set(cacheKey, { buffer, timestamp: Date.now() });

    res.set({
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
    });
    return res.send(buffer);
  } catch {
    return res.status(502).json({ error: 'Tile upstream unavailable' });
  }
});

/* ---------------- health (minimal, no internals) ---------------- */
app.get('/api/health', (req, res) => res.json({ status: 'ONLINE', tursoSync: getTursoSyncStatus() }));

/* ---------------- authentication ---------------- */
app.post('/api/students/register', ipLoginLimiter, registerLimiter, async (req, res) => {
  const rollNumber = str(req.body?.rollNumber, 20, 'rollNumber').trim().toUpperCase();
  if (!/^[0-9A-Z-]{4,20}$/.test(rollNumber)) {
    throw new HttpError(400, 'Please enter a valid Roll Number or Faculty ID (letters, numbers, hyphen).');
  }
  const name = str(req.body?.name, 80, 'name').trim();
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (rawEmail.length > 120 || (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail))) {
    throw new HttpError(400, 'Please enter a valid email address or leave blank');
  }
  const email = rawEmail;
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const studentPhone = String(req.body?.studentPhone || '').replace(/\D/g, '').slice(-10);
  const rawParentPhone = String(req.body?.parentPhone || '').replace(/\D/g, '');
  if (rawParentPhone && rawParentPhone.slice(-10).length !== 10) {
    throw new HttpError(400, 'Please enter a valid 10-digit parent / emergency mobile number or leave blank');
  }
  const parentPhone = rawParentPhone ? rawParentPhone.slice(-10) : '';
  const department = typeof req.body?.department === 'string' ? req.body.department.trim().slice(0, 60) : '';
  const pickupStop = str(req.body?.pickupStop, 80, 'pickupStop').trim();
  const routeId = req.body?.routeId ? normalizeRoute(str(req.body.routeId, 40, 'routeId')) : 'route-51';
  if (!ROUTE_TOPOLOGY[routeId]) throw new HttpError(400, 'Unknown bus route selected');
  const riderType = String(req.body?.riderType || '').trim().toUpperCase() === 'FACULTY' ? 'FACULTY' : 'STUDENT';

  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (studentPhone.length !== 10) throw new HttpError(400, 'Please enter a valid 10-digit mobile number');

  const existing = extras.getStudentRow(rollNumber);
  if (existing) {
    return res.status(409).json({
      success: false,
      error: 'This Roll / Faculty ID is already registered. Sign in or contact the Transport Office.',
    });
  }

  const passwordHash = await hashPassword(password);
  const created = extras.createPendingStudent({
    rollNumber,
    name,
    email,
    passwordHash,
    studentPhone,
    parentPhone,
    department,
    pickupStop,
    routeId,
    riderType,
  });
  invalidateExcelExportCache();
  if (!created) {
    return res.status(409).json({
      success: false,
      error: 'This Roll / Faculty ID is already registered.',
    });
  }

  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(),
    'Alert ID': `REG-${Date.now()}`,
    'Recipient Name': 'Transport Office',
    Category: 'REGISTRATION',
    Title: `New ${riderType === 'FACULTY' ? 'Faculty' : 'Student'} Signup`,
    Message: `${name} (${rollNumber}, ${routeId}) requested stop "${pickupStop}" — waiting for approval.`,
    'Delivery Status': 'PENDING',
  });

  void flushTursoSnapshotNow(db, DB_FILE_PATH);
  broadcast('REGISTRATION_CREATED', {
    rollNumber,
    name,
    routeId,
    pickupStop,
    riderType,
    studentPhone,
    email,
    timestamp: Date.now(),
  }, 'ADMIN');

  res.status(201).json({
    success: true,
    status: 'PENDING_VERIFICATION',
    rollNumber,
    message: 'Account created! A Transport Admin will approve your account before you can log in.',
  });
});

async function handleStudentLogin(req, res) {
  const roll = str(req.body?.rollNumber, 20, 'rollNumber').trim().toUpperCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const row = extras.getStudentRow(roll);
  const ok = row?.password_hash ? await verifyPassword(password, row.password_hash) : await verifyDummy(password);
  if (!ok) return res.status(401).json({ success: false, error: 'Invalid Roll / Faculty ID or password' }); // same message for both cases

  if (row.verification_status === 'PENDING_VERIFICATION') {
    return res.status(403).json({
      success: false,
      code: 'ACCOUNT_PENDING_VERIFICATION',
      error: 'Your account is waiting for Transport Admin approval. Please check back soon.',
    });
  }
  if (row.verification_status === 'REJECTED') {
    return res.status(403).json({
      success: false,
      code: 'ACCOUNT_REJECTED',
      error: 'Your registration was rejected. Contact the Transport Office.',
    });
  }

  loginLimiter.reset(loginKey(req));
  extras.touchLastActive(roll);
  appendSheetRow('Boarding_Attendance', {
    Timestamp: now(), 'Roll Number': roll, 'Student Name': row.name, 'Route ID': row.route_id, 'Stop Name': row.pickup_stop,
    'Event Type': 'STUDENT_PORTAL_LOGIN', 'Check-In Method': 'PASSWORD', Notes: 'Authenticated student session',
  });
  const token = signToken({
    sub: roll,
    name: row.name,
    role: 'STUDENT',
    routeId: row.route_id,
    mustChangePassword: Boolean(row.must_change_password),
    sessionVersion: extras.getSessionVersion(row.roll_number),
  });
  const studentData = rowToStudent(row);
  studentData.mustChangePassword = Boolean(row.must_change_password);
  res.json({ success: true, student: studentData, token });
}

app.post('/api/students/login', ipLoginLimiter, loginLimiter, handleStudentLogin);
app.post('/api/auth/login', ipLoginLimiter, loginLimiter, handleStudentLogin);

app.post('/api/students/me/email', requireRole('STUDENT'), (req, res) => {
  const roll = resolveStudentRoll(req.user);
  const row = extras.getStudentRow(roll);
  if (!row) return res.status(404).json({ error: 'Student not found' });
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (rawEmail.length > 120 || (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail))) {
    throw new HttpError(400, 'Please enter a valid email address or leave blank');
  }
  extras.updateStudentEmail(roll, rawEmail);
  res.json({ success: true, email: rawEmail });
});

app.get('/api/students/me', requireRole('STUDENT', 'PARENT'), (req, res) => {
  const roll = resolveStudentRoll(req.user);
  const row = extras.getStudentRow(roll);
  if (!row) return res.status(404).json({ error: 'Student not found' });
  const studentData = rowToStudent(row);
  studentData.mustChangePassword = Boolean(row.must_change_password);
  res.json({ success: true, student: studentData });
});

function getConfiguredEnvAdmins() {
  const admins = [];
  if (process.env.ADMIN_ID && process.env.ADMIN_PASSWORD_HASH) {
    admins.push({
      id: String(process.env.ADMIN_ID).trim(),
      name: process.env.ADMIN_NAME || 'Transport Incharge',
      passwordHash: process.env.ADMIN_PASSWORD_HASH,
      source: 'ENV',
    });
  }
  if (process.env.ADMIN_ACCOUNTS) {
    try {
      const parsed = JSON.parse(process.env.ADMIN_ACCOUNTS);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const eid = typeof entry?.id === 'string' ? entry.id.trim() : '';
          const ehash = typeof entry?.passwordHash === 'string' ? entry.passwordHash.trim() : '';
          if (eid && ehash && !admins.some((a) => a.id.toUpperCase() === eid.toUpperCase())) {
            admins.push({
              id: eid,
              name: typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : eid,
              passwordHash: ehash,
              source: 'ENV',
            });
          }
        }
      }
    } catch {
      console.warn('[admin] Ignoring malformed ADMIN_ACCOUNTS JSON');
    }
  }
  return admins;
}

app.post('/api/admin/login', ipLoginLimiter, loginLimiter, async (req, res) => {
  const envAdmins = getConfiguredEnvAdmins();
  if (envAdmins.length === 0 && !extras.hasAnyActiveAdmin()) {
    return res.status(503).json({ error: 'Admin login is not configured on this server' });
  }
  const id = str(req.body?.adminId, 80, 'adminId');
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const idUpperBuf = Buffer.from(id.toUpperCase());

  let candidate = null;
  for (const envAdmin of envAdmins) {
    const targetBuf = Buffer.from(envAdmin.id.toUpperCase());
    if (idUpperBuf.length === targetBuf.length && crypto.timingSafeEqual(idUpperBuf, targetBuf)) {
      candidate = envAdmin;
      break;
    }
  }

  if (!candidate) {
    const dbAdmin = extras.getAdminUser(id);
    if (dbAdmin && dbAdmin.active === 1) {
      candidate = {
        id: dbAdmin.admin_id,
        name: dbAdmin.name,
        passwordHash: dbAdmin.password_hash,
        source: 'DATABASE',
        sessionVersion: dbAdmin.session_version || 0,
      };
    }
  }

  // Always verify against a real or dummy scrypt hash so timing doesn't leak whether ID matched
  const pwOk = candidate ? await verifyPassword(password, candidate.passwordHash) : await verifyDummy(password);
  if (!candidate || !pwOk) return res.status(401).json({ success: false, error: 'Invalid credentials' });

  loginLimiter.reset(loginKey(req));
  const admin = { id: candidate.id, name: candidate.name, role: 'ADMIN' };
  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(),
    'Alert ID': `ADM-${Date.now()}`,
    'Recipient Name': admin.name,
    Category: 'SECURITY',
    Title: 'Admin login',
    Message: `Admin login (${admin.id}) from ${req.ip}`,
    'Delivery Status': 'AUDIT',
  });
  const token = signToken(
    {
      sub: admin.id,
      name: admin.name,
      role: 'ADMIN',
      ...(candidate.source === 'DATABASE'
        ? { adminSource: 'DATABASE', sessionVersion: candidate.sessionVersion || 0 }
        : {}),
    },
    { ttlSec: Number(process.env.ADMIN_JWT_TTL_SECONDS) || 7 * 24 * 3600 }
  );
  res.json({ success: true, admin, token });
});

// DRIVER_PIN_HASHES='{"route-51":"scrypt$...","route-14":"scrypt$...","route-15":"scrypt$..."}'  (one hash per bus; generate with scripts/generate-env.js; use 6+ digits)
const getDriverHashes = () => {
  try { return JSON.parse(process.env.DRIVER_PIN_HASHES || '{}'); } catch { return {}; }
};
app.post('/api/driver/login', ipLoginLimiter, loginLimiter, async (req, res) => {
  const route = normalizeRoute(str(req.body?.routeId, 40, 'routeId'));
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const dbHash = extras.getDriverPinHash(route);
  const stored = dbHash || getDriverHashes()[route];
  let ok = false;
  if (stored) {
    ok = await verifyPassword(pin, stored);
  } else if (process.env.NODE_ENV !== 'production') {
    if ((route === 'route-51' && pin === (process.env.DRIVER_PIN_51 || '515151')) ||
        (route === 'route-14' && pin === (process.env.DRIVER_PIN_14 || '141414')) ||
        (route === 'route-15' && pin === (process.env.DRIVER_PIN_15 || '151515'))) {
      ok = true;
    } else {
      await verifyDummy(pin);
    }
  } else {
    await verifyDummy(pin);
  }
  if (!ok) return res.status(401).json({ success: false, error: 'Invalid route or PIN' });
  loginLimiter.reset(loginKey(req));
  const driverDisplay = extras.getRouteDriverName(route) || (route === 'route-51' ? 'Ram Chandra' : `Driver (${route})`);
  const driver = { id: `driver-${route}`, role: 'DRIVER', routeId: route, name: driverDisplay };
  appendSheetRow('Driver_Trip_Logs', { Timestamp: now(), 'Route ID': route, 'Driver Name': driver.name, Direction: 'SESSION_START' });
  res.json({
    success: true,
    driver,
    token: signToken(
      {
        sub: driver.id,
        name: driver.name,
        role: 'DRIVER',
        routeId: route,
        sessionVersion: extras.getDriverSessionVersion(route),
      },
      { ttlSec: Number(process.env.JWT_TTL_SECONDS) || 30 * 24 * 3600 }
    ),
  });
});

app.post('/api/driver/forgot-password', authLimiter, (req, res) => {
  const route = normalizeRoute(str(req.body?.routeId || 'route-51', 40, 'routeId'));
  if (!ROUTE_TOPOLOGY[route]) throw new HttpError(400, 'Unknown bus route');
  const code = String(crypto.randomInt(100000, 1_000_000));
  const driverLabel = route === 'route-51' ? 'Ram Chandra (Route 51 Driver)' : `Driver (${route.toUpperCase()})`;
  extras.saveDriverResetCode(route, driverLabel, code, 30 * 60 * 1000);
  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);
  broadcast('PASSWORD_RESET_REQUESTED', {
    rollNumber: route.toUpperCase(),
    userType: 'DRIVER',
    name: driverLabel,
    emailSent: false,
    timestamp: Date.now(),
  }, 'ADMIN');
  res.json({
    success: true,
    routeId: route,
    message: `A 6-digit PIN reset code for ${route.toUpperCase()} has been sent to the Admin Portal desk (valid 30 minutes). Ask the Transport Admin for your code.`,
  });
});

app.post('/api/driver/reset-password', authLimiter, async (req, res) => {
  const route = normalizeRoute(str(req.body?.routeId || 'route-51', 40, 'routeId'));
  const code = str(req.body?.code, 16, 'code').replace(/\s+/g, '').trim();
  const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
  if (!/^\d{6}$/.test(code)) {
    throw new HttpError(400, 'Please enter the 6-digit reset code from the Admin Portal.');
  }
  if (newPin.length < 6 || newPin.length > 32) {
    throw new HttpError(400, 'New Driver PIN must be 6 to 32 characters (6-digit PIN recommended).');
  }
  const verifyRes = extras.verifyDriverResetCode(route, code);
  if (!verifyRes.ok) {
    if (verifyRes.reason === 'EXPIRED') {
      throw new HttpError(400, 'Reset code has expired. Request a new 6-digit code for Admin approval.');
    }
    if (verifyRes.reason === 'MAX_ATTEMPTS') {
      throw new HttpError(429, 'Too many invalid reset attempts. Request a new code.');
    }
    throw new HttpError(400, 'Invalid 6-digit reset code for this route.');
  }
  const hashed = await hashPassword(newPin);
  extras.setDriverPinHash(route, hashed);
  void flushTursoSnapshotNow(db, DB_FILE_PATH);
  broadcast('PASSWORD_RESET_COMPLETED', {
    rollNumber: route.toUpperCase(),
    userType: 'DRIVER',
    name: route === 'route-51' ? 'Ram Chandra (Route 51 Driver)' : `Driver (${route.toUpperCase()})`,
    timestamp: Date.now(),
  }, 'ADMIN');
  res.json({
    success: true,
    routeId: route,
    message: 'Driver PIN updated! You can now sign in with your new PIN.',
  });
});

// Parent portal: the student generates a 30-day code in their app and shares it. The token is scoped to that one ward.
app.post('/api/students/me/parent-access-code', requireRole('STUDENT'), alertLimiter, (req, res) => {
  const code = extras.createParentCode(req.user.sub);
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 250);
  res.json({ code, expiresInDays: 30, previousSessionsRevoked: true });
});
app.post('/api/students/me/parent-access-code/revoke', requireRole('STUDENT'), alertLimiter, (req, res) => {
  extras.revokeParentSessions(req.user.sub);
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 250);
  res.json({ success: true, revoked: true });
});
app.post('/api/parents/login', ipLoginLimiter, loginLimiter, (req, res) => {
  const code = str(req.body?.code, 20, 'code').trim();
  const roll = extras.redeemParentCode(code);
  if (!roll) return res.status(401).json({ success: false, error: 'Invalid or expired parent access code. Please ask your ward to generate a code in their Student Portal.' });
  const ward = extras.getStudentRow(roll);
  if (!ward) return res.status(401).json({ success: false, error: 'Student record not found for this access code' });
  loginLimiter.reset(loginKey(req));
  const parent = { 
    id: `parent-${roll}`, 
    role: 'PARENT', 
    wardRoll: roll, 
    wardName: ward.name, 
    wardRouteId: ward.route_id,
    wardPickupStop: ward.pickup_stop,
    name: `${ward.name}'s Parent` 
  };
  res.json({
    success: true,
    parent,
    token: signToken(
      {
        sub: parent.id,
        name: parent.name,
        role: 'PARENT',
        wardRoll: roll,
        routeId: ward.route_id,
        sessionVersion: extras.getSessionVersion(roll),
        parentSessionVersion: extras.getParentSessionVersion(roll),
      },
      { ttlSec: Number(process.env.JWT_TTL_SECONDS) || 30 * 24 * 3600 }
    ),
  });
});

app.post('/api/auth/refresh', requireAuth, apiLimiter, (req, res) => {
  const u = req.user;
  const ttlSec = u.role === 'ADMIN'
    ? (Number(process.env.ADMIN_JWT_TTL_SECONDS) || 7 * 24 * 3600)
    : (Number(process.env.JWT_TTL_SECONDS) || 30 * 24 * 3600);
  let claims = {
    sub: u.sub,
    name: u.name,
    role: u.role,
    ...(u.routeId !== undefined ? { routeId: u.routeId } : {}),
    ...(u.wardRoll !== undefined ? { wardRoll: u.wardRoll } : {}),
    ...(u.pickupStop !== undefined ? { pickupStop: u.pickupStop } : {}),
    mustChangePassword: false,
    ...(u.sessionVersion !== undefined ? { sessionVersion: u.sessionVersion } : {}),
    ...(u.adminSource ? { adminSource: u.adminSource } : {}),
  };
  if (u.role === 'STUDENT' || u.role === 'PARENT') {
    const targetRoll = u.role === 'PARENT' ? (u.wardRoll || u.sub) : u.sub;
    const row = extras.getStudentRow(targetRoll);
    if (row) {
      claims = {
        ...claims,
        name: u.role === 'STUDENT' ? row.name : claims.name,
        routeId: normalizeRoute(row.route_id || claims.routeId || 'route-51'),
        ...(claims.pickupStop !== undefined || (u.role === 'STUDENT' && row.pickup_stop)
          ? { pickupStop: row.pickup_stop || claims.pickupStop }
          : {}),
        sessionVersion: row.session_version,
        ...(u.role === 'PARENT' ? { parentSessionVersion: Number(row.parent_session_version || 0) } : {}),
      };
    }
  } else if (u.role === 'DRIVER' && u.routeId) {
    const rNorm = normalizeRoute(u.routeId);
    claims = {
      ...claims,
      name: extras.getRouteDriverName(rNorm) || u.name,
      routeId: rNorm,
      sessionVersion: extras.getDriverSessionVersion(rNorm),
    };
  }
  const refreshedToken = signToken(claims, { ttlSec });
  res.json({ success: true, token: refreshedToken, role: u.role });
});

app.post('/api/students/me/password', requireRole('STUDENT'), loginLimiter, async (req, res) => {
  const { current, next } = req.body ?? {};
  if (typeof next !== 'string' || next.length < 8 || next.length > 128) throw new HttpError(400, 'New password must be 8-128 characters');
  const row = extras.getStudentRow(req.user.sub);
  if (!row?.password_hash || !(await verifyPassword(String(current ?? ''), row.password_hash))) throw new HttpError(401, 'Current password is incorrect');
  extras.setPasswordHash(req.user.sub, await hashPassword(next));
  extras.clearMustChangePassword(req.user.sub);
  extras.revokeStudentSessions(req.user.sub);
  const refreshedToken = signToken({
    sub: req.user.sub,
    name: row.name,
    role: 'STUDENT',
    routeId: row.route_id,
    mustChangePassword: false,
    sessionVersion: extras.getSessionVersion(row.roll_number),
  });
  res.json({ success: true, token: refreshedToken });
});

/* ---------------- ₹0 Self-Service Forgot Password + Resend Email OTP Flow ---------------- */
async function sendResendResetOtpEmail({ to, name, rollNumber, code }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const recipient = String(to || '').trim().toLowerCase();
  if (!apiKey || !recipient || !recipient.includes('@')) {
    return { sent: false, reason: !apiKey ? 'RESEND_UNCONFIGURED' : 'NO_EMAIL' };
  }
  const from = String(process.env.RESEND_FROM_EMAIL || '').trim() || 'Sreenidhi Express <onboarding@resend.dev>';
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [recipient],
        subject: `Sreenidhi Express Password Reset Code: ${code}`,
        html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;">
          <h2 style="color:#4F46E5;margin:0 0 8px;">Sreenidhi Express</h2>
          <p>Hello <strong>${escapeHtml(name || rollNumber)}</strong> (${escapeHtml(rollNumber)}),</p>
          <p>Use this 6-digit password reset code within <strong>30 minutes</strong>:</p>
          <div style="font-size:28px;font-weight:700;letter-spacing:6px;background:#EEF2FF;color:#312E81;padding:12px 16px;border-radius:8px;text-align:center;margin:16px 0;">${escapeHtml(code)}</div>
          <p style="font-size:12px;color:#64748B;">If you did not request this, you can safely ignore this email or contact the SUH Transport Office.</p>
        </div>`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.warn('[Resend] Email OTP delivery fallback:', resp.status, errText.slice(0, 160));
      return { sent: false, reason: `HTTP_${resp.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.warn('[Resend] Email OTP request failed cleanly, falling back:', err?.message || err);
    return { sent: false, reason: 'NETWORK_ERROR' };
  }
}

async function sendResendApprovalEmail({ to, name, rollNumber, routeId, pickupStop }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const recipient = String(to || '').trim().toLowerCase();
  if (!apiKey || !recipient || !recipient.includes('@')) return { sent: false };
  const from = String(process.env.RESEND_FROM_EMAIL || '').trim() || 'Sreenidhi Express <onboarding@resend.dev>';
  const routeLabel = String(routeId || 'route-51').replace('route-', 'Route ');
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [recipient],
        subject: `Sreenidhi Express Account Approved (${rollNumber})`,
        html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;">
          <h2 style="color:#4F46E5;margin:0 0 8px;">Sreenidhi Express</h2>
          <p>Hello <strong>${escapeHtml(name || rollNumber)}</strong> (${escapeHtml(rollNumber)}),</p>
          <p>Your campus bus tracking account has been <strong>approved</strong> by the Transport Office.</p>
          <p><strong>Assigned Route:</strong> ${escapeHtml(routeLabel)}<br/><strong>Pickup Stop:</strong> ${escapeHtml(pickupStop || 'Assigned Stop')}</p>
          <p style="font-size:12px;color:#64748B;">You can now sign in with your ID and password to track your bus live.</p>
        </div>`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    return { sent: resp.ok };
  } catch {
    return { sent: false };
  }
}

function normalizeStopCompare(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchesRegisteredPhone(row, rawPhone) {
  const contactDigits = String(rawPhone || '').replace(/\D/g, '').slice(-10);
  if (contactDigits.length !== 10) return false;
  const studentDigits = String(row.student_phone || '').replace(/\D/g, '').slice(-10);
  const parentDigits = String(row.parent_phone || '').replace(/\D/g, '').slice(-10);
  return (studentDigits.length === 10 && contactDigits === studentDigits) ||
    (parentDigits.length === 10 && contactDigits === parentDigits);
}

app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  const rollNumber = str(req.body?.rollNumber, 32, 'rollNumber').trim().toUpperCase();
  const isSelfServiceInstant = req.body?.mode === 'self_service' || (req.body?.pickupStop && typeof req.body?.newPassword === 'string');

  // 24/7 Self-Service Instant Reset (Roll + Registered 10-digit Phone + Pickup Stop -> New Password)
  if (isSelfServiceInstant) {
    if (IS_PROD && process.env.ENABLE_SELF_SERVICE_PASSWORD_RESET !== 'true') {
      throw new HttpError(403, 'Instant self-service password reset is disabled in production. Please request a 6-digit reset code instead.');
    }
    const phoneInput = String(req.body?.phone ?? req.body?.contact ?? '');
    const pickupStopInput = str(req.body?.pickupStop, 80, 'pickupStop').trim();
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new HttpError(400, 'New password must be 8-128 characters');
    }

    const row = extras.getStudentRow(rollNumber);
    if (!row || String(row.verification_status || 'VERIFIED').toUpperCase() === 'REJECTED') {
      throw new HttpError(400, 'Roll number, registered mobile number, or pickup stop did not match our records.');
    }

    const phoneOk = matchesRegisteredPhone(row, phoneInput);
    const normRegisteredStop = normalizeStopCompare(row.pickup_stop);
    const normInputStop = normalizeStopCompare(pickupStopInput);
    const resolvedInput = normInputStop.length >= 2
      ? resolveStopForStudent(row.route_id, pickupStopInput, { allowSubstring: false })
      : null;
    const stopOk = Boolean(
      (normRegisteredStop && normInputStop.length >= 2 && normRegisteredStop === normInputStop) ||
      (row.stop_id && resolvedInput?.stopId && row.stop_id === resolvedInput.stopId)
    );

    if (!phoneOk || !stopOk) {
      throw new HttpError(400, 'Roll number, registered mobile number, or pickup stop did not match our records.');
    }

    const hashed = await hashPassword(newPassword);
    extras.setPasswordHash(rollNumber, hashed);
    extras.clearMustChangePassword(rollNumber);
    extras.revokeStudentSessions(rollNumber);
    try {
      db.prepare("DELETE FROM otp_verifications WHERE account_roll = ? AND user_type = 'STUDENT' AND purpose = 'PASSWORD_RESET'").run(rollNumber);
    } catch {}
    invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);

    broadcast('PASSWORD_RESET_COMPLETED', {
      rollNumber,
      name: row.name || rollNumber,
      method: 'SELF_SERVICE_24_7',
      timestamp: Date.now(),
    }, 'ADMIN');

    return res.json({
      success: true,
      selfServiceCompleted: true,
      message: 'Password updated! You can sign in immediately with your new password.',
    });
  }

  const contact = str(req.body?.contact, 120, 'contact').trim();
  const safeResponse = {
    success: true,
    message: 'If your Roll/Employee ID and mobile/email match our records, a 6-digit reset code (valid 30 mins) has been sent to your registered Email (if configured), Telegram (if linked), and the Transport Office desk — or use 24/7 Self-Service Instant Reset.',
  };

  const row = extras.getStudentRow(rollNumber);
  if (row && String(row.verification_status || 'VERIFIED').toUpperCase() !== 'REJECTED') {
    const contactDigits = contact.replace(/\D/g, '').slice(-10);
    const studentDigits = String(row.student_phone || '').replace(/\D/g, '').slice(-10);
    const parentDigits = String(row.parent_phone || '').replace(/\D/g, '').slice(-10);
    const contactEmail = contact.trim().toLowerCase();
    const rowEmail = String(row.email || '').trim().toLowerCase();

    const matchesPhone = matchesRegisteredPhone(row, contact);
    const matchesEmail = Boolean(rowEmail && contactEmail.includes('@') && contactEmail === rowEmail);

    if (matchesPhone || matchesEmail) {
      const code = String(crypto.randomInt(100000, 1_000_000));
      const storedContact = matchesPhone ? contactDigits : contactEmail;
      extras.savePasswordResetCode(rollNumber, storedContact, code, 30 * 60 * 1000);
      invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);

      let emailSent = false;
      const targetEmail = rowEmail || (matchesEmail ? contactEmail : '');
      if (targetEmail) {
        const emailResult = await sendResendResetOtpEmail({
          to: targetEmail,
          name: row.name,
          rollNumber,
          code,
        });
        emailSent = Boolean(emailResult.sent);
      }

      if (row.telegram_chat_id) {
        const tgHtml = `🔐 <b>Sreenidhi Express Password Reset</b>\n\nAccount: <b>${escapeHtml(row.name)}</b> (${escapeHtml(rollNumber)})\nReset Code: <code>${code}</code>\n\nValid for 30 minutes.`;
        await sendTelegramAlert(row.telegram_chat_id, tgHtml).catch(() => {});
      }

      try {
        appendSheetRow('Alerts_Notifications', {
          Timestamp: now(),
          'Alert ID': `PWR-${Date.now()}`,
          'Recipient Name': row.name || rollNumber,
          Category: 'SECURITY',
          Title: 'PASSWORD_RESET_REQUESTED',
          Message: `Self-service 6-digit reset code issued for ${rollNumber} (valid 30m${emailSent ? ', emailed' : ''}).`,
          'Delivery Status': emailSent ? 'RESEND_EMAIL_AND_DESK' : (row.telegram_chat_id ? 'TELEGRAM_AND_DESK' : 'TRANSPORT_DESK'),
        });
      } catch {}

      try {
        extras.logNotification({
          recipient_type: 'STUDENT',
          roll_number: rollNumber,
          phone_number: studentDigits || parentDigits || storedContact,
          category: 'SECURITY',
          title: 'PASSWORD_RESET_REQUESTED',
          message: `A 6-digit password reset code was requested for ${rollNumber}. Contact the Transport Office desk${emailSent ? ', check your email,' : ''} or check Telegram.`,
          channel: emailSent ? 'EMAIL_AND_DESK' : 'IN_APP_SMS',
          status: 'DELIVERED',
        });
      } catch {}

      broadcast('PASSWORD_RESET_REQUESTED', {
        rollNumber,
        name: row.name || rollNumber,
        phone_number: storedContact,
        emailSent,
        timestamp: Date.now(),
      }, 'ADMIN');
    }
  }

  res.json(safeResponse);
});

app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  const rollNumber = str(req.body?.rollNumber, 32, 'rollNumber').trim().toUpperCase();
  const code = String(req.body?.code || '').replace(/\s+/g, '').trim();
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!/^\d{6}$/.test(code)) {
    throw new HttpError(400, 'Enter the valid 6-digit reset code');
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    throw new HttpError(400, 'New password must be 8-128 characters');
  }

  const check = extras.verifyPasswordResetCode(rollNumber, code);
  if (!check.ok) {
    const msg =
      check.reason === 'EXPIRED'
        ? 'Reset code has expired. Please request a new 6-digit code.'
        : check.reason === 'MAX_ATTEMPTS'
          ? 'Too many invalid reset attempts. Request a new 6-digit code.'
          : 'Invalid reset code. Check your 6-digit code and try again.';
    throw new HttpError(400, msg);
  }

  const row = extras.getStudentRow(rollNumber);
  if (!row) throw new HttpError(404, 'Student or faculty account not found');

  const hashed = await hashPassword(newPassword);
  extras.setPasswordHash(rollNumber, hashed);
  extras.clearMustChangePassword(rollNumber);
  extras.revokeStudentSessions(rollNumber);
  void flushTursoSnapshotNow(db, DB_FILE_PATH);

  broadcast('PASSWORD_RESET_COMPLETED', {
    rollNumber,
    name: row.name || rollNumber,
    method: 'OTP_6_DIGIT',
    timestamp: Date.now(),
  }, 'ADMIN');

  try {
    appendSheetRow('Alerts_Notifications', {
      Timestamp: now(),
      'Alert ID': `PWC-${Date.now()}`,
      'Recipient Name': row.name || rollNumber,
      Category: 'SECURITY',
      Title: 'PASSWORD_RESET_COMPLETED',
      Message: `${rollNumber} completed self-service password reset.`,
      'Delivery Status': 'AUDIT',
    });
  } catch {}

  res.json({
    success: true,
    message: 'Password updated. You can now sign in with your new password.',
  });
});

app.get('/api/admin/password-reset-requests', requireRole('ADMIN'), apiLimiter, (_req, res) => {
  const requests = extras.listActivePasswordResetRequests();
  res.json({ success: true, requests });
});

/* ---------------- admin: provisioning (replaces the public /register that overwrote records) ---------------- */
app.post('/api/admin/students', requireRole('ADMIN'), async (req, res) => {
  const b = req.body ?? {};
  const roll = str(b.rollNumber, 20, 'rollNumber').toUpperCase();
  if (!/^[0-9A-Z-]{4,20}$/.test(roll)) throw new HttpError(400, 'rollNumber format invalid');
  const phone = str(b.parentPhone, 20, 'parentPhone');
  if (!/^\+?[\d\s-]{10,16}$/.test(phone)) throw new HttpError(400, 'parentPhone format invalid');
  const temp = crypto.randomBytes(9).toString('base64url');
  const created = extras.createStudent({
    roll, name: str(b.name, 80, 'name'), program: str(b.program, 80, 'program'), routeId: str(b.routeId, 60, 'routeId'),
    pickupStop: str(b.pickupStopId, 80, 'pickupStopId'), parentName: str(b.parentName, 80, 'parentName'), parentPhone: phone,
  }, await hashPassword(temp));
  if (!created) throw new HttpError(409, 'A student with this roll number already exists');
  extras.setMustChangePassword(roll, 1);
  invalidateExcelExportCache();
  res.status(201).json({ success: true, rollNumber: roll, temporaryPassword: temp, mustChangePassword: true }); // shown once; student must change it
});

app.post('/api/admin/students/:roll/password', requireRole('ADMIN'), async (req, res) => {
  const roll = req.params.roll.toUpperCase();
  const temp = crypto.randomBytes(9).toString('base64url');
  if (!extras.setPasswordHash(roll, await hashPassword(temp))) throw new HttpError(404, 'Student not found');
  extras.setMustChangePassword(roll, 1);
  extras.revokeStudentSessions(roll);
  appendSheetRow('Alerts_Notifications', { Timestamp: now(), 'Alert ID': `PWD-${Date.now()}`, Category: 'SECURITY', Title: 'Password reset', Message: `${req.user.sub} reset password for ${roll}`, 'Delivery Status': 'AUDIT' });
  res.json({ success: true, temporaryPassword: temp, mustChangePassword: true });
});

app.patch('/api/admin/students/:rollNumber', requireRole('ADMIN'), async (req, res) => {
  const targetRoll = str(req.params.rollNumber, 32, 'rollNumber').trim().toUpperCase();
  const prevRow = extras.getStudentRow(targetRoll);
  if (!prevRow) throw new HttpError(404, 'User not found');
  const b = req.body ?? {};
  const updates = {};
  if (b.newRollNumber !== undefined) {
    const cleanNew = str(b.newRollNumber, 24, 'newRollNumber').trim().toUpperCase();
    if (!/^[0-9A-Z-]{4,24}$/.test(cleanNew)) throw new HttpError(400, 'Roll Number / Faculty ID format invalid');
    updates.newRollNumber = cleanNew;
  }
  if (b.name !== undefined) updates.name = str(b.name, 80, 'name');
  if (b.riderType !== undefined) updates.riderType = str(b.riderType, 20, 'riderType');
  if (b.routeId !== undefined) updates.routeId = str(b.routeId, 60, 'routeId');
  if (b.pickupStop !== undefined || b.pickupStopId !== undefined) {
    updates.pickupStop = str(b.pickupStop ?? b.pickupStopId, 80, 'pickupStop');
  }
  if (b.phone !== undefined) updates.phone = String(b.phone || '').slice(0, 20);
  if (b.parentPhone !== undefined) updates.parentPhone = String(b.parentPhone || '').slice(0, 20);
  if (b.email !== undefined) {
    const e = String(b.email || '').trim().toLowerCase();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, 'Invalid email format');
    updates.email = e;
  }
  if (b.verificationStatus !== undefined) updates.verificationStatus = str(b.verificationStatus, 30, 'verificationStatus');

  let hashedPw = null;
  if (typeof b.newPassword === 'string' && b.newPassword.trim().length > 0) {
    if (b.newPassword.length < 8 || b.newPassword.length > 128) {
      throw new HttpError(400, 'New password must be 8 to 128 characters');
    }
    hashedPw = await hashPassword(b.newPassword);
  }

  const result = extras.updateStudentAdmin(targetRoll, updates, hashedPw);
  if (!result.ok) {
    if (result.reason === 'ROLL_EXISTS') throw new HttpError(409, 'Another user already uses that Roll Number / Faculty ID');
    throw new HttpError(400, 'Could not update user credentials');
  }

  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);
  const newRoute = normalizeRoute(result.student.route_id || 'route-51');
  const prevRoute = normalizeRoute(prevRow.route_id || 'route-51');
  broadcast('ROSTER_UPDATED', { action: 'UPDATED', rollNumber: result.student.roll_number, routeId: newRoute }, 'ADMIN');
  broadcast('ROSTER_UPDATED', { action: 'UPDATED', rollNumber: result.student.roll_number, routeId: newRoute }, newRoute);
  if (prevRoute !== newRoute) {
    broadcast('ROSTER_UPDATED', { action: 'UPDATED', rollNumber: result.student.roll_number, routeId: prevRoute }, prevRoute);
  }
  res.json({ success: true, student: rowToStudent(result.student) });
});

app.delete('/api/admin/students/:rollNumber', requireRole('ADMIN'), (req, res) => {
  const targetRoll = str(req.params.rollNumber, 32, 'rollNumber').trim().toUpperCase();
  const deleted = extras.deleteStudentAdmin(targetRoll);
  if (!deleted) throw new HttpError(404, 'User not found');
  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);
  broadcast('ROSTER_UPDATED', { action: 'DELETED', rollNumber: deleted.rollNumber, routeId: deleted.routeId }, 'ADMIN');
  broadcast('ROSTER_UPDATED', { action: 'DELETED', rollNumber: deleted.rollNumber, routeId: deleted.routeId }, deleted.routeId);
  res.json({ success: true, deletedRollNumber: deleted.rollNumber });
});

/* ---------------- students (scoped by role; no more "every student's data for any login") ---------------- */
app.get('/api/students', requireAuth, apiLimiter, (req, res) => {
  const { role, sub, routeId } = req.user;
  if (role === 'ADMIN') { const s = getAllStudents(false); return res.json({ success: true, count: s.length, students: s, piiMasked: false }); }
  if (role === 'STUDENT' || role === 'PARENT') { const r = extras.getStudentRow(role === 'PARENT' ? req.user.wardRoll : sub); return res.json({ success: true, count: 1, students: r ? [rowToStudent(r)] : [], piiMasked: true }); }
  const mine = getAllStudents(true).filter(
    (s) =>
      normalizeRoute(s['Assigned Route']) === normalizeRoute(routeId) &&
      (s.verification_status || 'VERIFIED') === 'VERIFIED'
  );
  res.json({ success: true, count: mine.length, students: mine, piiMasked: true });
});

/* ---------------- events (idempotent, validated, identity forced from the token) ---------------- */
function processEvent(user, item) {
  const { eventId, sheetName, data, clientTime } = item ?? {};
  if (eventId !== undefined && !/^[\w-]{8,64}$/.test(eventId)) throw new HttpError(400, 'eventId format invalid');
  const row = validateEvent(user, sheetName, data);
  row.Timestamp = utcStamp(clientTime ?? data?.Timestamp);
  return extras.tx(() => {
    if (eventId && !extras.claimEvent(`${user.sub}:${eventId}`)) return { duplicate: true };
    appendSheetRow(sheetName, row);
    return { duplicate: false };
  });
}
app.post('/api/events/record', requireAuth, apiLimiter, (req, res) => res.json({ success: true, ...processEvent(req.user, req.body) }));
app.post('/api/events/batch', requireAuth, apiLimiter, (req, res) => {
  const items = req.body?.events;
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) throw new HttpError(400, 'events must be an array of 1-50 items');
  // Per-item results so one bad row never blocks the rest of an offline backlog.
  const results = items.map((it) => {
    try { return { eventId: it?.eventId, ok: true, ...processEvent(req.user, it) }; }
    catch (e) { return { eventId: it?.eventId, ok: false, status: e.status ?? 500, error: e instanceof HttpError ? e.message : 'failed' }; }
  });
  res.json({ success: true, results });
});

/* ---------------- boarding: server-verified (fee gate + rotating gate token) ---------------- */
app.get('/api/driver/gate-token', requireRole('DRIVER'), (req, res) => {
  const t = gateToken(req.user.routeId);
  res.json({ token: t, qrPayload: `SUH-GATE:${normalizeRoute(req.user.routeId)}:${t}`, refreshInSeconds: GATE_STEP_SECONDS });
});

app.post('/api/boarding/check-in', requireRole('STUDENT'), apiLimiter, (req, res) => {
  const { routeId, method, token, rssi, eventId } = req.body ?? {};
  if (method !== 'QR' && method !== 'BLE') throw new HttpError(400, 'method must be QR or BLE');
  const route = normalizeRoute(str(routeId, 40, 'routeId'));
  const s = extras.getStudentRow(req.user.sub);
  if (!s) throw new HttpError(401, 'Unknown student');
  if (normalizeRoute(s.route_id) !== route) throw new HttpError(403, 'You are not assigned to this bus'); // relax here if alternate-route boarding is allowed
  if (!verifyGateToken(route, token)) throw new HttpError(401, 'Gate code invalid or expired');
  if (extras.isBoardedToday(s.roll_number, s.route_id)) return res.json({ success: true, duplicate: true });
  const result = extras.tx(() => {
    if (eventId && !extras.claimEvent(`${s.roll_number}:${eventId}`)) return { duplicate: true };
    if (extras.isBoardedToday(s.roll_number, s.route_id)) return { duplicate: true };
    appendSheetRow('Boarding_Attendance', {
      Timestamp: now(), 'Roll Number': s.roll_number, 'Student Name': s.name, 'Route ID': s.route_id, 'Stop Name': s.pickup_stop,
      'Event Type': method === 'QR' ? 'BOARDED_QR' : 'BOARDED_BLE',
      'Check-In Method': method === 'QR' ? 'QR_ROTATING' : `BLE_ROTATING${typeof rssi === 'number' ? ` (${Math.round(rssi)} dBm)` : ''}`,
      Notes: 'Server-verified gate token',
    });
    const trip = extras.getTripState(route);
    const nextHeadcount = Math.min(120, (trip.headcount || 0) + 1);
    extras.setTripState(route, trip.running, trip.delayMinutes, nextHeadcount);
    return { duplicate: false, headcount: nextHeadcount };
  });
  if (!result.duplicate) {
    broadcast('STUDENT_BOARDED', {
      rollNumber: s.roll_number,
      studentName: s.name,
      routeId: s.route_id,
      stopName: s.pickup_stop,
      method: method === 'QR' ? 'QR_ROTATING' : 'BLE_ROTATING',
      headcount: result.headcount,
      timestamp: Date.now()
    }, route);
    broadcast('STOP_BOARDED', { routeId: route, stopName: s.pickup_stop, count: 1, headcount: result.headcount }, route);
  broadcastTripHeadcountUpdate(route);
    if (extras.clearStopTimerIfNoPending(route, s.pickup_stop)) {
      broadcast('STOP_TIMER_CLEARED', { routeId: route, stopName: s.pickup_stop }, route);
    }
    void sendWebPush({
      roll: s.roll_number,
      title: 'Boarding Verified',
      body: `You have successfully boarded Route ${route}. Safe travels!`,
      url: '/'
    });
    void sendWebPush({
      roll: s.roll_number,
      userType: 'PARENT',
      title: 'Ward Boarded Bus',
      body: `Your ward ${s.name} (${s.roll_number}) has safely boarded bus ${route}.`,
      url: '/'
    });
  }
  res.json({ success: true, ...result });
});

const SELF_CHECKIN_RADIUS_M = 150;
const SELF_CHECKIN_MAX_ACCURACY_M = 100;

app.post('/api/boarding/self-checkin', requireRole('STUDENT'), apiLimiter, (req, res) => {
  const s = extras.getStudentRow(req.user.sub);
  if (!s) throw new HttpError(401, 'Unknown student');
  const route = normalizeRoute(s.route_id);
  const trip = extras.getTripState(route);
  if (!trip || !trip.running) {
    return res.status(409).json({
      success: false,
      error: 'Bus trip is not currently active.',
    });
  }
  const checkInMethod = 'STUDENT_SELF_TAP';

  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  const rawAcc = req.body?.accuracyM;
  const accuracyM = typeof rawAcc === 'number' && Number.isFinite(rawAcc) ? rawAcc : NaN;
  if (
    !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    !Number.isFinite(lng) || lng < -180 || lng > 180 ||
    !Number.isFinite(accuracyM) || accuracyM < 0 || accuracyM > SELF_CHECKIN_MAX_ACCURACY_M
  ) {
    return res.status(403).json({
      success: false,
      code: 'STUDENT_GPS_REQUIRED',
      error: 'High-accuracy phone GPS (<= 100m) is required to confirm boarding. Enable GPS or ask your driver to mark you on board.',
    });
  }

  const bus = liveBus.get(route);
  if (!bus || (!bus.gps && !bus.isBackupGps) || (Date.now() - bus.updatedAt) > STALE_AFTER_MS) {
    return res.status(403).json({
      success: false,
      code: 'BUS_GPS_UNAVAILABLE',
      error: 'Live bus GPS is currently unavailable. Please ask your driver to mark you on board.',
    });
  }

  const distanceMeters = haversineKm({ lat: bus.lat, lng: bus.lng }, { lat, lng }) * 1000;
  const maxAllowedRadiusM = SELF_CHECKIN_RADIUS_M + Math.min(accuracyM, 40);
  if (distanceMeters > maxAllowedRadiusM) {
    return res.status(403).json({
      success: false,
      code: 'OUTSIDE_BUS_RADIUS',
      distanceMeters: Math.round(distanceMeters),
      error: `You are ~${Math.round(distanceMeters)}m from the bus (must be within ${SELF_CHECKIN_RADIUS_M}m). Board the bus first or ask your driver to mark you on board.`,
    });
  }

  if (extras.isBoardedToday(s.roll_number, s.route_id)) {
    return res.json({
      success: true,
      duplicate: true,
      alreadyBoarded: true,
      boardingStatus: 'ON_BOARD',
      method: checkInMethod,
      headcount: trip.headcount,
      boardedCount: trip.headcount,
    });
  }

  const result = extras.tx(() => {
    if (extras.isBoardedToday(s.roll_number, s.route_id)) {
      const latest = extras.getTripState(route);
      return { duplicate: true, headcount: latest.headcount };
    }
    appendSheetRow('Boarding_Attendance', {
      Timestamp: now(),
      'Roll Number': s.roll_number,
      'Student Name': s.name,
      'Route ID': route,
      'Stop Name': s.pickup_stop || 'Stop',
      'Event Type': 'BOARDED_CONFIRMED',
      'Check-In Method': checkInMethod,
      Notes: 'Student self check-in',
    });
    const currentTrip = extras.getTripState(route);
    const newHeadcount = Math.min(120, (currentTrip.headcount || 0) + 1);
    extras.setTripState(route, true, currentTrip.delayMinutes, newHeadcount);
    return { duplicate: false, headcount: newHeadcount };
  });

  if (!result.duplicate) {
    broadcast('STUDENT_BOARDED', {
      rollNumber: s.roll_number,
      studentName: s.name,
      routeId: route,
      stopName: s.pickup_stop || 'Stop',
      method: checkInMethod,
      headcount: result.headcount,
      timestamp: Date.now(),
    }, route);
    broadcast('STOP_BOARDED', {
      routeId: route,
      stopName: s.pickup_stop || 'Stop',
      count: 1,
      headcount: result.headcount,
    }, route);
    broadcastTripHeadcountUpdate(route);
    if (extras.clearStopTimerIfNoPending(route, s.pickup_stop)) {
      broadcast('STOP_TIMER_CLEARED', { routeId: route, stopName: s.pickup_stop }, route);
    }
    void sendWebPush({
      roll: s.roll_number,
      title: 'Boarding Confirmed',
      body: `You confirmed boarding on ${route.replace('route-', 'Route ')}. Safe travels!`,
      url: '/',
    });
    void sendWebPush({
      roll: s.roll_number,
      userType: 'PARENT',
      title: 'Ward Boarded Bus',
      body: `Your ward ${s.name} (${s.roll_number}) confirmed boarding on ${route.replace('route-', 'Route ')}.`,
      url: '/',
    });
  }

  res.json({
    success: true,
    duplicate: result.duplicate,
    alreadyBoarded: result.duplicate,
    boardingStatus: 'ON_BOARD',
    method: checkInMethod,
    headcount: result.headcount,
    boardedCount: result.headcount,
  });
});

/* ---------------- live telemetry (DRIVER only, own route only, sanity-checked) ---------------- */
const liveBus = new Map();        // routeKey -> telemetry
const staleFlag = new Set();      // routeKeys currently flagged stale
const sseClients = new Set();     // { res, routeKey|null, sub }
const STALE_AFTER_MS = 90_000;
const usedStreamTickets = new Map(); // jti -> expiresAtMs

// Prune expired stream tickets every 60s
setInterval(() => {
  const now = Date.now();
  for (const [jti, exp] of usedStreamTickets) {
    if (now > exp) usedStreamTickets.delete(jti);
  }
}, 60_000).unref();

const routeLastDriverTs = new Map(); // routeKey -> timestamp ms of last real driver GPS update
const activeStopVisits = new Map();  // routeKey -> { stopId, stopName, arrivedAtMs }

function updateStopGeofenceDwell(routeKey, lat, lng, nowMs, tripRunning) {
  if (!tripRunning) return;
  const stops = ROUTE_TOPOLOGY[routeKey]?.stops || [];
  if (!stops.length) return;
  let closestStop = null;
  let minDistMeters = Infinity;
  for (const s of stops) {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) continue;
    const distM = haversineKm({ lat, lng }, { lat: s.lat, lng: s.lng }) * 1000;
    if (distM < minDistMeters) {
      minDistMeters = distM;
      closestStop = s;
    }
  }
  const prevVisit = activeStopVisits.get(routeKey);
  if (prevVisit && (!closestStop || closestStop.id !== prevVisit.stopId || minDistMeters > 150)) {
    const dwellSec = Math.max(0, Math.round((nowMs - prevVisit.arrivedAtMs) / 1000));
    activeStopVisits.delete(routeKey);
    if (dwellSec >= 1 && !extras.hasRecentStopDwell(routeKey, prevVisit.stopId, 30_000)) {
      const saved = extras.recordStopDwell(
        routeKey,
        prevVisit.stopId,
        prevVisit.stopName,
        new Date(prevVisit.arrivedAtMs).toISOString(),
        new Date(nowMs).toISOString(),
        dwellSec
      );
      broadcast('STOP_LOG_UPDATED', { routeId: routeKey, ...saved }, routeKey);
    }
  }
  if (!activeStopVisits.has(routeKey) && closestStop && minDistMeters <= 120) {
    activeStopVisits.set(routeKey, {
      stopId: closestStop.id,
      stopName: closestStop.name,
      arrivedAtMs: nowMs,
    });
  }
}

function closeActiveStopVisit(routeKey) {
  const prevVisit = activeStopVisits.get(routeKey);
  if (!prevVisit) return;
  activeStopVisits.delete(routeKey);
  const nowMs = Date.now();
  const dwellSec = Math.max(0, Math.round((nowMs - prevVisit.arrivedAtMs) / 1000));
  if (dwellSec >= 1 && !extras.hasRecentStopDwell(routeKey, prevVisit.stopId, 30_000)) {
    const saved = extras.recordStopDwell(
      routeKey,
      prevVisit.stopId,
      prevVisit.stopName,
      new Date(prevVisit.arrivedAtMs).toISOString(),
      new Date(nowMs).toISOString(),
      dwellSec
    );
    broadcast('STOP_LOG_UPDATED', { routeId: routeKey, ...saved }, routeKey);
  }
}

function broadcastTripHeadcountUpdate(rId, absenceDayOverride = null) {
  const routeKey = normalizeRoute(rId || 'route-51');
  const st = extras.getTripState(routeKey);
  const istHour = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  const activeDayKey = absenceDayOverride || (istHour >= 12 ? `${getTodayStr()}:EVENING` : getTodayStr());
  const absencesToday = extras.countAbsencesForRoute(routeKey, activeDayKey);
  const totalStudents = extras.getAssignedStudentCount(routeKey);
  const expectedRouteStudents = Math.max(0, totalStudents - absencesToday);
  const payload = {
    routeId: routeKey,
    headcount: st.headcount,
    running: st.running,
    delayMinutes: st.delayMinutes,
    startedAt: st.startedAt,
    updatedAt: st.updatedAt,
    absencesToday,
    absentRouteStudents: absencesToday,
    expectedRouteStudents,
    totalStudents,
    minSpeedKmh: st.minSpeedKmh,
    maxSpeedKmh: st.maxSpeedKmh,
    avgSpeedKmh: st.avgSpeedKmh,
    speedSampleCount: st.speedSampleCount,
  };
  broadcast('HEADCOUNT_UPDATED', payload, routeKey);
  broadcast('TRIP_STATE_UPDATED', payload, routeKey);
  return payload;
}

function broadcast(type, data, routeKey) {
  const msg = `data: ${JSON.stringify({ type, data })}\n\n`;
  for (const c of sseClients) {
    const canDeliver =
      routeKey === 'ADMIN'
        ? c.role === 'ADMIN'
        : (!routeKey || !c.routeKey || c.routeKey === routeKey);
    if (canDeliver) {
      if (c.res.writableEnded || c.res.destroyed || (c.res.writableLength ?? 0) > 65536) {
        try { c.res.end(); } catch {}
        sseClients.delete(c);
        continue;
      }
      try {
        c.res.write(msg);
      } catch {
        sseClients.delete(c);
      }
    }
  }
}

app.post('/api/bus/telemetry', requireRole('DRIVER'), telemetryLimiter, (req, res) => {
  const b = req.body ?? {};
  const routeKey = normalizeRoute(req.user.routeId);
  if (b.routeId && normalizeRoute(b.routeId) !== routeKey) throw new HttpError(403, 'You can only report for your own route');
  const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : d);
  const lat = num(b.lat, -90, 90, null), lng = num(b.lng, -180, 180, null);
  if (lat === null || lng === null) throw new HttpError(400, 'lat/lng out of range');
  const nowMs = Date.now();
  const prev = liveBus.get(routeKey);
  if (prev && !prev.isBackupGps) {
    const km = haversineKm(prev, { lat, lng }), hrs = (nowMs - prev.updatedAt) / 3.6e6;
    if (km > 0.3 && (hrs <= 0 || km / hrs > 200)) throw new HttpError(422, 'Position jump rejected');
  }
  const speedKmh = num(b.speedKmh, 0, 140, 0);
  const tripState = extras.getTripState(routeKey);
  if (tripState.running && speedKmh > 0) {
    extras.recordTripSpeedSample(routeKey, speedKmh);
  }
  updateStopGeofenceDwell(routeKey, lat, lng, nowMs, tripState.running);
  const latestState = extras.getTripState(routeKey);
  routeLastDriverTs.set(routeKey, nowMs);

  const t = {
    routeId: routeKey, lat, lng, speedKmh, heading: num(b.heading, 0, 360, 0),
    currentStopIndex: num(b.currentStopIndex ?? b.stopIndex, 0, 200, 0), delayMinutes: num(b.delayMinutes, -60, 600, 0),
    flyoverBypassActive: b.flyoverBypassActive === true, batteryPct: num(b.batteryPct, 0, 100, null),
    accuracyM: num(b.accuracyM, 0, 10_000, null), updatedAt: nowMs, reportedBy: req.user.sub,
    gps: b.source === 'PHONE_GPS',
    source: b.source === 'PHONE_GPS' ? 'PHONE_GPS' : 'DRIVER_GPS', isBackupGps: false,
    minSpeedKmh: latestState.minSpeedKmh, maxSpeedKmh: latestState.maxSpeedKmh,
    avgSpeedKmh: latestState.avgSpeedKmh, speedSampleCount: latestState.speedSampleCount,
  };
  liveBus.set(routeKey, t);
  if (staleFlag.delete(routeKey)) broadcast('BUS_RECOVERED', { routeId: routeKey, source: 'DRIVER_GPS' }, routeKey);
  broadcast('BUS_TELEMETRY', t, routeKey);
  res.json({ success: true, speedStats: { minSpeedKmh: latestState.minSpeedKmh, maxSpeedKmh: latestState.maxSpeedKmh, avgSpeedKmh: latestState.avgSpeedKmh, speedSampleCount: latestState.speedSampleCount } });
});

app.post('/api/bus/crowd-telemetry', requireRole('STUDENT'), telemetryLimiter, (req, res) => {
  const b = req.body ?? {};
  const roll = resolveStudentRoll(req.user);
  const row = extras.getStudentRow(roll);
  const routeKey = normalizeRoute(req.user.routeId || row?.route_id || 'route-51');
  const tripState = extras.getTripState(routeKey);
  if (!tripState.running) {
    return res.json({ success: true, accepted: false, reason: 'TRIP_NOT_RUNNING' });
  }
  if (!extras.isBoardedToday(roll, routeKey)) {
    throw new HttpError(403, 'Only boarded students can provide backup GPS telemetry');
  }

  const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : d);
  const lat = num(b.lat, -90, 90, null), lng = num(b.lng, -180, 180, null);
  if (lat === null || lng === null) throw new HttpError(400, 'lat/lng out of range');
  const accuracyM = num(b.accuracyM, 0, 10_000, null);
  if (accuracyM === null || accuracyM > 60) {
    return res.json({ success: true, accepted: false, reason: 'LOW_ACCURACY' });
  }

  const nowMs = Date.now();
  const prev = liveBus.get(routeKey);
  if (prev) {
    const km = haversineKm(prev, { lat, lng });
    const hrs = (nowMs - prev.updatedAt) / 3.6e6;
    if (km > 0.3 && (hrs <= 0 || km / hrs > 200)) {
      throw new HttpError(422, 'Position jump rejected');
    }
  }
  const lastDriverTs = routeLastDriverTs.get(routeKey) || (prev && !prev.isBackupGps ? prev.updatedAt : 0);
  if (lastDriverTs && nowMs - lastDriverTs <= STALE_AFTER_MS) {
    return res.json({ success: true, accepted: false, reason: 'DRIVER_GPS_ACTIVE' });
  }

  const speedKmh = num(b.speedKmh, 0, 140, 0);
  extras.recordTripSpeedSample(routeKey, speedKmh);
  updateStopGeofenceDwell(routeKey, lat, lng, nowMs, true);
  const latestState = extras.getTripState(routeKey);

  const t = {
    routeId: routeKey, lat, lng, speedKmh, heading: num(b.heading, 0, 360, prev?.heading ?? 0),
    currentStopIndex: num(b.currentStopIndex, 0, 200, prev?.currentStopIndex ?? 0),
    delayMinutes: prev?.delayMinutes ?? tripState.delayMinutes ?? 0,
    flyoverBypassActive: false, batteryPct: null, accuracyM, updatedAt: nowMs,
    reportedBy: 'CROWD_BACKUP', source: 'CROWD_BACKUP', isBackupGps: true,
    minSpeedKmh: latestState.minSpeedKmh, maxSpeedKmh: latestState.maxSpeedKmh,
    avgSpeedKmh: latestState.avgSpeedKmh, speedSampleCount: latestState.speedSampleCount,
  };
  liveBus.set(routeKey, t);
  broadcast('BUS_TELEMETRY', t, routeKey);
  res.json({ success: true, accepted: true, source: 'CROWD_BACKUP' });
});

app.get('/api/bus/telemetry/:routeId', requireAuth, apiLimiter, (req, res) => {
  const key = normalizeRoute(req.params.routeId);
  if (req.user.role !== 'ADMIN' && normalizeRoute(req.user.routeId) !== key) throw new HttpError(403, 'Not your route');
  const t = liveBus.get(key);
  if (!t) throw new HttpError(404, 'No live telemetry yet');
  const lastDriverTs = routeLastDriverTs.get(key) || (t.isBackupGps ? 0 : t.updatedAt);
  res.json({ success: true, telemetry: t, stale: Date.now() - lastDriverTs > STALE_AFTER_MS });
});

// EventSource cannot send headers, so exchange the bearer token for a 2-minute, stream-scoped ticket.
app.post('/api/bus/stream-ticket', requireAuth, apiLimiter, (req, res) => {
  const ticket = signToken(
    { sub: req.user.sub, role: req.user.role, routeId: req.user.routeId, jti: crypto.randomUUID() },
    { ttlSec: 120, scope: 'stream' }
  );
  res.json({ ticket });
});
app.get('/api/bus/live-stream', (req, res) => {
  const u = verifyToken(String(req.query.ticket ?? ''), { scope: 'stream' });
  if (!u) return res.status(401).end();
  if (!u.jti || usedStreamTickets.has(u.jti)) return res.status(401).end();
  usedStreamTickets.set(u.jti, Date.now() + 125_000);

  if (sseClients.size >= 1000 || [...sseClients].filter((c) => c.sub === u.sub).length >= 3) return res.status(429).end();
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  const clientRoute = u.role === 'ADMIN' ? null : (normalizeRoute(u.routeId) || '__UNASSIGNED__');
  const client = { res, sub: u.sub, role: u.role, routeKey: clientRoute };
  sseClients.add(client);
  for (const [k, t] of liveBus) {
    if (!client.routeKey || client.routeKey === k) {
      res.write(`data: ${JSON.stringify({ type: 'BUS_TELEMETRY', data: t })}\n\n`);
      if (staleFlag.has(k)) {
        res.write(`data: ${JSON.stringify({
          type: 'BUS_STALE',
          data: {
            routeId: k,
            lastSeen: routeLastDriverTs.get(k) || t.updatedAt,
            lastBatteryPct: t.batteryPct,
            lat: t.lat,
            lng: t.lng,
            crowdFailoverEligible: true,
          },
        })}\n\n`);
      }
    }
  }
  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { clearInterval(hb); sseClients.delete(client); } }, 15_000);
  req.on('close', () => { clearInterval(hb); sseClients.delete(client); });
});

// Dead-battery / dead-zone watchdog: no driver heartbeat for 90 s => tell clients & enable crowd failover.
setInterval(() => {
  const nowMs = Date.now();
  for (const [k, t] of liveBus) {
    const tripState = extras.getTripState(k);
    if (!tripState.running) continue;
    const lastDriverTs = routeLastDriverTs.get(k) || (t.isBackupGps ? 0 : t.updatedAt);
    if (nowMs - lastDriverTs > STALE_AFTER_MS && !staleFlag.has(k)) {
      staleFlag.add(k);
      broadcast('BUS_STALE', { routeId: k, lastSeen: lastDriverTs || t.updatedAt, lastBatteryPct: t.batteryPct, lat: t.lat, lng: t.lng, crowdFailoverEligible: true }, k);
      appendSheetRow('Alerts_Notifications', { Timestamp: now(), 'Alert ID': `STALE-${k}-${nowMs}`, Category: 'TELEMETRY', Title: 'Bus went silent', Message: `${k} last seen ${Math.round((nowMs - (lastDriverTs || t.updatedAt)) / 1000)}s ago, battery ${t.batteryPct ?? '?'}%`, 'Delivery Status': 'AUDIT' });
    }
  }
}, 30_000).unref();
setInterval(() => extras.pruneEvents(), 6 * 3600e3).unref();
setInterval(() => {
  if (isTursoConfigured()) {
    void uploadSqliteSnapshotToTurso(db, DB_FILE_PATH);
  }
}, 60_000).unref();

/* ---------------- applications (persisted; students see only their own) ---------------- */
const APP_TYPES = new Set(['ROUTE_CHANGE', 'STOP_CHANGE', 'EXAM_SHUTTLE', 'GENERAL_REQUEST']);
app.post('/api/applications', requireRole('STUDENT'), apiLimiter, (req, res) => {
  const b = req.body ?? {};
  const requestType = APP_TYPES.has(b.requestType) ? b.requestType : 'GENERAL_REQUEST';
  const proofUrl = typeof b.proofUrl === 'string' && /^https:\/\//.test(b.proofUrl) ? b.proofUrl.slice(0, 500) : '';
  const id = `APP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  extras.saveApplication({ id, roll: req.user.sub, name: req.user.name, requestType, title: str(b.title ?? 'Transit Service Request', 120, 'title'),
    description: String(b.description ?? '').slice(0, 1000), proofUrl, requestedValue: String(b.requestedValue ?? '').slice(0, 200) });
  res.status(201).json({ success: true, application: extras.getApplication(id) });
});
app.get('/api/applications', requireRole('STUDENT', 'ADMIN'), apiLimiter, (req, res) =>
  res.json({ success: true, applications: extras.listApplications(req.user.role === 'ADMIN' ? null : req.user.sub) }));
app.post('/api/applications/:id/scrutiny', requireRole('ADMIN'), (req, res) => {
  if (!extras.getApplication(req.params.id)) throw new HttpError(404, 'Application not found');
  extras.reviewApplication(req.params.id, req.body?.status === 'APPROVED' ? 'APPROVED' : 'REJECTED', String(req.body?.adminNote ?? '').slice(0, 500), req.user.name);
  res.json({ success: true, application: extras.getApplication(req.params.id) });
});

/* ---------------- parent alerts via Telegram (templated server-side, chat id from DB) ---------------- */
const ALERTS = {
  PRE_ARRIVAL_10M: 'The bus is about 10 minutes from the pickup stop.',
  BOARDED: 'Has boarded the bus.',
  BOARDED_CONFIRMED: 'Has boarded the bus.',
  ARRIVED_CAMPUS: 'Has arrived at campus.',
  DELAY: 'The bus is running late.',
  BREAKDOWN: 'The bus has broken down; a replacement is being arranged.',
  OVERSLEEP_MISSED_STOP: 'May have missed their stop; the driver has been notified.',
  EARLY_EXIT: 'Has deboarded early at an unscheduled transit stop.',
  EMERGENCY: 'An emergency was reported on the bus. The transport office is responding.',
};
const STUDENT_ALERTS = new Set(['OVERSLEEP_MISSED_STOP', 'EARLY_EXIT']);

app.post('/api/alerts/notify-parent', requireRole('STUDENT', 'DRIVER', 'ADMIN'), alertLimiter, async (req, res) => {
  const category = String(req.body?.category ?? '');
  if (!Object.hasOwn(ALERTS, category)) throw new HttpError(400, 'Unknown alert category');
  const roll = req.user.role === 'STUDENT' ? req.user.sub : str(req.body?.studentRoll, 20, 'studentRoll').toUpperCase();
  if (req.user.role === 'STUDENT' && !STUDENT_ALERTS.has(category)) throw new HttpError(403, 'Not allowed');
  const s = extras.getStudentRow(roll);
  if (!s) throw new HttpError(404, 'Student not found');
  if (req.user.role === 'DRIVER' && normalizeRoute(s.route_id) !== normalizeRoute(req.user.routeId)) throw new HttpError(403, 'Student is not on your bus');
  const note = req.user.role === 'STUDENT' ? '' : String(req.body?.note ?? '').slice(0, 200);
  const html = `<b>🚌 Sreenidhi Express · Safety Alert</b>\n\n<b>Student:</b> ${escapeHtml(s.name)} (${escapeHtml(s.roll_number)})\n${escapeHtml(ALERTS[category])}` + (note ? `\n\n<i>${escapeHtml(note)}</i>` : '');
  const tg = await sendTelegramAlert(s.telegram_chat_id, html);
  appendSheetRow('Parent_Alerts_Log', {
    Timestamp: now(), 'Alert ID': `ALERT-${Date.now()}`, 'Recipient Name': s.parent_name, 'Recipient Phone': s.parent_phone,
    Category: category, Title: category, Message: ALERTS[category], 'Delivery Status': tg.mode === 'LIVE_DELIVERED' ? 'DELIVERED_TELEGRAM' : tg.mode,
  });

  // Notify driver cabin immediately for critical anomalies (oversleep, early exit, emergency)
  const normStudentRoute = normalizeRoute(s.route_id);
  if (['OVERSLEEP_MISSED_STOP', 'EARLY_EXIT', 'EMERGENCY'].includes(category)) {
    broadcast('STUDENT_SAFETY_ALERT', {
      routeId: normStudentRoute,
      rollNumber: s.roll_number,
      studentName: s.name,
      category,
      message: ALERTS[category],
      timestamp: Date.now(),
    }, normStudentRoute);
    extras.createIncident(
      'SAFETY_ANOMALY',
      s.name,
      normStudentRoute,
      `Safety Alert: ${category} for ${s.name} (${s.roll_number})`
    );
  }

  // Record in-app & WhatsApp mobile notification for parents
  const alertTitle = category.replace(/_/g, ' ');
  const alertMsg = ALERTS[category] + (note ? ` - ${note}` : '');
  try {
    extras.logNotification({
      ts: Date.now(),
      recipient_type: 'PARENT',
      roll_number: s.roll_number,
      phone_number: s.parent_phone,
      category,
      title: alertTitle,
      message: alertMsg,
      channel: 'APP_AND_WHATSAPP',
      status: 'DELIVERED',
    });
  } catch (err) {
    console.error('[notify-parent] Failed to record mobile notification:', err);
  }
  broadcast('PARENT_ALERT', { studentRoll: s.roll_number, category, title: alertTitle, message: alertMsg }, normalizeRoute(s.route_id));
  void sendWebPush({
    roll: s.roll_number,
    userType: 'PARENT',
    title: `Sreenidhi Express: ${alertTitle}`,
    body: alertMsg,
    url: '/'
  });

  const httpStatus = (tg.mode === 'API_ERROR' || tg.mode === 'NETWORK_ERROR') ? 502 : 200;
  res.status(httpStatus).json({ success: tg.success, delivered: tg.mode === 'LIVE_DELIVERED', mode: tg.mode });
});

app.post('/api/notifications/parent-test', requireRole('PARENT', 'STUDENT', 'ADMIN'), alertLimiter, (req, res) => {
  let roll = '';
  if (req.user.role === 'ADMIN' && req.body?.rollNumber) {
    roll = str(req.body.rollNumber, 20, 'rollNumber').toUpperCase();
  } else {
    roll = resolveStudentRoll(req.user);
  }
  const s = extras.getStudentRow(roll);
  if (!s) throw new HttpError(404, 'Student not found');
  const cleanPhone = String(s.parent_phone || '').replace(/\D/g, '').slice(-10);
  const message = `Sreenidhi Express Transport Alert: Live bus tracking and arrival updates for student ${s.name} (${s.roll_number}) on ${s.route_id}. View status: ${process.env.APP_URL || 'http://localhost:3001'}`;
  const notifId = extras.logNotification({
    ts: Date.now(),
    recipient_type: 'PARENT',
    roll_number: s.roll_number,
    phone_number: s.parent_phone,
    category: 'PARENT_NOTIFICATION',
    title: 'Parent Transport Alert',
    message,
    status: 'DELIVERED',
    channel: 'APP_AND_WHATSAPP',
  });
  const whatsappUrl = cleanPhone ? `https://wa.me/91${cleanPhone}?text=${encodeURIComponent(message)}` : null;
  const notification = {
    id: notifId,
    ts: Date.now(),
    recipient_type: 'PARENT',
    roll_number: s.roll_number,
    phone_number: s.parent_phone,
    category: 'PARENT_NOTIFICATION',
    title: 'Parent Transport Alert',
    message,
    status: 'DELIVERED',
    channel: 'APP_AND_WHATSAPP',
  };
  res.json({ success: true, notification, whatsappUrl });
});

app.post('/api/students/me/parent-link-code', requireAuth, requireRole('STUDENT', 'PARENT'), alertLimiter, (req, res) => {
  const targetRoll = resolveStudentRoll(req.user);
  if (!targetRoll) throw new HttpError(400, 'Student roll required');
  const code = extras.createLinkCode(targetRoll);
  const bot = process.env.TELEGRAM_BOT_USERNAME || 'SreenidhiTransitBot';
  res.json({ code, expiresInHours: 24, deepLink: `https://t.me/${bot}?start=${code}` });
});
// Register once:  curl "https://api.telegram.org/bot$TOKEN/setWebhook" -d url=https://YOUR_HOST/api/telegram/webhook -d secret_token=$TELEGRAM_WEBHOOK_SECRET
app.post('/api/telegram/webhook', async (req, res) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  const got = String(req.headers['x-telegram-bot-api-secret-token'] ?? '');
  if (!secret || got.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(secret))) return res.status(401).end();
  const msg = req.body?.message;
  const m = /^\/start\s+([A-Fa-f0-9]{10})$/.exec(msg?.text ?? '');
  if (m && msg.chat?.id) {
    const roll = extras.consumeLinkCode(m[1], msg.chat.id);
    await sendTelegramAlert(String(msg.chat.id), roll ? '✅ Linked. You will now receive safety alerts for your ward.' : '⚠️ That link code is invalid or expired. Ask your ward to generate a new one in the app.');
  }
  res.json({ ok: true });
});

function formatIstDateTime(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
  if (Number.isNaN(d.getTime())) return '';
  return d
    .toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    })
    .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
}

function formatIstTimeOnly(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
  if (Number.isNaN(d.getTime())) return '';
  return d
    .toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    })
    .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
}

function getIstDateKey(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function formatDwellDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  if (mins <= 0) return `${rem}s`;
  return `${mins}m ${rem}s`;
}

function resolveScheduledStopInfo(routeId, stopId, arrivedAtIso) {
  const normRoute = normalizeRoute(routeId);
  const stops = ROUTE_TOPOLOGY[normRoute]?.stops || [];
  const targetId = String(stopId || '').trim().toLowerCase();
  const stop = stops.find((s) => String(s.id || '').toLowerCase() === targetId);
  if (!stop) return { scheduledTime: null, delayMinutes: null };

  const arrivedDate = arrivedAtIso ? new Date(String(arrivedAtIso)) : null;
  if (!arrivedDate || Number.isNaN(arrivedDate.getTime())) {
    return { scheduledTime: null, delayMinutes: null };
  }

  const istDate = new Date(arrivedDate.getTime() + 5.5 * 3600 * 1000);
  const istHour = istDate.getUTCHours();
  const istMin = istDate.getUTCMinutes();
  const actualMinutesOfDay = istHour * 60 + istMin;

  const scheduledStr = istHour < 12 ? stop.scheduledMorningTime : stop.scheduledEveningTime;
  if (typeof scheduledStr !== 'string') {
    return { scheduledTime: null, delayMinutes: null };
  }
  const match = scheduledStr.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) {
    return { scheduledTime: scheduledStr, delayMinutes: null };
  }
  let schedH = Number(match[1]);
  const schedM = Number(match[2]);
  const meridiem = (match[3] || '').toUpperCase();
  if (meridiem === 'PM' && schedH < 12) schedH += 12;
  if (meridiem === 'AM' && schedH === 12) schedH = 0;
  if (!Number.isFinite(schedH) || !Number.isFinite(schedM)) {
    return { scheduledTime: scheduledStr, delayMinutes: null };
  }
  const scheduledMinutesOfDay = schedH * 60 + schedM;
  return {
    scheduledTime: scheduledStr,
    delayMinutes: Math.round(actualMinutesOfDay - scheduledMinutesOfDay),
  };
}

function buildDriverUtilityReport(routeFilterRaw = null, dateFilterRaw = null, limitRaw = 200, maxCap = 500) {
  const routeId = routeFilterRaw ? normalizeRoute(String(routeFilterRaw)) : null;
  const dateFilter =
    typeof dateFilterRaw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateFilterRaw.trim())
      ? dateFilterRaw.trim()
      : null;
  const limit = Math.max(1, Math.min(maxCap, Math.round(Number(limitRaw) || 200)));
  const fetchLimit = dateFilter ? Math.max(limit, maxCap) : limit;

  let rawLogs = extras.getDriverUtilityLogs(routeId, fetchLimit, maxCap);
  if (dateFilter) {
    rawLogs = rawLogs.filter((r) => getIstDateKey(r.arrived_at || r.recorded_at) === dateFilter);
  }
  rawLogs = rawLogs.slice(0, limit);

  const logs = rawLogs.map((r) => {
    const { scheduledTime, delayMinutes } = resolveScheduledStopInfo(r.route_id, r.stop_id, r.arrived_at);
    return {
      ...r,
      arrived_at_ist: formatIstDateTime(r.arrived_at),
      arrived_time_ist: formatIstTimeOnly(r.arrived_at),
      departed_at_ist: formatIstDateTime(r.departed_at),
      departed_time_ist: formatIstTimeOnly(r.departed_at),
      date_ist: getIstDateKey(r.arrived_at || r.recorded_at),
      dwell_formatted: formatDwellDuration(r.dwell_sec),
      scheduled_time: scheduledTime,
      delay_minutes: delayMinutes,
    };
  });

  const rawTrips = routeId
    ? db.prepare('SELECT route_id, started_at, running, headcount, min_speed_kmh, max_speed_kmh, avg_speed_kmh, speed_sample_count FROM trip_states WHERE route_id = ?').all(routeId)
    : db.prepare('SELECT route_id, started_at, running, headcount, min_speed_kmh, max_speed_kmh, avg_speed_kmh, speed_sample_count FROM trip_states ORDER BY route_id ASC').all();
  const filteredTrips = (dateFilter
    ? rawTrips.filter((t) => t.started_at && getIstDateKey(t.started_at) === dateFilter)
    : rawTrips.filter((t) => Boolean(t.started_at)));
  const tripStarts = filteredTrips.map((t) => ({
    ...t,
    started_at_ist: formatIstDateTime(t.started_at),
    minSpeedKmh: t.min_speed_kmh != null ? Number(t.min_speed_kmh) : null,
    maxSpeedKmh: t.max_speed_kmh != null ? Number(t.max_speed_kmh) : null,
    avgSpeedKmh: t.avg_speed_kmh != null ? Number(t.avg_speed_kmh) : null,
    speedSampleCount: Number(t.speed_sample_count || 0),
  }));

  let minSpeedKmh = null;
  let maxSpeedKmh = null;
  let speedSumWeighted = 0;
  let speedSampleCount = 0;
  for (const t of filteredTrips) {
    const cnt = Number(t.speed_sample_count || 0);
    if (cnt > 0 && t.min_speed_kmh != null && t.max_speed_kmh != null && t.avg_speed_kmh != null) {
      minSpeedKmh = minSpeedKmh === null ? Number(t.min_speed_kmh) : Math.min(minSpeedKmh, Number(t.min_speed_kmh));
      maxSpeedKmh = maxSpeedKmh === null ? Number(t.max_speed_kmh) : Math.max(maxSpeedKmh, Number(t.max_speed_kmh));
      speedSumWeighted += Number(t.avg_speed_kmh) * cnt;
      speedSampleCount += cnt;
    }
  }
  const avgSpeedKmh = speedSampleCount > 0 ? Number((speedSumWeighted / speedSampleCount).toFixed(1)) : null;

  const totalStopsLogged = logs.length;
  let totalDwellSec = 0;
  let maxDwellSec = 0;
  let longestStopName = null;
  let tooShortCount = 0;
  let tooLongCount = 0;

  for (const row of logs) {
    const sec = Number(row.dwell_sec) || 0;
    totalDwellSec += sec;
    if (sec >= maxDwellSec && totalStopsLogged > 0) {
      if (sec > maxDwellSec || longestStopName === null) {
        maxDwellSec = sec;
        longestStopName = row.stop_name || null;
      }
    }
    if (row.flag === 'TOO_SHORT') tooShortCount += 1;
    if (row.flag === 'TOO_LONG') tooLongCount += 1;
  }

  const avgDwellSec = totalStopsLogged > 0 ? Math.round(totalDwellSec / totalStopsLogged) : 0;
  const summary = {
    totalStopsLogged,
    avgDwellSec,
    avgDwellFormatted: formatDwellDuration(avgDwellSec),
    maxDwellSec,
    longestStopName,
    tooShortCount,
    tooLongCount,
    minSpeedKmh: minSpeedKmh !== null ? Number(minSpeedKmh.toFixed(1)) : null,
    maxSpeedKmh: maxSpeedKmh !== null ? Number(maxSpeedKmh.toFixed(1)) : null,
    avgSpeedKmh,
    speedSampleCount,
  };

  return { logs, tripStarts, summary };
}

/* ---------------- Trip State Machine & Driver Quick Delay ---------------- */
function getTodayStr() {
  // Explicit Asia/Kolkata date policy (UTC + 5:30)
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  return istNow.toISOString().slice(0, 10);
}

function getTomorrowStr() {
  // Explicit Asia/Kolkata date policy (UTC + 5:30)
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  istNow.setUTCDate(istNow.getUTCDate() + 1);
  return istNow.toISOString().slice(0, 10);
}

function toCsvString(headers, rows) {
  const esc = (v) => {
    let s = String(v ?? '');
    // Neutralize spreadsheet formula injection characters (=, +, -, @, tabs)
    if (/^[=+\-@\t\r]/.test(s)) {
      s = "'" + s;
    }
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\r\n') + '\r\n';
}

app.post('/api/bus/trip', requireRole('DRIVER', 'ADMIN'), driverBroadcastLimiter, (req, res) => {
  const rId = req.user.role === 'ADMIN' && req.body?.routeId 
    ? normalizeRoute(req.body.routeId) 
    : normalizeRoute(req.user.routeId || 'route-51');
  const running = Boolean(req.body?.running);
  const st = extras.getTripState(rId);
  if (Boolean(st.running) === running) {
    return res.json({
      success: true,
      running: Boolean(st.running),
      routeId: rId,
      startedAt: st.startedAt,
      headcount: st.headcount,
      idempotent: true,
    });
  }
  const updatedDelay = running ? st.delayMinutes : 0;
  const isEndingActiveTrip = Boolean(st.running && !running);
  const startedAtIso = running && !st.running ? new Date().toISOString() : undefined;
  if (isEndingActiveTrip) {
    closeActiveStopVisit(rId);
    extras.closeTripBoarding(rId);
  }
  if (!running) {
    liveBus.delete(rId);
    staleFlag.delete(rId);
    routeLastDriverTs.delete(rId);
    extras.clearStopTimer(rId);
    broadcast('STOP_TIMER_CLEARED', { routeId: rId }, rId);
  }
  const nextHeadcount = isEndingActiveTrip ? 0 : st.headcount;
  const updatedState = extras.setTripState(rId, running, updatedDelay, nextHeadcount, startedAtIso);
  if (running && !st.running) {
    const istStart = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
    appendSheetRow('Driver_Trip_Logs', {
      Timestamp: now(),
      'Route ID': rId,
      'Driver Name': req.user.name || `Driver (${rId})`,
      Direction: 'TRIP_START',
      Notes: `Started at ${istStart} IST (${startedAtIso})`,
    });
  }
  const istHour = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  const isEvening = istHour >= 12;
  const routeStops = getRouteStops(rId);
  const firstStopName = routeStops[0]?.name || 'Starting Stop';
  const lastStopName = routeStops[routeStops.length - 1]?.name || 'Destination';
  const originName = isEvening ? lastStopName : firstStopName;
  const destName = isEvening ? firstStopName : lastStopName;
  const routeLabel = rId.replace('route-', 'Route ');

  const msg = running
    ? `Bus trip for ${routeLabel} has departed ${originName} toward ${destName}.`
    : `Bus trip for ${routeLabel} completed at ${destName}.`;
  extras.createAnnouncement(rId, msg);
  extras.logNotification({
    recipient_type: 'ALL',
    route_id: rId,
    category: running ? 'TRIP_STARTED' : 'CAMPUS_ARRIVED',
    title: running ? `🚀 Trip Started: ${routeLabel} En Route` : `🏁 Trip Completed: Arrived at ${destName}`,
    message: running
      ? `${routeLabel} bus has departed ${originName} toward ${destName}. Live GPS tracking is active.`
      : `${routeLabel} bus has safely completed its trip and arrived at ${destName}.`,
    channel: 'IN_APP_SMS',
    status: 'DELIVERED'
  });
  const pushTitle = running ? `🚀 Trip Started: ${routeLabel}` : `🏁 Trip Ended: ${routeLabel}`;
  const pushBody = running
    ? `${routeLabel} departed ${originName} toward ${destName}. Live tracking is active.`
    : `${routeLabel} arrived at ${destName}.`;
  void sendWebPush({ routeId: rId, userType: 'STUDENT', title: pushTitle, body: pushBody, url: '/' });
  void sendWebPush({ routeId: rId, userType: 'PARENT', title: pushTitle, body: pushBody, url: '/' });
  broadcast('BUS_TRIP', { routeId: rId, running, delayMinutes: updatedDelay, startedAt: updatedState.startedAt, headcount: updatedState.headcount }, rId);
  broadcastTripHeadcountUpdate(rId);
  res.json({ success: true, running, routeId: rId, startedAt: updatedState.startedAt, headcount: updatedState.headcount });
});

app.post('/api/bus/headcount', requireRole('DRIVER', 'ADMIN'), (req, res) => {
  const rId = req.user.role === 'ADMIN' && req.body?.routeId
    ? normalizeRoute(req.body.routeId)
    : normalizeRoute(req.user.routeId || 'route-51');
  const st = extras.getTripState(rId);
  let targetHeadcount = st.headcount;
  if (req.body?.headcount !== undefined && Number.isFinite(Number(req.body.headcount))) {
    targetHeadcount = Math.round(Number(req.body.headcount));
  } else if (req.body?.delta !== undefined && Number.isFinite(Number(req.body.delta))) {
    targetHeadcount = st.headcount + Math.round(Number(req.body.delta));
  } else {
    throw new HttpError(400, 'Provide headcount or delta');
  }
  const clampedHeadcount = Math.max(0, Math.min(120, targetHeadcount));
  const updatedState = extras.setTripState(rId, st.running, st.delayMinutes, clampedHeadcount);
  broadcastTripHeadcountUpdate(rId);
  res.json({ success: true, routeId: rId, headcount: updatedState.headcount, running: updatedState.running });
});

app.post('/api/bus/stop-dwell', requireRole('DRIVER'), telemetryLimiter, (req, res) => {
  const b = req.body ?? {};
  const stopId = str(b.stopId, 80, 'stopId');
  const stopName = str(b.stopName, 120, 'stopName');
  const arrivedAt = str(b.arrivedAt, 64, 'arrivedAt');
  const departedAt = str(b.departedAt, 64, 'departedAt');
  const dwellSec = Number(b.dwellSec);
  if (!Number.isFinite(dwellSec) || dwellSec < 0 || dwellSec > 3600) {
    throw new HttpError(400, 'dwellSec must be a finite number between 0 and 3600');
  }
  const routeKey = normalizeRoute(req.user.routeId || 'route-51');
  if (extras.hasRecentStopDwell(routeKey, stopId, 30_000)) {
    return res.json({ success: true, deduplicated: true, dwellSec: Math.round(dwellSec) });
  }
  const saved = extras.recordStopDwell(routeKey, stopId, stopName, arrivedAt, departedAt, dwellSec);
  const logPayload = {
    routeId: routeKey,
    stopId,
    stopName,
    arrivedAt,
    departedAt,
    dwellSec: saved.dwellSec,
    flag: saved.flag,
  };
  broadcast('STOP_DWELL_RECORDED', logPayload, routeKey);
  broadcast('STOP_LOG_UPDATED', logPayload, routeKey);
  res.json({ success: true, flag: saved.flag, dwellSec: saved.dwellSec });
});

app.post('/api/bus/delay', requireRole('DRIVER', 'ADMIN'), driverBroadcastLimiter, (req, res) => {
  const rId = req.user.role === 'ADMIN' && req.body?.routeId 
    ? normalizeRoute(req.body.routeId) 
    : normalizeRoute(req.user.routeId || 'route-51');
  const delayMinutes = Math.max(0, Math.min(120, Number(req.body?.delayMinutes) || 0));
  const st = extras.getTripState(rId);
  extras.setTripState(rId, st.running, delayMinutes, st.headcount);
  broadcastTripHeadcountUpdate(rId);
  if (delayMinutes > 0) {
    const routeLabel = rId.replace('route-', 'Route ');
    const msg = `Traffic Delay Notice: ${routeLabel} is running +${delayMinutes} minutes behind schedule due to traffic congestion.`;
    extras.createAnnouncement(rId, msg);
    extras.logNotification({
      recipient_type: 'ALL',
      route_id: rId,
      category: 'DELAY',
      title: `⚠️ Traffic Delay: +${delayMinutes}m`,
      message: `${routeLabel} is running +${delayMinutes} minutes behind schedule along the corridor. Live countdown ETA updated.`,
      channel: 'IN_APP_SMS',
      status: 'DELIVERED'
    });
    void sendWebPush({
      routeId: rId,
      title: `⚠️ Traffic Delay: +${delayMinutes}m`,
      body: `${routeLabel} is running +${delayMinutes}m behind schedule.`,
      url: '/'
    });
  }
  broadcast('BUS_DELAY', { routeId: rId, delayMinutes }, rId);
  res.json({ success: true, delayMinutes, routeId: rId });
});

app.post('/api/driver/board-stop', requireRole('DRIVER'), (req, res) => {
  const rId = normalizeRoute(req.user.routeId || 'route-51');
  const stopName = str(req.body?.stopName || 'Current Stop', 80, 'stopName');
  const studentsList = Array.isArray(req.body?.students) ? req.body.students.slice(0, 120) : [];
  const result = extras.tx(() => {
    const accepted = [];
    let skippedCount = 0;
    if (studentsList.length > 0) {
      for (const stu of studentsList) {
        if (!stu || typeof stu !== 'object') {
          skippedCount += 1;
          continue;
        }
        const roll = String(stu.rollNumber || '').trim().toUpperCase();
        if (!roll) {
          skippedCount += 1;
          continue;
        }
        const sRow = extras.getStudentRow(roll);
        if (!sRow || normalizeRoute(sRow.route_id) !== rId || !sameStopForRoute(rId, sRow.pickup_stop, stopName, { allowCampus: true })) {
          skippedCount += 1;
          continue; // reject invalid, wrong-route, or mismatched-stop roll numbers
        }
        if (extras.isBoardedToday(roll, rId)) {
          skippedCount += 1;
          continue; // idempotent: already boarded today on this route
        }
        appendSheetRow('Boarding_Attendance', {
          Timestamp: now(),
          'Roll Number': roll,
          'Student Name': sRow.name,
          'Route ID': rId,
          'Stop Name': stopName,
          'Event Type': 'BOARDED_DRIVER_CONFIRMED',
          'Check-In Method': 'DRIVER_CABIN_ROSTER',
          Notes: `Driver checked-in ${sRow.name} (${roll}) at ${stopName}`,
        });
        accepted.push({ roll, name: sRow.name });
      }
    } else {
      const count = Math.max(0, Math.min(120, Math.round(Number(req.body?.count) || 0)));
      if (count === 0) {
        return { earlyZero: true, headcount: extras.getTripState(rId).headcount, skippedCount: 0 };
      }
      appendSheetRow('Boarding_Attendance', {
        Timestamp: now(), 'Roll Number': `BATCH-${Date.now()}`, 'Student Name': `Batch Boarding (${count} riders)`,
        'Route ID': rId, 'Stop Name': stopName,
        'Event Type': 'BATCH_BOARDED', 'Check-In Method': 'DRIVER_CABIN_STEPPER',
        Notes: `Driver checked-in ${count} passengers at ${stopName}`,
      });
      for (let i = 0; i < count; i++) accepted.push({ roll: null, name: null });
    }
    if (accepted.length === 0) {
      return { earlyZero: true, headcount: extras.getTripState(rId).headcount, skippedCount };
    }
    const count = accepted.length;
    const st = extras.getTripState(rId);
    const newHeadcount = Math.min(120, (st.headcount || 0) + count);
    extras.setTripState(rId, st.running, st.delayMinutes, newHeadcount);
    return { earlyZero: false, accepted, count, newHeadcount, skippedCount };
  });
  if (result.earlyZero) {
    return res.json({
      success: true,
      updated: false,
      routeId: rId,
      headcount: result.headcount,
      boardedRollNumbers: [],
      skippedCount: result.skippedCount || 0,
    });
  }
  const { accepted, count, newHeadcount, skippedCount } = result;
  invalidateExcelExportCache();
  for (const item of accepted) {
    if (item.roll) {
      broadcast('STUDENT_BOARDED', {
        rollNumber: item.roll,
        studentName: item.name,
        routeId: rId,
        stopName,
        method: 'DRIVER_CABIN_ROSTER',
        timestamp: Date.now(),
      }, rId);
      void sendWebPush({
        roll: item.roll,
        userType: 'PARENT',
        title: 'Ward Boarded Bus',
        body: `Your ward ${item.name} (${item.roll}) boarded ${rId.replace('route-', 'Route ')} at ${stopName}.`,
        url: '/',
      });
    }
  }
  if (extras.clearStopTimerIfNoPending(rId, stopName)) {
    broadcast('STOP_TIMER_CLEARED', { routeId: rId, stopName }, rId);
  }
  broadcast('STOP_BOARDED', { routeId: rId, stopName, count, headcount: newHeadcount }, rId);
  broadcastTripHeadcountUpdate(rId);
  res.json({
    success: true,
    updated: true,
    routeId: rId,
    headcount: newHeadcount,
    boardedRollNumbers: accepted.map((s) => s.roll).filter(Boolean),
    skippedCount,
  });
});

/* ---------------- Shared Real-Time Stop Countdown Timers & Live Opt-Outs (Durable SQLite) ---------------- */
app.post('/api/trips/timer', requireRole('DRIVER'), (req, res) => {
  const rId = normalizeRoute(req.user.routeId || 'route-51');
  const stopName = str(req.body?.stopName || 'Stop', 80, 'stopName');
  const durationSeconds = Math.max(10, Math.min(300, Number(req.body?.durationSeconds) || 120));
  const timer = extras.setStopTimer(rId, stopName, durationSeconds);
  broadcast('STOP_TIMER_STARTED', { routeId: rId, stopName, durationSeconds, startedAt: timer.startedAt }, rId);
  res.json({ success: true, routeId: rId, stopName, durationSeconds, startedAt: timer.startedAt });
});

app.post('/api/trips/clear-timer', requireRole('DRIVER'), (req, res) => {
  const rId = normalizeRoute(req.user.routeId || 'route-51');
  extras.clearStopTimer(rId);
  broadcast('STOP_TIMER_CLEARED', { routeId: rId }, rId);
  res.json({ success: true, routeId: rId });
});

app.get('/api/trips/timer/:routeId', requireAuth, (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  if (req.user.role !== 'ADMIN' && normalizeRoute(rId) !== normalizeRoute(req.user.routeId)) {
    throw new HttpError(403, 'Forbidden: You can only view stop timers for your assigned route');
  }
  const timer = extras.getStopTimer(rId);
  if (!timer) return res.json({ success: true, active: false });
  // A route may have many stops. Students and parents should see the timer
  // only when the bus is at their own pickup stop.
  if (req.user.role === 'STUDENT' || req.user.role === 'PARENT') {
    const roll = req.user.role === 'PARENT' ? req.user.wardRoll : req.user.sub;
    const student = extras.getStudentRow(roll);
    if (!student || !sameStopForRoute(rId, student.pickup_stop, timer.stopName)) {
      return res.json({ success: true, active: false });
    }
  }
  res.json({ success: true, active: true, stopName: timer.stopName, remainingSeconds: timer.remainingSeconds, startedAt: timer.startedAt });
});

app.post('/api/trips/opt-out', requireRole('STUDENT', 'DRIVER'), (req, res) => {
  const note = str(req.body?.note || 'Skipping stop today', 200, 'note');
  const isDriver = req.user.role === 'DRIVER';
  const targetRoll = isDriver
    ? str(req.body?.rollNumber, 24, 'rollNumber').trim().toUpperCase()
    : req.user.sub;
  const s = extras.getStudentRow(targetRoll);
  if (!s) throw new HttpError(404, 'Student not found');
  const rId = normalizeRoute(s.route_id);
  if (isDriver && rId !== normalizeRoute(req.user.routeId)) {
    return res.status(403).json({ success: false, error: 'Drivers can only opt out students on their assigned route.' });
  }
  if (extras.isBoardedToday(targetRoll, rId)) {
    return res.status(409).json({
      success: false,
      error: isDriver ? 'Student has already boarded this trip today.' : 'You have already boarded this trip today.',
    });
  }
  if (extras.isOptedOutToday(targetRoll, rId)) {
    return res.json({ success: true, duplicate: true, rollNumber: targetRoll, routeId: rId, note });
  }
  const studentDisplay = s.name || (isDriver ? 'Student' : req.user.name || 'Student');
  appendSheetRow('Boarding_Attendance', {
    Timestamp: now(),
    'Roll Number': targetRoll,
    'Student Name': studentDisplay,
    'Route ID': rId,
    'Stop Name': s?.pickup_stop || 'Stop',
    'Event Type': 'NOT_COMING_OPT_OUT',
    'Check-In Method': isDriver ? 'DRIVER_CONSOLE_SKIP' : 'STUDENT_PORTAL_TAP',
    Notes: note,
  });
  broadcast('STUDENT_OPT_OUT', {
    rollNumber: targetRoll,
    studentName: studentDisplay,
    routeId: rId,
    stopName: s?.pickup_stop,
    note,
    timestamp: Date.now(),
  }, rId);
  if (extras.clearStopTimerIfNoPending(rId, s.pickup_stop)) {
    broadcast('STOP_TIMER_CLEARED', { routeId: rId, stopName: s.pickup_stop }, rId);
  }
  broadcastTripHeadcountUpdate(rId);
  res.json({ success: true, rollNumber: targetRoll, routeId: rId, note });
});

app.post('/api/trips/undo-opt-out', requireRole('STUDENT', 'DRIVER'), (req, res) => {
  const isDriver = req.user.role === 'DRIVER';
  const targetRoll = isDriver
    ? str(req.body?.rollNumber, 24, 'rollNumber').trim().toUpperCase()
    : req.user.sub;
  const s = extras.getStudentRow(targetRoll);
  if (!s) throw new HttpError(404, 'Student not found');
  const rId = normalizeRoute(s.route_id);
  if (isDriver && rId !== normalizeRoute(req.user.routeId)) {
    return res.status(403).json({ success: false, error: 'Drivers can only undo opt-outs for students on their assigned route.' });
  }
  const undone = extras.undoOptOutToday(targetRoll, rId);
  broadcast('STUDENT_OPT_OUT_UNDO', {
    rollNumber: targetRoll,
    studentName: s.name || targetRoll,
    routeId: rId,
    stopName: s.pickup_stop,
    timestamp: Date.now(),
  }, rId);
  broadcastTripHeadcountUpdate(rId);
  res.json({ success: true, undone, rollNumber: targetRoll, routeId: rId });
});

app.get('/api/bus/state/:routeId', requireAuth, (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  if (req.user.role !== 'ADMIN' && normalizeRoute(rId) !== normalizeRoute(req.user.routeId)) {
    throw new HttpError(403, 'Forbidden: You can only view bus state for your assigned route');
  }
  const st = extras.getTripState(rId);
  const tomorrow = getTomorrowStr();
  const plan = extras.computeRouteOptimization(rId, tomorrow, { persist: false });
  if (!plan) throw new HttpError(404, 'Unknown route');
  const liveTelemetry = liveBus.get(rId) || null;
  res.json({
    success: true,
    ...st,
    assignedCount: plan.totalRouteStudents,
    absentTomorrowCount: plan.absentRouteStudents,
    expectedTomorrow: plan.expectedRouteStudents,
    skippedClusterIds: plan.skippedClusterIds,
    hasRosterData: plan.totalRouteStudents > 0,
    routePlan: plan,
    telemetrySource: liveTelemetry?.source || null,
    isBackupGps: Boolean(liveTelemetry?.isBackupGps),
    driverName: extras.getRouteDriverName(rId) || null,
  });
});

app.post('/api/admin/routes/:routeId/driver', requireRole('ADMIN'), apiLimiter, (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  const driverName = str(req.body?.driverName, 80, 'driverName');
  const updated = extras.setRouteDriverName(rId, driverName);
  if (!updated) throw new HttpError(404, 'Unknown route');
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 250);
  broadcast('DRIVER_SWAPPED', { routeId: rId, driverName: updated.driverName, timestamp: Date.now() }, rId);
  res.json({ success: true, ...updated });
});

app.post('/api/admin/routes/:routeId/driver-pin', requireRole('ADMIN'), apiLimiter, async (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  if (!ROUTE_TOPOLOGY[rId]) throw new HttpError(404, 'Unknown route');
  const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
  if (!/^\d{6,12}$/.test(newPin)) {
    throw new HttpError(400, 'New driver PIN must be 6 to 12 digits');
  }
  const hashed = await hashPassword(newPin);
  extras.setDriverPinHash(rId, hashed);
  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(),
    'Alert ID': `DRV-PIN-${Date.now()}`,
    'Recipient Name': rId,
    Category: 'SECURITY',
    Title: 'Driver PIN updated by Admin',
    Message: `${req.user.sub} updated driver PIN for ${rId}`,
    'Delivery Status': 'AUDIT',
  });
  void flushTursoSnapshotNow(db, DB_FILE_PATH);
  res.json({ success: true, routeId: rId });
});

/* ---------------- Strict Dynamic Route Optimization & Absences ---------------- */
const _rawCutoff = Number(process.env.ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN);
const ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN =
  process.env.ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN !== undefined && Number.isFinite(_rawCutoff) && _rawCutoff >= 0
    ? _rawCutoff
    : 60; // 1 hour before departure

function getFirstDepartureUtcMs(routeId, dayStr) {
  try {
    const parts = String(dayStr || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    const [y, m, d] = parts;
    const norm = normalizeRoute(routeId);
    const stops = getRouteStops(norm);
    let depHour = 7;
    let depMin = norm === 'route-51' ? 5 : 0;
    const sched = stops?.[0]?.scheduledMorningTime;
    if (typeof sched === 'string') {
      const match = sched.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
      if (match) {
        let h = Number(match[1]);
        const min = Number(match[2]);
        const meridiem = (match[3] || '').toUpperCase();
        if (meridiem === 'PM' && h < 12) h += 12;
        if (meridiem === 'AM' && h === 12) h = 0;
        if (Number.isFinite(h) && Number.isFinite(min)) {
          depHour = h;
          depMin = min;
        }
      }
    }
    return Date.UTC(y, m - 1, d, 0, 0, 0) + (depHour * 3600 + depMin * 60 - 5.5 * 3600) * 1000;
  } catch {
    return null;
  }
}

function getDepartureCutoffUtcMs(routeId, day) {
  const baseDay = String(day || '').replace(/:EVENING$/, '');
  const isEveningShift = String(day || '').endsWith(':EVENING');
  if (isEveningShift) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseDay);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    // 17:10 IST = 11:40 UTC
    const eveUtcMs = Date.UTC(y, mo - 1, d, 11, 40, 0);
    return eveUtcMs - ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN * 60 * 1000;
  }
  const depUtcMs = getFirstDepartureUtcMs(routeId, baseDay);
  if (depUtcMs === null) return null;
  return depUtcMs - ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN * 60 * 1000;
}

function getDepartureCutoffIso(routeId, day) {
  const cutoffUtcMs = getDepartureCutoffUtcMs(routeId, day);
  return cutoffUtcMs !== null ? new Date(cutoffUtcMs).toISOString() : null;
}

function getPlanLockStatus(routeId, day) {
  const baseDay = String(day || '').replace(/:EVENING$/, '');
  const isEveningShift = String(day || '').endsWith(':EVENING');
  const plan = extras.getRoutePlan(routeId, day);
  if (plan && plan.locked === 1) return { locked: true, reason: 'ADMIN_LOCKED' };
  if (!isEveningShift && baseDay === getTodayStr()) {
    const trip = extras.getTripState(routeId);
    if (trip && trip.running) return { locked: true, reason: 'TRIP_RUNNING' };
  }
  const cutoffUtcMs = getDepartureCutoffUtcMs(routeId, day);
  if (cutoffUtcMs !== null && Date.now() >= cutoffUtcMs) {
    return { locked: true, reason: 'CUTOFF_PASSED' };
  }
  return { locked: false, reason: null };
}

function isPlanLocked(routeId, day) {
  return getPlanLockStatus(routeId, day).locked;
}

function resolveAbsenceDay(rawDay) {
  const val = typeof rawDay === 'string' ? rawDay.trim() : '';
  const upper = val.toUpperCase();
  if (upper === 'TODAY') return getTodayStr();
  if (upper === 'TODAY_EVENING') return `${getTodayStr()}:EVENING`;
  if (/^\d{4}-\d{2}-\d{2}(:EVENING)?$/i.test(val)) return val.toUpperCase();
  return getTomorrowStr();
}

app.post('/api/students/absence', requireRole('STUDENT', 'PARENT'), (req, res) => {
  const roll = resolveStudentRoll(req.user);
  const on = Boolean(req.body?.on);
  const day = resolveAbsenceDay(req.body?.day);
  const student = extras.getStudentRow(roll);
  if (!student) throw new HttpError(404, 'Student not found');
  const routeId = student.route_id;

  // Enforce 1-hour pre-departure cutoff lock (or locked/active route plan)
  const lockStatus = getPlanLockStatus(routeId, day);
  const currentPlan = extras.computeRouteOptimization(routeId, day, { persist: false });
  if (lockStatus.locked) {
    if (!on && student.area_cluster_id && currentPlan?.skippedClusterIds.includes(student.area_cluster_id)) {
      return res.status(409).json({
        error: "This trip's route is already locked and your area cluster is bypassed. Contact the Transport Office to restore your stop.",
        locked: true,
        lockReason: lockStatus.reason,
        cutoffMinutesBeforeDeparture: ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN,
      });
    }
    const lockedMsg =
      lockStatus.reason === 'ADMIN_LOCKED'
        ? 'Route plan is locked by the Transport Office. Contact Admin to unlock.'
        : `Changes closed: cutoff is ${ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN} minutes before bus departure. Contact the Transport Office for urgent updates.`;
    return res.status(409).json({
      error: lockedMsg,
      locked: true,
      lockReason: lockStatus.reason,
      cutoffMinutesBeforeDeparture: ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN,
    });
  }

  extras.setAbsence(roll, day, on);
  const plan = extras.computeRouteOptimization(routeId, day);
  const postLockStatus = getPlanLockStatus(routeId, day);
  broadcast('route_plan_updated', { routeId: normalizeRoute(routeId), day, plan }, normalizeRoute(routeId));
  broadcast('ROUTE_PLAN_UPDATED', { routeId: normalizeRoute(routeId), day, plan }, normalizeRoute(routeId));
  broadcastTripHeadcountUpdate(routeId);
  res.json({
    success: true,
    rollNumber: roll,
    day,
    absentTomorrow: on,
    absent: on,
    locked: postLockStatus.locked,
    lockReason: postLockStatus.reason,
    cutoffMinutesBeforeDeparture: ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN,
    cutoffIso: getDepartureCutoffIso(routeId, day),
    routePlan: plan,
  });
});

app.get('/api/students/absence', requireRole('STUDENT', 'PARENT'), (req, res) => {
  const roll = resolveStudentRoll(req.user);
  const day = resolveAbsenceDay(req.query?.day);
  const absent = extras.isAbsent(roll, day);
  const student = extras.getStudentRow(roll);
  const routeId = student?.route_id || 'route-51';
  const plan = student ? extras.computeRouteOptimization(routeId, day, { persist: false }) : null;
  const lockStatus = student ? getPlanLockStatus(routeId, day) : { locked: false, reason: null };
  res.json({
    success: true,
    rollNumber: roll,
    day,
    absentTomorrow: absent,
    absent,
    locked: lockStatus.locked,
    lockReason: lockStatus.reason,
    cutoffMinutesBeforeDeparture: ABSENCE_CUTOFF_BEFORE_DEPARTURE_MIN,
    cutoffIso: getDepartureCutoffIso(routeId, day),
    routePlan: plan,
  });
});

app.get('/api/routes/:routeId/optimization', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  if (req.user.role !== 'ADMIN' && normalizeRoute(req.user.routeId) !== rId) {
    throw new HttpError(403, 'Forbidden: You can only view optimization for your assigned route');
  }
  const day = resolveAbsenceDay(req.query?.day);
  const plan = extras.computeRouteOptimization(rId, day, { persist: false });
  if (!plan) throw new HttpError(404, 'Unknown route');
  res.json({ success: true, ...plan });
});

app.post('/api/admin/routes/:routeId/optimization-control', requireRole('ADMIN'), async (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  const day = resolveAbsenceDay(req.body?.day);
  const action = str(req.body?.action, 40, 'action').toUpperCase();
  const clusterId = req.body?.clusterId ? String(req.body.clusterId).trim() : null;

  let plan;
  if (action === 'LOCK') {
    plan = extras.setRoutePlanLock(rId, day, true);
  } else if (action === 'UNLOCK') {
    plan = extras.setRoutePlanLock(rId, day, false);
  } else if (action === 'OVERRIDE_KEEP_CLUSTER' && clusterId) {
    plan = extras.setClusterOverride(rId, day, clusterId, true);
  } else if (action === 'CLEAR_OVERRIDE' && clusterId) {
    plan = extras.setClusterOverride(rId, day, clusterId, false);
  } else {
    throw new HttpError(400, 'Invalid optimization control action');
  }
  if (!plan) throw new HttpError(404, 'Unknown route');

  broadcast('route_plan_updated', { routeId: rId, day, plan }, rId);
  broadcast('ROUTE_PLAN_UPDATED', { routeId: rId, day, plan }, rId);

  // When LOCK is triggered (or trip started) with active skips, send Telegram alert to downstream students
  if (action === 'LOCK' && plan.skippedClusterIds.length > 0) {
    try {
      const skippedNames = plan.clusters
        .filter((c) => plan.skippedClusterIds.includes(c.areaClusterId))
        .map((c) => c.areaClusterName)
        .join(', ');

      const allStops = getRouteStops(rId);
      const skippedStops = allStops.filter((s) => plan.skippedClusterIds.includes(s.areaClusterId));
      const firstSkippedSeq = skippedStops.length > 0 ? Math.min(...skippedStops.map((s) => s.sequence)) : 999;
      const downstream = extras.listStudentsForRoute(rId).filter((s) => {
        const st = allStops.find((x) => x.id === s.stop_id);
        return st && st.sequence > firstSkippedSeq && !plan.skippedClusterIds.includes(s.area_cluster_id);
      });

      for (const s of downstream) {
        if (s.telegram_chat_id) {
          await sendTelegramAlert(
            s.telegram_chat_id,
            `⚡ Earlier Pickup Alert (Tomorrow): ${skippedNames} has 0 riders and is bypassed. The bus is running express and may arrive ~${plan.estimatedMinutesSaved} mins earlier at your stop (${s.pickup_stop}). Please be ready early!`
          );
        }
      }
    } catch (err) {
      console.warn('[OptimizationControl] Telegram notification error (non-fatal):', err);
    }
  }

  res.json({ success: true, action, plan });
});

app.get('/api/routes/:routeId/expected-headcount', requireRole('DRIVER', 'ADMIN'), (req, res) => {
  const rId = normalizeRoute(req.params.routeId);
  if (req.user.role === 'DRIVER' && normalizeRoute(rId) !== normalizeRoute(req.user.routeId)) {
    throw new HttpError(403, 'Forbidden: You can only view headcount for your assigned route');
  }
  const day = resolveAbsenceDay(req.query?.day);
  const plan = extras.computeRouteOptimization(rId, day);
  res.json({
    success: true,
    routeId: rId,
    day,
    absentCount: plan.absentRouteStudents,
    expectedCount: plan.expectedRouteStudents,
    assignedCount: plan.totalRouteStudents,
    skippedClusterIds: plan.skippedClusterIds,
    routePlan: plan,
  });
});

/* ---------------- Incidents (SOS & Breakdown) ---------------- */
app.get('/api/incidents', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), (req, res) => {
  const openOnly = req.query?.open !== 'false';
  const list = extras.listIncidents(openOnly);
  const filtered = req.user.role === 'ADMIN'
    ? list
    : list.filter((i) => !i.route_id || i.route_id === 'ALL' || normalizeRoute(i.route_id) === normalizeRoute(req.user.routeId));
  res.json({ success: true, incidents: filtered });
});

app.post('/api/incidents', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), alertLimiter, (req, res) => {
  const kind = str(req.body?.kind, 30, 'kind').toUpperCase();
  const msg = str(req.body?.msg || 'Emergency Alert reported', 280, 'msg');
  const routeId = req.user.role === 'ADMIN' && req.body?.routeId
    ? normalizeRoute(req.body.routeId)
    : normalizeRoute(req.user.routeId || 'route-51');
  const id = extras.createIncident(kind, req.user.name || req.user.sub, routeId, msg);
  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(), 'Alert ID': `INC-${Date.now()}`, 'Recipient Name': 'Transport Operations & Parents',
    Category: kind === 'SOS' ? 'EMERGENCY_SOS' : 'VEHICLE_BREAKDOWN', Title: `${kind} Incident Reported`,
    Message: `${msg} (Reported by ${req.user.name} on ${routeId})`, 'Delivery Status': 'BROADCAST',
  });
  broadcast('INCIDENT_REPORTED', {
    id,
    kind,
    who: req.user.name || req.user.sub,
    routeId,
    msg,
    ts: Date.now(),
  }, routeId);
  res.json({ success: true, incidentId: id });
});

app.post('/api/incidents/:id/resolve', requireRole('ADMIN'), (req, res) => {
  const id = Number(req.params.id);
  const ok = extras.resolveIncident(id);
  res.json({ success: ok, resolvedId: id });
});

/* ---------------- Announcements ---------------- */
app.get('/api/announcements', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), (req, res) => {
  const rId = req.user.role === 'ADMIN'
    ? (req.query?.routeId ? normalizeRoute(req.query.routeId) : null)
    : normalizeRoute(req.user.routeId || 'route-51');
  res.json({ success: true, announcements: extras.listAnnouncements(rId) });
});

app.post('/api/announcements', requireRole('ADMIN', 'DRIVER'), driverBroadcastLimiter, (req, res) => {
  const msg = str(req.body?.msg, 280, 'msg');
  const isDriver = req.user.role === 'DRIVER';
  const rId = isDriver
    ? normalizeRoute(req.user.routeId || 'route-51')
    : (req.body?.routeId ? normalizeRoute(req.body.routeId) : 'ALL');
  const id = extras.createAnnouncement(rId, msg);
  extras.logNotification({
    recipient_type: 'ALL',
    route_id: rId,
    category: isDriver ? 'INFO' : 'EMERGENCY',
    title: isDriver ? 'Driver Route Update' : 'Transport Control Announcement',
    message: msg,
    channel: 'IN_APP_SMS',
    status: 'DELIVERED'
  });
  res.json({ success: true, announcementId: id });
});

/* ---------------- Mobile Phone & OTP Verification Endpoints ---------------- */
app.get('/api/users/contact', requireRole('STUDENT', 'PARENT', 'ADMIN'), (req, res) => {
  const roll = req.user.role === 'PARENT' 
    ? req.user.wardRoll 
    : (req.user.role === 'ADMIN' && req.query?.rollNumber ? String(req.query.rollNumber).toUpperCase() : req.user.sub);
  const s = extras.getStudentRow(roll);
  if (!s) return res.status(404).json({ error: 'Student record not found' });
  res.json({
    success: true,
    rollNumber: s.roll_number,
    studentName: s.name,
    studentPhone: s.student_phone || '',
    studentPhoneVerified: Boolean(s.student_phone_verified),
    parentName: s.parent_name || '',
    parentPhone: s.parent_phone || '',
    parentPhoneVerified: Boolean(s.parent_phone_verified)
  });
});

function getOtpTarget(req) {
  const requestedType = String(req.body?.userType || '').toUpperCase();
  const userType = req.user.role === 'ADMIN'
    ? requestedType
    : req.user.role;
  const roll = req.user.role === 'PARENT'
    ? req.user.wardRoll
    : req.user.role === 'ADMIN'
      ? String(req.body?.rollNumber || '').trim().toUpperCase()
      : req.user.sub;
  if ((userType !== 'STUDENT' && userType !== 'PARENT') || !roll) {
    throw new HttpError(400, 'Choose a student or parent record for phone verification');
  }
  const student = extras.getStudentRow(roll);
  if (!student) throw new HttpError(404, 'Student record not found');
  const phone = String(req.body?.phoneNumber || '').replace(/\D/g, '').slice(-10);
  if (phone.length !== 10) throw new HttpError(400, 'Please enter a valid 10-digit mobile number');

  // Keep parents locked to any existing registered parent_phone so parent safety alerts
  // cannot be hijacked; if parent_phone is blank (self-registered student), allow the
  // authenticated PARENT session (verified via student's access code) to set it.
  if (userType === 'PARENT') {
    const registeredPhone = String(student.parent_phone || '').replace(/\D/g, '').slice(-10);
    if (registeredPhone.length === 10 && phone !== registeredPhone) {
      throw new HttpError(403, 'Verification is limited to the registered mobile number');
    }
  }
  return { roll, userType, phone, student };
}

app.post('/api/otp/request', requireRole('STUDENT', 'PARENT', 'ADMIN'), otpRequestLimiter, async (req, res) => {
  const { roll, userType, phone } = getOtpTarget(req);
  const smsGateway = process.env.SMS_GATEWAY_URL;
  if (IS_PROD && !smsGateway) {
    if (userType === 'PARENT') {
      extras.saveUnverifiedParentPhone(roll, phone);
    } else {
      extras.saveUnverifiedStudentPhone(roll, phone);
    }
    extras.logNotification({
      recipient_type: userType,
      roll_number: roll,
      phone_number: phone,
      category: 'INFO',
      title: '📱 Mobile Number Saved (Unverified)',
      message: `Mobile number +91 ${phone.slice(0, 5)} ${phone.slice(5)} was saved for Transport Office & WhatsApp alerts. SMS OTP verification is not configured on this server.`,
      status: 'SAVED',
      channel: 'IN_APP_SMS'
    });
    return res.json({
      success: true,
      mode: 'SAVED_UNVERIFIED',
      verified: false,
      phoneNumber: phone,
      message: `Number +91 ${phone.slice(0, 5)} ${phone.slice(5)} saved as unverified (no SMS OTP gateway configured).`,
    });
  }

  const code = String(crypto.randomInt(100000, 1_000_000));
  if (smsGateway) {
    try {
      const resp = await fetch(smsGateway, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.SMS_API_KEY ? { Authorization: `Bearer ${process.env.SMS_API_KEY}` } : {}),
        },
        body: JSON.stringify({ to: phone, message: `Your Sreenidhi Express verification code is: ${code}. Valid for 10 minutes.` }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return res.status(502).json({ success: false, error: `SMS gateway rejected dispatch: ${resp.statusText}` });
    } catch (err) {
      return res.status(502).json({ success: false, error: `Failed to reach SMS gateway: ${err.message}` });
    }
  } else {
    // Development only: the code is never returned to the browser.
    console.log(`[SMS Gateway Simulated Dispatch] Verification OTP for +91 ${phone}: ${code}`);
  }

  extras.saveOtp(roll, userType, phone, code);
  const respData = {
    success: true,
    phoneNumber: phone,
    message: `6-digit verification code dispatched to +91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
  };
  if (process.env.NODE_ENV !== 'production' && !IS_PROD) {
    respData.simulatedOtp = code;
  }
  res.json(respData);
});

app.post('/api/otp/verify', requireRole('STUDENT', 'PARENT', 'ADMIN'), (req, res) => {
  const { roll, userType, phone } = getOtpTarget(req);
  const otp = String(req.body?.otp || '').trim();
  if (!/^\d{6}$/.test(otp)) return res.status(400).json({ error: 'Enter the 6-digit verification code' });

  const ok = extras.verifyOtp(roll, userType, phone, otp);
  if (!ok) return res.status(400).json({ error: 'Invalid or expired 6-digit OTP, or maximum verification attempts exceeded.' });

  if (userType === 'PARENT') {
    extras.updateParentPhone(roll, phone);
  } else {
    extras.updateStudentPhone(roll, phone);
  }

  // Log welcome e-commerce style SMS notification
  extras.logNotification({
    recipient_type: userType,
    roll_number: roll,
    phone_number: phone,
    category: 'INFO',
    title: '📱 Sreenidhi Express Alerts Activated',
    message: `Mobile notifications successfully configured for +91 ${phone}. You will now receive live bus dispatch, arrival countdown, and traffic delay alerts.`,
    channel: 'IN_APP_SMS',
    status: 'DELIVERED'
  });

  res.json({ success: true, verified: true, phoneNumber: phone, userType });
});

/* ---------------- Mobile Notifications Feed & Preferences ---------------- */
app.get('/api/notifications/feed', requireRole('STUDENT', 'PARENT', 'ADMIN'), (req, res) => {
  const userType = req.user.role === 'PARENT' ? 'PARENT' : (req.user.role === 'ADMIN' && req.query?.userType ? String(req.query.userType).toUpperCase() : 'STUDENT');
  const roll = req.user.role === 'PARENT' ? req.user.wardRoll : (req.user.role === 'ADMIN' && req.query?.rollNumber ? String(req.query.rollNumber).toUpperCase() : req.user.sub);
  const routeScope = req.user.role === 'ADMIN' ? null : normalizeRoute(req.user.routeId || 'route-51');
  const notifications = extras.listNotifications(roll, userType, routeScope);
  res.json({ success: true, notifications });
});

app.get('/api/notifications/preferences', requireRole('STUDENT', 'PARENT', 'ADMIN'), (req, res) => {
  const userType = req.user.role === 'PARENT' ? 'PARENT' : (req.user.role === 'ADMIN' && req.query?.userType ? String(req.query.userType).toUpperCase() : 'STUDENT');
  const roll = req.user.role === 'PARENT' ? req.user.wardRoll : (req.user.role === 'ADMIN' && req.query?.rollNumber ? String(req.query.rollNumber).toUpperCase() : req.user.sub);
  const preferences = extras.getNotificationPreferences(roll, userType);
  res.json({ success: true, preferences });
});

app.post('/api/notifications/preferences', requireRole('STUDENT', 'PARENT', 'ADMIN'), (req, res) => {
  const userType = req.user.role === 'PARENT' ? 'PARENT' : (req.user.role === 'ADMIN' && req.body?.userType ? String(req.body.userType).toUpperCase() : 'STUDENT');
  const roll = req.user.role === 'PARENT' ? req.user.wardRoll : (req.user.role === 'ADMIN' && req.body?.rollNumber ? String(req.body.rollNumber).toUpperCase() : req.user.sub);
  const prefs = req.body?.preferences || req.body;
  const ok = extras.saveNotificationPreferences(roll, userType, prefs);
  res.json({ success: ok, preferences: extras.getNotificationPreferences(roll, userType) });
});

app.post('/api/notifications/simulate', requireRole('ADMIN'), (req, res) => {
  if (IS_PROD) return res.status(403).json({ error: 'Notification simulator is disabled in production' });
  const roll = String(req.body?.rollNumber || req.user?.sub || '23SN1A0501').toUpperCase();
  const userType = String(req.body?.userType || req.user?.role || 'STUDENT').toUpperCase();
  const category = String(req.body?.category || 'APPROACHING_STOP').toUpperCase();
  const title = String(req.body?.title || '⏱️ Approaching Pickup Stop');
  const message = String(req.body?.message || 'Bus #14 is 5 minutes away from Tarnaka X Road. Please proceed to the boarding bay.');
  const id = extras.logNotification({
    recipient_type: userType,
    roll_number: roll,
    phone_number: req.body?.phoneNumber || '+91 98765 43210',
    category,
    title,
    message,
    channel: 'IN_APP_SMS',
    status: 'DELIVERED'
  });
  res.json({ success: true, notificationId: id, title, message });
});

app.post('/api/announcements/:id/delete', requireRole('ADMIN'), (req, res) => {
  const id = Number(req.params.id);
  const ok = extras.deleteAnnouncement(id);
  res.json({ success: ok, deletedId: id });
});

app.delete('/api/announcements/:id', requireRole('ADMIN'), (req, res) => {
  const id = Number(req.params.id);
  const ok = extras.deleteAnnouncement(id);
  res.json({ success: ok, deletedId: id });
});

/* ---------------- Server-Side External Notification Dispatch (No secrets in client) ---------------- */
app.post('/api/notifications/external-dispatch', requireRole('ADMIN', 'DRIVER', 'STUDENT'), dispatchLimiter, async (req, res) => {
  const webhookUrl = process.env.NOTIFICATION_WEBHOOK_URL;
  const apiKey = process.env.NOTIFICATION_API_KEY;
  if (!webhookUrl || !apiKey) {
    return res.status(503).json({ success: false, error: 'External notification provider not configured on server' });
  }
  let { rollNumber, title, message, category } = req.body || {};
  title = str(title || 'Transit Alert', 100, 'title');
  message = str(message || '', 300, 'message');
  category = String(category || 'UPDATE').toUpperCase();
  // Recipient phone numbers are never taken from a browser request. Every
  // dispatch is tied to one registered student record and its stored parent
  // number, which prevents a valid session from becoming an arbitrary SMS API.
  if (req.user.role === 'STUDENT') rollNumber = req.user.sub;
  rollNumber = String(rollNumber || '').trim().toUpperCase();
  if (!rollNumber) return res.status(400).json({ error: 'A registered student recipient is required' });
  const student = extras.getStudentRow(rollNumber);
  if (!student || !student.parent_phone) return res.status(404).json({ error: 'Registered parent mobile not found' });
  if (req.user.role === 'STUDENT') {
    const allowedCategories = ['DELAY', 'EMERGENCY_BROADCAST', 'STUDENT_BOARDED', 'EARLY_EXIT'];
    if (!allowedCategories.includes(category)) return res.status(403).json({ error: 'Students may only dispatch approved safety updates' });
  }
  if (req.user.role === 'DRIVER') {
    if (normalizeRoute(student.route_id) !== normalizeRoute(req.user.routeId)) {
      return res.status(403).json({ error: 'Drivers can only message passengers assigned to their route' });
    }
    const driverCategories = ['DELAY', 'BREAKDOWN', 'EMERGENCY_BROADCAST', 'TRIP_STARTED', 'UPDATE'];
    if (!driverCategories.includes(category)) return res.status(403).json({ error: 'Drivers may only dispatch approved safety or delay alerts' });
  }
  const phoneNumber = student.parent_phone;

  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'X-TransitPulse-Source': 'Sreenidhi-Express-Server',
      },
      body: JSON.stringify({
        to: phoneNumber,
        userType: 'PARENT',
        category,
        title,
        message,
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(8000),
    });
    extras.logNotification({
      recipient_type: 'PARENT', roll_number: student.roll_number, phone_number: phoneNumber,
      category, title, message, channel: 'EXTERNAL_WEBHOOK', status: resp.ok ? 'DISPATCHED' : 'PROVIDER_REJECTED'
    });
    res.status(resp.ok ? 200 : 502).json({ success: resp.ok, status: resp.status });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

/* ---------------- Lost & Found Desk ---------------- */
app.get('/api/lost', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), (req, res) => {
  const openOnly = req.query?.open !== 'false';
  const routeScope = req.user.role === 'ADMIN' ? null : normalizeRoute(req.user.routeId || 'route-51');
  const rawItems = extras.listLostItems(openOnly, routeScope);
  const callerIdentity = req.user.name || req.user.sub;
  const privileged = req.user.role === 'ADMIN' || req.user.role === 'DRIVER';
  const items = rawItems.map((it) => {
    const isOwner = it.reporter_sub
      ? it.reporter_sub === req.user.sub
      : it.who === callerIdentity;
    return privileged || isOwner
      ? it
      : { ...it, contact: 'Contact Transport Office' };
  });
  res.json({ success: true, items });
});

app.post('/api/lost', requireRole('STUDENT', 'PARENT', 'DRIVER', 'ADMIN'), (req, res) => {
  const msg = str(req.body?.msg, 280, 'msg');
  const contact = req.body?.contact ? str(req.body.contact, 80, 'contact') : req.user.name || req.user.sub;
  const routeId = req.user.role === 'ADMIN' && req.body?.routeId
    ? normalizeRoute(req.body.routeId)
    : normalizeRoute(req.user.routeId || 'route-51');
  const id = extras.reportLostItem(req.user.name || req.user.sub, contact, msg, routeId, req.user.sub);
  res.json({ success: true, itemId: id });
});

app.post('/api/lost/:id/resolve', requireRole('ADMIN'), (req, res) => {
  const id = Number(req.params.id);
  const ok = extras.resolveLostItem(id);
  res.json({ success: ok, resolvedId: id });
});

/* ---------------- Ride Quality & Feedback ---------------- */
app.get('/api/feedback', requireRole('ADMIN'), (req, res) => {
  res.json({ success: true, feedback: extras.listFeedback() });
});

app.post('/api/feedback', requireRole('STUDENT', 'PARENT'), (req, res) => {
  const parsedRating = Number(req.body?.rating);
  const rating = Number.isFinite(parsedRating) ? Math.max(1, Math.min(5, Math.round(parsedRating))) : 5;
  const msg = req.body?.msg ? str(req.body.msg, 280, 'msg') : 'No comment provided';
  const rId = normalizeRoute(req.body?.routeId || req.user.routeId || 'route-51');
  const id = extras.saveFeedback(req.user.sub, req.user.name || req.user.sub, rId, rating, msg);
  res.json({ success: true, feedbackId: id });
});

/* ---------------- Technical Feedback / Bug & Glitch Reports ---------------- */
app.post('/api/feedback/technical', requireAuth, apiLimiter, (req, res) => {
  const b = req.body ?? {};
  const description = str(b.description, 1000, 'description').trim();
  if (description.length < 5) throw new HttpError(400, 'Please describe the issue in at least 5 characters');
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 40) : 'BUG_GLITCH';
  const screen = typeof b.screen === 'string' ? b.screen.trim().slice(0, 80) : '';
  const deviceInfo = typeof b.deviceInfo === 'string' ? b.deviceInfo.trim().slice(0, 200) : '';
  const routeId = b.routeId ? normalizeRoute(b.routeId) : (req.user.routeId ? normalizeRoute(req.user.routeId) : 'route-51');
  const item = extras.saveTechnicalFeedback({
    reporterSub: req.user.sub,
    reporterName: req.user.name || req.user.sub,
    reporterRole: req.user.role,
    routeId,
    category,
    screen,
    description,
    deviceInfo,
  });
  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);
  broadcast('TECH_FEEDBACK_UPDATED', { action: 'CREATED', item }, 'ADMIN');
  res.status(201).json({ success: true, item });
});

app.get('/api/feedback/technical', requireAuth, apiLimiter, (req, res) => {
  const reports = req.user.role === 'ADMIN'
    ? extras.listTechnicalFeedback(null)
    : extras.listTechnicalFeedback(req.user.sub);
  res.json({ success: true, reports });
});

app.patch('/api/admin/technical-feedback/:id', requireRole('ADMIN'), apiLimiter, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) throw new HttpError(400, 'Invalid report id');
  const status = typeof req.body?.status === 'string' ? req.body.status : 'RESOLVED';
  const adminNote = typeof req.body?.adminNote === 'string' ? req.body.adminNote : '';
  const item = extras.updateTechnicalFeedbackStatus(id, status, adminNote);
  if (!item) throw new HttpError(404, 'Bug report not found');
  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 300);
  broadcast('TECH_FEEDBACK_UPDATED', { action: 'UPDATED', item }, 'ADMIN');
  res.json({ success: true, item });
});

/* ---------------- Multi-Category CSV Data Exports ---------------- */
app.get('/api/export', requireRole('ADMIN'), (req, res) => {
  const ALLOWED_EXPORT_TYPES = new Set(['boardings', 'incidents', 'feedback', 'absences', 'lost', 'driver_utility']);
  const type = String(req.query?.type || 'boardings').toLowerCase();
  if (!ALLOWED_EXPORT_TYPES.has(type)) {
    throw new HttpError(400, 'Invalid export type');
  }
  let filename = `${type}.csv`;
  let csvContent = '';

  if (type === 'incidents') {
    const rows = extras.listIncidents(false).map((r) => [
      formatIstDateTime(r.ts),
      r.kind,
      r.who,
      r.route_id,
      r.msg,
      r.open ? 'OPEN' : 'RESOLVED',
    ]);
    csvContent = toCsvString(['Timestamp (IST)', 'Kind', 'Reported By', 'Route', 'Details', 'Status'], rows);
  } else if (type === 'feedback') {
    const rows = extras.listFeedback().map((r) => [
      formatIstDateTime(r.ts),
      r.roll_number,
      r.student_name,
      r.route_id,
      r.rating,
      r.msg,
    ]);
    csvContent = toCsvString(['Timestamp (IST)', 'Roll Number', 'Student Name', 'Route', 'Star Rating', 'Comments'], rows);
  } else if (type === 'absences') {
    const rows = extras.listAbsences().map((r) => [
      r.day,
      r.roll_number,
      r.name || 'Student',
      r.route_id || 'Route 51',
      r.pickup_stop || '',
      formatIstDateTime(r.created_at),
    ]);
    csvContent = toCsvString(['Date of Absence', 'Roll Number', 'Student Name', 'Route', 'Pickup Stop', 'Marked At'], rows);
  } else if (type === 'lost') {
    const rows = extras.listLostItems(false).map((r) => [
      formatIstDateTime(r.ts),
      r.who,
      r.contact,
      r.msg,
      r.open ? 'UNCLAIMED' : 'RETURNED',
    ]);
    csvContent = toCsvString(['Reported At (IST)', 'Reported By', 'Contact', 'Item Description', 'Status'], rows);
  } else if (type === 'driver_utility') {
    const report = buildDriverUtilityReport(req.query?.routeId || null, req.query?.date || null, 5000, 5000);
    const routeSpeedMap = new Map(report.tripStarts.map((t) => [normalizeRoute(t.route_id), t]));
    const dwellRows = report.logs.map((r) => {
      const sp = routeSpeedMap.get(normalizeRoute(r.route_id));
      return [
        r.route_id,
        r.stop_id,
        r.stop_name,
        r.scheduled_time || '',
        r.arrived_at_ist || formatIstDateTime(r.arrived_at) || r.arrived_at,
        r.departed_at_ist || formatIstDateTime(r.departed_at) || r.departed_at,
        r.dwell_formatted || formatDwellDuration(r.dwell_sec),
        r.dwell_sec,
        r.delay_minutes === null || r.delay_minutes === undefined ? '' : r.delay_minutes,
        r.flag,
        sp?.minSpeedKmh ?? '',
        sp?.maxSpeedKmh ?? '',
        sp?.avgSpeedKmh ?? '',
        sp?.speedSampleCount ?? 0,
      ];
    });
    const tripRows = report.tripStarts.map((r) => [
      r.route_id,
      'TRIP_START',
      'DRIVER',
      '',
      r.started_at_ist || formatIstDateTime(r.started_at),
      '',
      '0s',
      0,
      '',
      r.running ? `ACTIVE (Headcount: ${r.headcount || 0})` : `COMPLETED (Headcount: ${r.headcount || 0})`,
      r.minSpeedKmh ?? '',
      r.maxSpeedKmh ?? '',
      r.avgSpeedKmh ?? '',
      r.speedSampleCount ?? 0,
    ]);
    csvContent = toCsvString(
      [
        'Route ID',
        'Stop ID',
        'Stop Name',
        'Scheduled Time (IST)',
        'Arrived At (IST)',
        'Departed At (IST)',
        'Stopping Duration',
        'Dwell Sec',
        'Delay (min)',
        'Flag / Notes',
        'Min Speed (km/h)',
        'Max Speed (km/h)',
        'Avg Speed (km/h)',
        'Speed Samples',
      ],
      [...tripRows, ...dwellRows]
    );
    filename = 'driver_utility_audit.csv';
  } else {
    // Default to boardings
    const rows = db.prepare('SELECT * FROM boarding_attendance ORDER BY id DESC LIMIT 5000').all().map((r) => [
      r.timestamp,
      r.roll_number,
      r.name,
      r.route_id,
      r.stop_name,
      r.event_type,
      r.check_in_method,
      r.notes,
    ]);
    csvContent = toCsvString(['Timestamp (UTC)', 'Roll Number', 'Student Name', 'Route ID', 'Stop Name', 'Event Type', 'Method', 'Notes'], rows);
    filename = 'boarding_attendance.csv';
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csvContent);
});

/* ---------------- admin export (rebuilt at most every 30 s; atomic write is in excelStorage patch) ---------------- */
app.get('/api/excel/summary', requireRole('ADMIN'), (req, res) => res.json(getExcelSummary()));
app.get('/api/excel/download', requireRole('ADMIN'), (req, res, next) => {
  if (Date.now() - lastExport > 30_000) { generateExcelFileFromDb(); lastExport = Date.now(); }
  appendSheetRow('Alerts_Notifications', { Timestamp: now(), 'Alert ID': `EXP-${Date.now()}`, Category: 'SECURITY', Title: 'Master export downloaded', Message: `by ${req.user.sub} from ${req.ip}`, 'Delivery Status': 'AUDIT' });
  res.download(EXCEL_FILE_PATH, 'sreenidhi_transit_master.xlsx', (err) => { if (err && !res.headersSent) next(err); });
});

/* ---------------- Web Push Notifications (VAPID, ₹0) ---------------- */
app.get('/api/push/vapid-public-key', requireAuth, (req, res) => {
  res.json({
    enabled: Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && vapidConfigured),
    publicKey: VAPID_PUBLIC_KEY || null,
  });
});

app.post('/api/push/subscribe', requireAuth, apiLimiter, (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    throw new HttpError(400, 'Invalid subscription endpoint: must start with https://');
  }
  if (!keys || typeof keys.p256dh !== 'string' || !keys.p256dh.trim() || typeof keys.auth !== 'string' || !keys.auth.trim()) {
    throw new HttpError(400, 'Invalid subscription keys: p256dh and auth are required');
  }
  let roll;
  if (req.user.role === 'DRIVER' || req.user.role === 'ADMIN') {
    roll = req.user.sub;
  } else {
    roll = resolveStudentRoll(req.user);
  }
  extras.savePushSubscription(roll, req.user.role, { endpoint, keys });
  res.json({ success: true });
});

app.delete('/api/push/subscribe', requireAuth, (req, res) => {
  if (req.body?.endpoint) {
    const ownerRoll = req.user.role === 'ADMIN'
      ? null
      : (req.user.role === 'DRIVER' ? req.user.sub : resolveStudentRoll(req.user));
    extras.deletePushSubscription(req.body.endpoint, ownerRoll);
  }
  res.json({ success: true });
});

/* ---------------- Predictive ETAs (Rolling 14-Day Median in SQLite) ---------------- */
app.post('/api/bus/segment-arrival', requireRole('DRIVER'), telemetryLimiter, (req, res) => {
  const b = req.body ?? {};
  const fromStopId = str(b.fromStopId, 80, 'fromStopId');
  const toStopId = str(b.toStopId, 80, 'toStopId');
  const durationSec = Number(b.durationSec);
  if (!Number.isFinite(durationSec) || durationSec < 30 || durationSec > 3600) {
    throw new HttpError(400, 'durationSec must be an integer between 30 and 3600');
  }
  const routeKey = normalizeRoute(req.user.routeId || 'route-51');
  extras.recordStopSegmentDuration(routeKey, fromStopId, toStopId, durationSec);
  res.json({ success: true });
});

app.get('/api/routes/:routeId/eta-model', requireAuth, apiLimiter, (req, res) => {
  const routeKey = normalizeRoute(req.params.routeId);
  const istDate = new Date(Date.now() + 5.5 * 3600e3);
  const dayOfWeek = req.query.dayOfWeek !== undefined ? Number(req.query.dayOfWeek) : istDate.getUTCDay();
  const shift = typeof req.query.shift === 'string' ? req.query.shift.toUpperCase() : (istDate.getUTCHours() < 12 ? 'MORNING' : 'EVENING');
  const segments = extras.getHistoricalSegmentMedians(routeKey, dayOfWeek, shift);
  res.json({ routeId: routeKey, dayOfWeek, shift, segments });
});

/* ---------------- Canonical Route Topology API ---------------- */
app.get('/api/routes', requireAuth, apiLimiter, (req, res) => {
  res.json({ routes: ROUTE_TOPOLOGY });
});

/* ---------------- Server-Side OSRM Proxy & Geometry Cache ---------------- */
app.post('/api/routes/:routeId/geometry', requireAuth, apiLimiter, async (req, res) => {
  const routeId = normalizeRoute(req.params.routeId);
  const waypoints = req.body?.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length < 2 || waypoints.length > 25) {
    throw new HttpError(400, 'waypoints must be an array of 2 to 25 [lat, lng] pairs');
  }
  for (const pt of waypoints) {
    if (!Array.isArray(pt) || pt.length < 2) throw new HttpError(400, 'Invalid coordinate pair');
    const [lat, lng] = pt;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new HttpError(400, 'lat out of range');
    if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) throw new HttpError(400, 'lng out of range');
  }
  const variant = typeof req.body?.variant === 'string' ? req.body.variant.trim() : 'default';
  const coordsHashStr = waypoints.map(([lat, lng]) => `${lat.toFixed(4)},${lng.toFixed(4)}`).join(';');
  const cacheKey = crypto.createHash('sha256').update(`${routeId}:${variant}:${coordsHashStr}`).digest('hex');

  const cached = extras.getCachedRouteGeometry(cacheKey);
  if (cached) {
    return res.json({
      coordinates: cached.coordinates,
      distanceKm: cached.distanceKm,
      durationMinutes: cached.durationMinutes,
      source: 'SERVER_CACHE',
    });
  }

  const coordsParam = waypoints.map(([lat, lng]) => `${lng},${lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coordsParam}?overview=full&geometries=geojson&steps=false`;

  try {
    const osrmRes = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!osrmRes.ok) throw new Error(`OSRM HTTP ${osrmRes.status}`);
    const data = await osrmRes.json();
    const route = data.routes?.[0];
    if (!route || !route.geometry?.coordinates) throw new Error('Invalid OSRM response');
    const coordinates = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    const distanceKm = Number((route.distance / 1000).toFixed(2));
    const durationMinutes = Math.round(route.duration / 60);
    extras.saveCachedRouteGeometry(cacheKey, routeId, coordinates, distanceKm, durationMinutes);
    res.json({ coordinates, distanceKm, durationMinutes, source: 'OSRM_SERVER' });
  } catch {
    res.status(502).json({ error: 'OSRM unavailable' });
  }
});

/* ---------------- Driver Utility & Transport Office Verification (v20) ---------------- */
app.get('/api/admin/driver-utility', requireRole('ADMIN'), (req, res) => {
  const { logs, tripStarts, summary } = buildDriverUtilityReport(
    req.query?.routeId || null,
    req.query?.date || null,
    req.query?.limit || 200,
    500
  );
  res.json({ success: true, logs, tripStarts, summary });
});

app.get('/api/admin/pending-verifications', requireRole('ADMIN'), (_req, res) => {
  const pending = extras.listPendingVerifications();
  res.json({ success: true, pending });
});

app.post('/api/admin/students/:rollNumber/verify', requireRole('ADMIN'), (req, res) => {
  const rollNumber = str(req.params.rollNumber, 32, 'rollNumber').toUpperCase();
  const approved = req.body?.approved !== undefined
    ? req.body.approved === true
    : String(req.body?.status || '').trim().toUpperCase() === 'VERIFIED';
  const routeId = req.body?.routeId ? normalizeRoute(str(req.body.routeId, 32, 'routeId')) : undefined;
  const pickupStop = req.body?.pickupStop ? str(req.body.pickupStop, 120, 'pickupStop') : undefined;

  const studentRowBefore = extras.getStudentRow(rollNumber);
  const result = extras.verifyStudentRegistration(rollNumber, { approved, routeId, pickupStop });
  if (!result) throw new HttpError(404, 'Student not found');
  invalidateExcelExportCache();

  if (approved && studentRowBefore?.email) {
    void sendResendApprovalEmail({
      to: studentRowBefore.email,
      name: studentRowBefore.name,
      rollNumber,
      routeId: result.routeId || routeId,
      pickupStop: result.pickupStop || pickupStop,
    });
  }

  try {
    appendSheetRow('Admin_Audit', {
      Timestamp: utcStamp(),
      Admin_ID: String(req.user?.sub || 'ADMIN'),
      Action: approved ? 'STUDENT_VERIFIED' : 'STUDENT_REJECTED',
      Target: rollNumber,
      Route: result.routeId || '',
      Pickup_Stop: result.pickupStop || '',
    });
  } catch {}

  void flushTursoSnapshotNow(db, DB_FILE_PATH);
  const verifyPayload = {
    rollNumber: result.rollNumber || rollNumber,
    verificationStatus: result.verificationStatus,
    routeId: result.routeId || routeId,
    pickupStop: result.pickupStop || pickupStop,
    timestamp: Date.now(),
  };
  broadcast(
    'REGISTRATION_VERIFIED',
    verifyPayload,
    approved && result.routeId ? normalizeRoute(result.routeId) : 'ADMIN'
  );

  res.json(result);
});

/* ---------------- Bulk Excel Onboarding (256kb body limit) ---------------- */
app.post('/api/admin/students/bulk-import', requireRole('ADMIN'), express.json({ limit: '256kb' }), async (req, res) => {
  const riders = Array.isArray(req.body?.riders) ? req.body.riders : [];
  if (riders.length === 0) throw new HttpError(400, 'riders array cannot be empty');
  if (riders.length > 500) throw new HttpError(400, 'Maximum 500 riders per bulk import');
  const result = await extras.bulkImportRidersAsync(riders);
  invalidateExcelExportCache();
  scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 500);
  broadcast('REGISTRATION_VERIFIED', {
    bulkImported: true,
    timestamp: Date.now(),
  }, 'ADMIN');

  res.json(result);
});

/* ---------------- Multi-Admin Access Management ---------------- */
app.get('/api/admin/admins', requireRole('ADMIN'), apiLimiter, (_req, res) => {
  const envAdmins = getConfiguredEnvAdmins().map((a) => ({
    adminId: a.id,
    name: a.name,
    active: true,
    source: 'ENV',
    createdBy: 'Environment Config',
    createdAt: null,
  }));
  const dbAdmins = extras.listAdminUsers().map((a) => ({
    adminId: a.admin_id,
    name: a.name,
    active: Boolean(a.active),
    source: 'DATABASE',
    createdBy: a.created_by || null,
    createdAt: a.created_at,
  }));
  res.json({ success: true, admins: [...envAdmins, ...dbAdmins] });
});

app.post('/api/admin/admins', requireRole('ADMIN'), apiLimiter, async (req, res) => {
  const b = req.body ?? {};
  const adminId = str(b.adminId, 80, 'adminId');
  if (!/^[a-zA-Z0-9._@+-]{3,80}$/.test(adminId)) {
    throw new HttpError(400, 'adminId must be 3–80 valid characters (email or staff ID)');
  }
  const envAdmins = getConfiguredEnvAdmins();
  if (envAdmins.some((e) => e.id.toUpperCase() === adminId.toUpperCase())) {
    throw new HttpError(409, 'An environment-configured admin with this ID already exists');
  }
  if (extras.getAdminUser(adminId)) {
    throw new HttpError(409, 'An admin account with this ID already exists');
  }

  let finalName = typeof b.name === 'string' && b.name.trim() ? str(b.name, 80, 'name') : '';
  let passwordHash = '';
  const rawPassword = typeof b.password === 'string' ? b.password : '';
  const linkExisting = Boolean(b.linkExistingVerified);

  if (rawPassword) {
    if (rawPassword.length < 8 || rawPassword.length > 128) {
      throw new HttpError(400, 'Admin password must be 8–128 characters');
    }
    if (!finalName) finalName = adminId;
    passwordHash = await hashPassword(rawPassword);
  } else if (linkExisting) {
    const existing = extras.getStudentRow(adminId.toUpperCase());
    if (!existing || !existing.password_hash) {
      throw new HttpError(400, 'No existing registered campus account found to reuse credentials');
    }
    if (existing.verification_status && existing.verification_status !== 'VERIFIED') {
      throw new HttpError(400, 'Account must be verified before promoting to admin');
    }
    if (existing.must_change_password) {
      throw new HttpError(400, 'User must replace their temporary password before promoting to admin');
    }
    if (!finalName) finalName = existing.name || adminId;
    passwordHash = existing.password_hash;
  } else {
    throw new HttpError(400, 'Admin password must be at least 8 characters');
  }

  const created = extras.createAdminUser({
    adminId,
    name: finalName,
    passwordHash,
    createdBy: String(req.user?.sub || 'ADMIN'),
  });
  if (!created) throw new HttpError(409, 'An admin account with this ID already exists');

  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(),
    'Alert ID': `ADM-GRANT-${Date.now()}`,
    'Recipient Name': created.name,
    Category: 'SECURITY',
    Title: 'Admin access granted',
    Message: `${req.user?.sub || 'ADMIN'} granted admin access to ${created.admin_id}`,
    'Delivery Status': 'AUDIT',
  });

  res.status(201).json({
    success: true,
    admin: {
      adminId: created.admin_id,
      name: created.name,
      active: Boolean(created.active),
      source: 'DATABASE',
      createdBy: created.created_by,
      createdAt: created.created_at,
    },
  });
});

app.post('/api/admin/admins/:adminId/status', requireRole('ADMIN'), apiLimiter, (req, res) => {
  const targetId = str(req.params.adminId || '', 80, 'adminId');
  const active = req.body?.active === true;
  const envAdmins = getConfiguredEnvAdmins();
  if (envAdmins.some((e) => e.id.toUpperCase() === targetId.toUpperCase())) {
    throw new HttpError(400, 'Environment-configured primary admins cannot be modified at runtime');
  }
  if (!active && targetId.toUpperCase() === String(req.user?.sub || '').toUpperCase()) {
    throw new HttpError(400, 'Cannot revoke your own active admin access');
  }

  const updated = extras.setAdminUserActive(targetId, active);
  if (!updated) throw new HttpError(404, 'Admin account not found');

  appendSheetRow('Alerts_Notifications', {
    Timestamp: now(),
    'Alert ID': `ADM-STAT-${Date.now()}`,
    'Recipient Name': updated.name,
    Category: 'SECURITY',
    Title: active ? 'Admin access restored' : 'Admin access revoked',
    Message: `${req.user?.sub || 'ADMIN'} set ${updated.admin_id} active=${active}`,
    'Delivery Status': 'AUDIT',
  });

  res.json({
    success: true,
    admin: {
      adminId: updated.admin_id,
      name: updated.name,
      active: Boolean(updated.active),
      source: 'DATABASE',
      createdBy: updated.created_by,
      createdAt: updated.created_at,
    },
  });
});

/* ---------------- Live SQLite Backup (VACUUM INTO) ---------------- */
app.post('/api/admin/db/backup', requireRole('ADMIN'), async (req, res) => {
  const result = createSqliteBackup();
  const cloudSync = await flushTursoSnapshotNow(db, DB_FILE_PATH);
  res.json({ success: true, fileName: result.fileName, backupCount: result.backupCount, cloudSync });
});

/* ---------------- Admin Live Diagnostics ---------------- */
app.get('/api/admin/health', requireRole('ADMIN'), apiLimiter, (req, res) => {
  const walPath = `${DB_FILE_PATH}-wal`;
  let walBytes = 0;
  try {
    if (fs.existsSync(walPath)) {
      walBytes = fs.statSync(walPath).size;
    }
  } catch {}

  const backupsDir = path.join(DATA_DIR, 'backups');
  let lastBackupFile = null;
  let lastBackupAt = null;
  try {
    if (fs.existsSync(backupsDir)) {
      const files = fs.readdirSync(backupsDir)
        .filter((f) => f.endsWith('.db'))
        .map((f) => {
          const fp = path.join(backupsDir, f);
          const st = fs.statSync(fp);
          return { file: f, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (files.length > 0) {
        lastBackupFile = files[0].file;
        lastBackupAt = Math.round(files[0].mtimeMs);
      }
    }
  } catch {}

  res.json({
    activeSseClients: sseClients.size,
    liveRoutes: liveBus.size,
    staleRoutes: [...staleFlag],
    walBytes,
    lastBackupFile,
    lastBackupAt,
    tursoSync: getTursoSyncStatus(),
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
  });
});

/* ---------------- static frontend + SPA fallback ---------------- */
app.use(express.static(distPath, {
  maxAge: '1h',
  setHeaders: (res, f) => { if (/(index\.html|sw\.js|\.webmanifest)$/.test(f)) res.set('Cache-Control', 'no-store'); },
}));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
  if (req.path.startsWith('/assets/') || /\.(js|css|json|png|jpe?g|gif|ico|svg|woff2?|map)$/i.test(req.path)) return res.status(404).type('text/plain').send('Not found');
  res.set('Cache-Control', 'no-store').sendFile(path.join(distPath, 'index.html'));
});

/* ---------------- errors: never echo internals ---------------- */
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(err.status ?? 400).json({ error: 'Invalid request body' });
  console.error('[api] unhandled:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const isMainModule = Boolean(process.argv[1] && path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase());
let server = null;

if (isMainModule) {
  server = app.listen(PORT, () => console.log(`[TransitPulse] listening on port ${PORT} (${IS_PROD ? 'production' : 'development'})`));
  server.on('error', (err) => { console.error('[TransitPulse] server error:', err.code === 'EADDRINUSE' ? `port ${PORT} already in use` : err); process.exit(1); });
  let shuttingDown = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const hardTimeout = setTimeout(() => process.exit(1), 9500);
    hardTimeout.unref();
    for (const c of sseClients) { try { c.res.end(); } catch {} }
    sseClients.clear();
    await new Promise((resolve) => {
      if (!server) return resolve();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    try {
      await Promise.race([
        flushTursoSnapshotNow(db, DB_FILE_PATH),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
    } catch {}
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch {}
    clearTimeout(hardTimeout);
    process.exit(0);
  });
}

export { app, server, sseClients, usedStreamTickets, liveBus, staleFlag, tileCache, isPlanLocked, getFirstDepartureUtcMs };
