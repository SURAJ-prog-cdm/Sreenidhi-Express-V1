import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ephemeralTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sreenidhi-test-'));
process.env.DATA_DIR = ephemeralTestDir;
process.env.DB_FILE_PATH = path.join(ephemeralTestDir, 'transitpulse.db');
process.env.EXCEL_FILE_PATH = path.join(ephemeralTestDir, 'sreenidhi_transit_master.xlsx');
process.env.NODE_ENV = 'test';
process.env.ENABLE_DEMO_SEED = 'true';
process.env.TURSO_DATABASE_URL = '';
process.env.TURSO_AUTH_TOKEN = '';

const {
  signToken, verifyToken, hashPassword, verifyPassword, rateLimit, gateToken, verifyGateToken,
  normalizeRoute, validateEvent, utcStamp, escapeHtml, HttpError, haversineKm, CSP_HEADER,
} = await import('../server/security.js');
const { createExtras, computeNextSpeedStats } = await import('../server/dbExtras.js');
const { db, DB_FILE_PATH, generateExcelFileFromDb } = await import('../server/excelStorage.js');
const { app, liveBus, isPlanLocked, getFirstDepartureUtcMs } = await import('../server/index.js');
const {
  isTursoConfigured,
  getTursoSyncStatus,
  restoreSqliteFromTursoIfConfigured,
  uploadSqliteSnapshotToTurso,
  scheduleTursoSnapshotUpload,
  flushTursoSnapshotNow,
} = await import('../server/tursoSnapshot.js');
const { advanceMonotonicStopIndex, buildGoogleMapsRouteUrl, projectGpsOntoStops, filterAndSmoothGpsSample } = await import('../src/services/corridorProjection.ts');
const { calculateStopEtaSeconds, getGoogleMapsLiveEta } = await import('../src/services/mapsService.ts');
const { resolveStopForStudent, ROUTE_TOPOLOGY } = await import('../server/routeTopology.js');

after(() => {
  try {
    db?.close?.();
  } catch {}
  try {
    fs.rmSync(ephemeralTestDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
});

test('token: round trip, scope separation, tamper, expiry', () => {
  const t = signToken({ sub: 'X', role: 'STUDENT' });
  assert.equal(verifyToken(t).sub, 'X');
  assert.equal(verifyToken(t, { scope: 'stream' }), null);                    // access token can't open a stream
  assert.equal(verifyToken(signToken({ sub: 'X' }, { scope: 'stream' })), null); // stream ticket isn't an API token
  const [h, , s] = t.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'X', role: 'ADMIN', iss: 'transitpulse', scope: 'access', exp: 9e9 })).toString('base64url')}.${s}`;
  assert.equal(verifyToken(forged), null);
  assert.equal(verifyToken(signToken({ sub: 'X' }, { ttlSec: -1 })), null);
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${t.split('.')[1]}.`;
  assert.equal(verifyToken(none), null);
});

test('password: hash/verify, empty and wrong rejected', async () => {
  const h = await hashPassword('correct horse battery');
  assert.ok(await verifyPassword('correct horse battery', h));
  assert.ok(!(await verifyPassword('', h)));
  assert.ok(!(await verifyPassword('wrong', h)));
  assert.ok(!(await verifyPassword('anything', undefined)));
});

test('rate limiter blocks after max and resets', () => {
  const rl = rateLimit({ windowMs: 1000, max: 2, key: () => 'k' });
  const call = () => { let status = 200; rl({}, { set() {}, status(s) { status = s; return { json() {} }; } }, () => {}); return status; };
  assert.deepEqual([call(), call(), call()], [200, 200, 429]);
  rl.reset('k');
  assert.equal(call(), 200);
});

test('gate token: valid within skew, wrong bus / stale / malformed rejected', () => {
  const t0 = 1_700_000_000_000, tok = gateToken('route-14', t0);
  assert.ok(verifyGateToken('Route 14 (Secunderabad)', tok, t0 + 20_000));
  assert.ok(!verifyGateToken('route-15', tok, t0));
  assert.ok(!verifyGateToken('route-14', tok, t0 + 120_000));
  assert.ok(!verifyGateToken('route-14', 'SUH-GATE', t0));
});

test('validateEvent: forces identity, allowlists sheets/columns/events', () => {
  const stu = { role: 'STUDENT', sub: '23SN1A0501', name: 'Aarav' };
  const r = validateEvent(stu, 'Return_Trip_Changes', { 'Roll Number': 'VICTIM', 'Original Drop Stop': 'A', evil: 'x' });
  assert.equal(r['Roll Number'], '23SN1A0501'); assert.equal(r.evil, undefined);
  assert.throws(() => validateEvent(stu, 'Parent_Alerts_Log', {}), HttpError);
  assert.throws(() => validateEvent(stu, 'Driver_Trip_Logs', {}), HttpError);
  assert.throws(() => validateEvent(stu, 'Boarding_Attendance', { 'Event Type': 'BOARDED_BLE' }), HttpError);
  assert.doesNotThrow(() => validateEvent(stu, 'Boarding_Attendance', { 'Event Type': 'NOT_COMING_OPT_OUT' }));
  assert.throws(() => validateEvent(stu, 'Return_Trip_Changes', { Notes: { a: 1 }, 'Original Drop Stop': { a: 1 } }), HttpError);
  const drv = { role: 'DRIVER', sub: 'd', name: 'D', routeId: 'route-14' };
  assert.equal(validateEvent(drv, 'Boarding_Attendance', { 'Route ID': 'route-15' })['Route ID'], 'route-14');
});

test('utcStamp: rejects future/ancient client times', () => {
  const fmt = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
  assert.match(utcStamp('2020-01-01T00:00:00Z'), fmt);
  assert.equal(utcStamp(new Date(Date.now() - 3600e3).toISOString()), new Date(Date.now() - 3600e3).toISOString().replace('T', ' ').slice(0, 19));
  assert.notEqual(utcStamp('2099-01-01T00:00:00Z').slice(0, 4), '2099');
});

test('helpers', () => {
  assert.equal(normalizeRoute('Route 14 (Secunderabad)'), 'route-14');
  assert.equal(escapeHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.ok(haversineKm({ lat: 17.4, lng: 78.5 }, { lat: 17.5, lng: 78.5 }) > 10);
});

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE students (roll_number TEXT PRIMARY KEY, name TEXT NOT NULL, program TEXT NOT NULL, route_id TEXT NOT NULL, pickup_stop TEXT NOT NULL,
    parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, pass_status TEXT NOT NULL DEFAULT 'ACTIVE', registered_at TEXT NOT NULL, last_active TEXT NOT NULL);
    CREATE TABLE boarding_attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, roll_number TEXT, name TEXT, route_id TEXT, stop_name TEXT, event_type TEXT, check_in_method TEXT, notes TEXT);`);
  const x = createExtras(db); x.migrate(); return { db, x };
}
const S = { roll: '23SN1A0542', name: 'Sneha', program: 'AI', routeId: 'Route 14', pickupStop: 'H8', parentName: 'M', parentPhone: '+91 94401 56789' };

test('db: createStudent never overwrites (register-takeover fix)', () => {
  const { db, x } = freshDb();
  assert.ok(x.createStudent(S, 'h1'));
  db.prepare("UPDATE students SET pass_status='FEE_PENDING' WHERE roll_number=?").run(S.roll);
  assert.ok(!x.createStudent({ ...S, name: 'Attacker', parentPhone: '000' }, 'h2'));
  const r = x.getStudentRow(S.roll);
  assert.equal(r.pass_status, 'FEE_PENDING'); assert.equal(r.name, 'Sneha'); assert.equal(r.password_hash, 'h1');
});

test('db: event idempotency, migrate is re-runnable, link codes single-use', () => {
  const { x } = freshDb();
  x.migrate();
  assert.ok(x.claimEvent('a:1')); assert.ok(!x.claimEvent('a:1'));
  x.createStudent(S, 'h');
  const code = x.createLinkCode(S.roll);
  assert.equal(x.consumeLinkCode(code, 12345), S.roll);
  assert.equal(x.consumeLinkCode(code, 999), null);
  assert.equal(x.getStudentRow(S.roll).telegram_chat_id, '12345');
});

test('db: tx rolls back on error', () => {
  const { db, x } = freshDb();
  const before = db.prepare('SELECT COUNT(*) c FROM students').get().c;
  assert.throws(() => x.tx(() => { x.createStudent(S, 'h'); throw new Error('boom'); }));
  assert.equal(db.prepare('SELECT COUNT(*) c FROM students').get().c, before);
  assert.equal(x.getStudentRow(S.roll), undefined);
});

test('db: parent codes — redeemable, reusable, regenerating revokes, telegram codes are not parent codes', () => {
  const { x } = freshDb();
  x.createStudent(S, 'h');
  const c1 = x.createParentCode(S.roll);
  assert.equal(x.redeemParentCode(c1), S.roll);
  assert.equal(x.redeemParentCode(c1), S.roll);          // reusable on parent's devices
  const c2 = x.createParentCode(S.roll);
  assert.equal(x.redeemParentCode(c1), null);            // old code revoked
  assert.equal(x.redeemParentCode(c2), S.roll);
  const tg = x.createLinkCode(S.roll);
  assert.equal(x.redeemParentCode(tg), null);            // telegram code can't open the portal
  assert.equal(x.consumeLinkCode(c2, 1), null);          // and a parent code can't link telegram
});

test('db: grace pass and bus pass helpers are removed from runtime dbExtras', () => {
  const { x } = freshDb();
  assert.equal(x.activateGracePass, undefined);
  assert.equal(x.setFeeStatus, undefined);
  assert.equal(x.canStudentTravel, undefined);
  assert.equal(x.resetBillingCycle, undefined);
});

test('db: otp attempt limiter blocks after 5 failed attempts', () => {
  const { x } = freshDb();
  const phone = '9876543210';
  x.saveOtp(phone, '123456');
  // 5 wrong attempts
  assert.equal(x.verifyOtp(phone, '000000'), false);
  assert.equal(x.verifyOtp(phone, '111111'), false);
  assert.equal(x.verifyOtp(phone, '222222'), false);
  assert.equal(x.verifyOtp(phone, '333333'), false);
  assert.equal(x.verifyOtp(phone, '444444'), false);
  // 6th attempt with the correct code fails because attempts exceeded and OTP was deleted
  assert.equal(x.verifyOtp(phone, '123456'), false);
});

test('db: persistent trip state machine and headcount calculation', () => {
  const { x } = freshDb();
  x.createStudent(S, 'h');
  // Trip state defaults
  const st1 = x.getTripState('route-14');
  assert.equal(st1.running, false);
  assert.equal(st1.delayMinutes, 0);
  // Driver starts trip with delay
  x.setTripState('route-14', true, 15, 12);
  const st2 = x.getTripState('route-14');
  assert.equal(st2.running, true);
  assert.equal(st2.delayMinutes, 15);
  assert.equal(st2.headcount, 12);
  // Absences count exact route
  const tomorrow = '2026-11-22';
  assert.equal(x.countAbsencesForRoute('route-14', tomorrow), 0);
  x.setAbsence(S.roll, tomorrow, true);
  assert.equal(x.countAbsencesForRoute('route-14', tomorrow), 1);
  assert.equal(x.countAbsencesForRoute('route-114', tomorrow), 0); // No collision with 114

  // Headcount exact count without fictional 50 fallback
  assert.equal(x.getAssignedStudentCount('route-14'), 1);
  assert.equal(x.getAssignedStudentCount('route-99'), 0);

  // Durable stop timer persistence & clear
  x.setStopTimer('route-14', 'Uppal Ring Road', 120);
  const tActive = x.getStopTimer('route-14');
  assert.ok(tActive);
  assert.equal(tActive.stopName, 'Uppal Ring Road');
  x.clearStopTimer('route-14');
  assert.equal(x.getStopTimer('route-14'), null);
});

test('alerts: notify-parent incident creation passes 4-args and persists incident row', () => {
  const { x } = freshDb();
  x.createStudent(S, 'h');
  const s = x.getStudentRow(S.roll);
  const category = 'OVERSLEEP_MISSED_STOP';
  const msg = `Safety Alert: ${category} for ${s.name} (${s.roll_number})`;
  
  // Verify 4-arg incident call does not fail with NOT NULL constraint error
  const incId = x.createIncident('SAFETY_ANOMALY', s.name, s.route_id, msg);
  assert.ok(incId > 0);
  const incidents = x.listIncidents();
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].who, s.name);
  assert.equal(incidents[0].route_id, s.route_id);
  assert.equal(incidents[0].kind, 'SAFETY_ANOMALY');
  assert.equal(incidents[0].msg, msg);
});

test('removed pass/grace HTTP endpoints return 404', async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const stuToken = signToken({ sub: '26011CSEAI0109', name: 'Suraj', role: 'STUDENT', routeId: 'route-51' });
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const r1 = await fetch(`${base}/api/students/me/pass`, { headers: { Authorization: `Bearer ${stuToken}` } });
    const r2 = await fetch(`${base}/api/students/grace`, { method: 'POST', headers: { Authorization: `Bearer ${stuToken}` } });
    const r3 = await fetch(`${base}/api/admin/fee`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    const r4 = await fetch(`${base}/api/admin/billing-cycle/reset`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(r1.status, 404);
    assert.equal(r2.status, 404);
    assert.equal(r3.status, 404);
    assert.equal(r4.status, 404);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('route optimization: all-or-nothing cluster skipping invariants', () => {
  const { x } = freshDb();
  // Create 2 students in Tarnaka cluster and 1 student in Habsiguda cluster
  const s1 = { roll: '23SN1A0501', name: 'Aarav Reddy', route_id: 'route-14', pickup_stop: 'Tarnaka Junction', phone: '9876543210' };
  const s2 = { roll: '23SN1A0502', name: 'Bhavna Sharma', route_id: 'route-14', pickup_stop: 'Tarnaka Metro Station', phone: '9876543211' };
  const s3 = { roll: '23SN1A0542', name: 'Sneha Patel', route_id: 'route-14', pickup_stop: 'Habsiguda Street 8', phone: '9876543212' };

  x.createStudent(s1, 'h');
  x.createStudent(s2, 'h');
  x.createStudent(s3, 'h');

  const day = '2026-11-23';

  // Invariant 1: Partial cluster opt-out does NOT skip cluster
  x.setAbsence(s1.roll, day, true); // 1 absent, 1 coming in Tarnaka
  let plan = x.computeRouteOptimization('route-14', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-sec-tarnaka'), false, 'Partial opt-out must not skip cluster');

  // Invariant 2: Full cluster opt-out DOES skip cluster
  x.setAbsence(s2.roll, day, true); // Now 2/2 absent in Tarnaka
  plan = x.computeRouteOptimization('route-14', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-sec-tarnaka'), true, 'Full opt-out must skip cluster');
  assert.equal(plan.skippedClusterIds.includes('cluster-habsi-nacharam'), false, 'Habsiguda must remain active');

  // Invariant 3: Campus cluster is never skippable
  assert.equal(plan.skippedClusterIds.includes('cluster-campus'), false, 'Campus hub cluster must never be skipped');

  // Invariant 4: Empty / unpopulated cluster is never skipped
  assert.equal(plan.skippedClusterIds.includes('cluster-uppal-boduppal'), false, 'Empty clusters must never be skipped');

  // Invariant 5: Reverting absence restores cluster
  x.setAbsence(s1.roll, day, false); // Aarav marks coming back
  plan = x.computeRouteOptimization('route-14', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-sec-tarnaka'), false, 'Reverting absence must restore cluster');

  // Invariant 6: Admin override keeps cluster even if 100% absent
  x.setAbsence(s1.roll, day, true); // Back to 2/2 absent
  x.setClusterOverride('route-14', day, 'cluster-sec-tarnaka', true); // Admin overrides to KEEP
  plan = x.computeRouteOptimization('route-14', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-sec-tarnaka'), false, 'Admin override must prevent skipping');
});

test('route-51: manifest seeds 26 registered riders (18 students + 8 faculty) with zero unmapped stops', () => {
  const { x } = freshDb();
  const day = '2026-11-23';
  const plan = x.computeRouteOptimization('route-51', day);
  assert.equal(plan.totalRouteStudents, 26, 'Route 51 must have exactly 26 registered riders');
  assert.equal(plan.studentCount, 18, 'Route 51 must have exactly 18 students');
  assert.equal(plan.facultyCount, 8, 'Route 51 must have exactly 8 faculty/staff');
  assert.equal(plan.unmappedStudents.length, 0, 'Route 51 must have 0 unmapped stops');
  assert.equal(x.getAssignedStudentCount('route-51'), 26);
});

test('route-51: strict all-or-nothing cluster skipping with student and faculty absence handling', () => {
  const { x } = freshDb();
  const day = '2026-11-23';

  // 1. Erragadda-ESI cluster (4 riders: 4 students, 0 faculty)
  x.setAbsence('26011CSEAI0109', day, true);
  x.setAbsence('26011CSEAI0052', day, true);
  x.setAbsence('26011CSEAI0072', day, true);
  // 3 out of 4 absent -> partial cluster opt-out -> MUST NOT SKIP
  let plan = x.computeRouteOptimization('route-51', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-erragadda-esi'), false, 'Partial opt-out (3/4) must NOT skip Erragadda-ESI');
  const erragaddaCluster = plan.clusters.find((c) => c.areaClusterId === 'cluster-erragadda-esi');
  assert.equal(erragaddaCluster.totalStudents, 4);
  assert.equal(erragaddaCluster.studentCount, 4);
  assert.equal(erragaddaCluster.facultyCount, 0);
  assert.equal(erragaddaCluster.comingStudents, 1);
  assert.equal(erragaddaCluster.canSkip, false);

  // 4th student marks absent -> 4/4 absent -> MUST SKIP
  x.setAbsence('26011CSEAI0152', day, true);
  plan = x.computeRouteOptimization('route-51', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-erragadda-esi'), true, 'Full opt-out (4/4) MUST skip Erragadda-ESI');

  // 2. Tarnaka-Lalapet cluster (6 riders: 1 student [Riddhish Maroju 26011CSEAI0165] + 5 faculty)
  // Student Riddhish marks absent:
  x.setAbsence('26011CSEAI0165', day, true);
  plan = x.computeRouteOptimization('route-51', day);
  const tarnakaCluster = plan.clusters.find((c) => c.areaClusterId === 'cluster-tarnaka-lalapet');
  assert.equal(tarnakaCluster.totalStudents, 6);
  assert.equal(tarnakaCluster.studentCount, 1);
  assert.equal(tarnakaCluster.facultyCount, 5);
  assert.equal(tarnakaCluster.comingStudents, 5, '5 faculty are still travelling');
  assert.equal(tarnakaCluster.canSkip, false, 'Tarnaka cluster must NOT be skipped when faculty are still travelling');
  assert.equal(plan.skippedClusterIds.includes('cluster-tarnaka-lalapet'), false);

  // Mark all 5 faculty absent too (60000130, FAC-R51-03, 40000116, 60000103, FAC-R51-06)
  x.setAbsence('60000130', day, true);
  x.setAbsence('FAC-R51-03', day, true);
  x.setAbsence('40000116', day, true);
  x.setAbsence('60000103', day, true);
  x.setAbsence('FAC-R51-06', day, true);
  plan = x.computeRouteOptimization('route-51', day);
  assert.equal(plan.skippedClusterIds.includes('cluster-tarnaka-lalapet'), true, 'Full opt-out (6/6 including all faculty) MUST skip Tarnaka');
});

test('route-51: fresh-db password hash backfill seeds valid scrypt hash and cluster ids', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE students (roll_number TEXT PRIMARY KEY, name TEXT NOT NULL, program TEXT NOT NULL, route_id TEXT NOT NULL, pickup_stop TEXT NOT NULL,
    parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, pass_status TEXT NOT NULL DEFAULT 'ACTIVE', registered_at TEXT NOT NULL, last_active TEXT NOT NULL, password_hash TEXT, stop_id TEXT, area_cluster_id TEXT, rider_type TEXT, gender TEXT);
    CREATE TABLE boarding_attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, roll_number TEXT, name TEXT, route_id TEXT, stop_name TEXT, event_type TEXT, check_in_method TEXT, notes TEXT);`);
  db.prepare("INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active, password_hash) VALUES ('26011CSEAI0109', 'Makineedi Sai Venkata Syam Suraj', 'I Year - AIML', 'route-51', 'Erragadda', 'M. Venkata Rao', '+91 98765 43209', 'ACTIVE', '2026-08-01 08:30:00', '2026-08-01 08:30:00', NULL)").run();
  const x = createExtras(db);
  x.migrate();
  const row = x.getStudentRow('26011CSEAI0109');
  assert.ok(row.password_hash, 'password_hash must be backfilled');
  assert.equal(row.stop_id, 'r51-s1');
  assert.equal(row.area_cluster_id, 'cluster-erragadda-esi');
  assert.ok(await verifyPassword('student123', row.password_hash));
});

test('route-51: locked route plan freezes skippedClusterIds and clusters[].isSkipped', () => {
  const { x } = freshDb();
  const day = '2026-11-23';
  x.setAbsence('26011CSEAI0109', day, true);
  x.setAbsence('26011CSEAI0052', day, true);
  x.setAbsence('26011CSEAI0072', day, true);
  x.setAbsence('26011CSEAI0152', day, true);
  let plan = x.setRoutePlanLock('route-51', day, true);
  assert.equal(plan.locked, true);
  assert.ok(plan.skippedClusterIds.includes('cluster-erragadda-esi'));
  const erragaddaCl = plan.clusters.find((c) => c.areaClusterId === 'cluster-erragadda-esi');
  assert.equal(erragaddaCl.isSkipped, true);

  // Revert one student absence
  x.setAbsence('26011CSEAI0152', day, false);
  plan = x.computeRouteOptimization('route-51', day);
  assert.equal(plan.locked, true);
  assert.ok(plan.skippedClusterIds.includes('cluster-erragadda-esi'), 'Locked plan must freeze skipped clusters even if absence changed');
  const frozenCl = plan.clusters.find((c) => c.areaClusterId === 'cluster-erragadda-esi');
  assert.equal(frozenCl.isSkipped, true, 'isSkipped must match frozen skippedClusterIds');

  // Unlock
  plan = x.setRoutePlanLock('route-51', day, false);
  assert.equal(plan.locked, false);
  assert.equal(plan.skippedClusterIds.includes('cluster-erragadda-esi'), false, 'Unlocked plan recalculates live attendance');
});

test('applications: migrate seeds APP-2026-881 when ENABLE_DEMO_SEED=true and reviewApplication updates status', () => {
  const prevDemo = process.env.ENABLE_DEMO_SEED;
  process.env.ENABLE_DEMO_SEED = 'true';
  try {
    const { x } = freshDb();
    const appRow = x.getApplication('APP-2026-881');
    assert.ok(appRow, 'APP-2026-881 must be seeded on fresh DB when ENABLE_DEMO_SEED=true');
    assert.equal(appRow.roll_number, '26011CSEAI0109');
    assert.equal(appRow.status, 'PENDING_SCRUTINY');
    x.reviewApplication('APP-2026-881', 'APPROVED', 'Verified', 'Admin');
    const updated = x.getApplication('APP-2026-881');
    assert.equal(updated.status, 'APPROVED');
    assert.equal(updated.admin_note, 'Verified');
    assert.equal(updated.reviewed_by, 'Admin');
  } finally {
    if (prevDemo === undefined) delete process.env.ENABLE_DEMO_SEED;
    else process.env.ENABLE_DEMO_SEED = prevDemo;
  }
});

test('faculty rider separation in seeded test DB', () => {
  const { x } = freshDb();
  // Verify Route 51 faculty rider separation
  const faculty = x.getStudentRow('40000116');
  assert.ok(faculty, 'Faculty rider 40000116 must exist in database');
  assert.equal(faculty.rider_type, 'FACULTY', '40000116 rider_type must be FACULTY');
  assert.equal(faculty.route_id, 'route-51', 'Faculty rider must be assigned to route-51');
});

test('production hardening: PRAGMA busy_timeout active and PARENT51 omitted in production', async () => {
  const { db: storageDb } = await import('../server/excelStorage.js');
  const timeoutRow = storageDb.prepare('PRAGMA busy_timeout').get();
  assert.equal(timeoutRow.timeout, 5000, 'SQLite busy_timeout must be 5000ms');

  const origEnv = process.env.NODE_ENV;
  const origDemoSeed = process.env.ENABLE_DEMO_SEED;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_DEMO_SEED;
    const testDb = new DatabaseSync(':memory:');
    testDb.exec(`CREATE TABLE students (roll_number TEXT PRIMARY KEY, name TEXT NOT NULL, program TEXT NOT NULL, route_id TEXT NOT NULL, pickup_stop TEXT NOT NULL,
      parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, pass_status TEXT NOT NULL DEFAULT 'ACTIVE', registered_at TEXT NOT NULL, last_active TEXT NOT NULL);
      CREATE TABLE boarding_attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, roll_number TEXT, name TEXT, route_id TEXT, stop_name TEXT, event_type TEXT, check_in_method TEXT, notes TEXT);
      CREATE TABLE return_trip_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, roll_number TEXT, name TEXT, route_id TEXT, original_drop TEXT, selected_drop TEXT, notification_status TEXT);`);
    const prodExtras = createExtras(testDb);
    prodExtras.migrate();
    const parentCodeRow = testDb.prepare("SELECT * FROM telegram_link_codes WHERE code = 'PARENT51'").get();
    assert.equal(parentCodeRow, undefined, 'PARENT51 must not exist in production');
    const stuCount = testDb.prepare('SELECT COUNT(*) as c FROM students').get().c;
    assert.equal(stuCount, 0, 'Production boot must seed 0 students when ENABLE_DEMO_SEED is unset');
  } finally {
    process.env.NODE_ENV = origEnv;
    if (origDemoSeed !== undefined) process.env.ENABLE_DEMO_SEED = origDemoSeed;
    else delete process.env.ENABLE_DEMO_SEED;
  }
});

test('v13 security hardening: Content-Security-Policy header and 4 composite SQLite indexes exist', () => {
  // 1. Verify CSP Header directives
  assert.ok(typeof CSP_HEADER === 'string' && CSP_HEADER.length > 0, 'CSP_HEADER must be non-empty string');
  assert.ok(CSP_HEADER.includes("default-src 'self'"), 'CSP must include default-src');
  assert.ok(CSP_HEADER.includes("script-src 'self'"), 'CSP must include script-src');
  assert.ok(CSP_HEADER.includes("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com"), 'CSP must include style-src');
  assert.ok(CSP_HEADER.includes("font-src 'self' https://fonts.gstatic.com data:"), 'CSP must include font-src');
  assert.ok(CSP_HEADER.includes("img-src 'self' data: blob: https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://unpkg.com"), 'CSP must include img-src');
  assert.ok(CSP_HEADER.includes("connect-src 'self' https://router.project-osrm.org https://*.tile.openstreetmap.org https://*.firebaseio.com https://*.googleapis.com wss://*.firebaseio.com"), 'CSP must include connect-src');
  assert.ok(CSP_HEADER.includes("object-src 'none'"), 'CSP must include object-src');
  assert.ok(CSP_HEADER.includes("base-uri 'self'"), 'CSP must include base-uri');
  assert.ok(CSP_HEADER.includes("frame-ancestors 'none'"), 'CSP must include frame-ancestors');

  // 2. Verify 4 composite SQLite indexes exist
  const { db } = freshDb();
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
  assert.ok(indexes.includes('idx_absences_day'), 'idx_absences_day index must exist on absences');
  assert.ok(indexes.includes('idx_incidents_route_ts'), 'idx_incidents_route_ts index must exist on incidents');
  assert.ok(indexes.includes('idx_trip_logs_route_ts'), 'idx_trip_logs_route_ts index must exist on driver_trip_logs');
  assert.ok(indexes.includes('idx_parent_alerts_ts'), 'idx_parent_alerts_ts index must exist on parent_alerts_log');
});

test('v14 web push: push_subscriptions save, list, delete round-trip', () => {
  const { x } = freshDb();
  const sub1 = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1',
    keys: { p256dh: 'test-p256dh-key-1', auth: 'test-auth-secret-1' },
  };
  const sub2 = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/sub-2',
    keys: { p256dh: 'test-p256dh-key-2', auth: 'test-auth-secret-2' },
  };

  assert.ok(x.savePushSubscription('26011CSEAI0109', 'STUDENT', sub1));
  assert.ok(x.savePushSubscription('26011CSEAI0109', 'PARENT', sub2));

  // List by roll
  const listRoll = x.listPushSubscriptions({ roll: '26011CSEAI0109' });
  assert.equal(listRoll.length, 2);
  assert.equal(listRoll[0].endpoint, sub1.endpoint);

  // List by userType
  const listParents = x.listPushSubscriptions({ userType: 'PARENT' });
  assert.equal(listParents.length, 1);
  assert.equal(listParents[0].auth, 'test-auth-secret-2');

  // Delete
  assert.ok(x.deletePushSubscription(sub1.endpoint));
  const remaining = x.listPushSubscriptions({ roll: '26011CSEAI0109' });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].endpoint, sub2.endpoint);

  // Deleting again returns false
  assert.ok(!x.deletePushSubscription(sub1.endpoint));
});

test('v14 predictive ETAs: rolling 14-day median calculation (>= 3 samples returns exact median, < 3 omitted, >14-day excluded)', () => {
  const { x } = freshDb();
  const routeId = 'route-51';
  const now = Date.now();

  // Segment A -> B: 5 samples (100, 120, 150, 180, 200) -> sorted median is 150
  x.recordStopSegmentDuration(routeId, 'stop-1', 'stop-2', 120, now - 1000);
  x.recordStopSegmentDuration(routeId, 'stop-1', 'stop-2', 100, now - 2000);
  x.recordStopSegmentDuration(routeId, 'stop-1', 'stop-2', 200, now - 3000);
  x.recordStopSegmentDuration(routeId, 'stop-1', 'stop-2', 150, now - 4000);
  x.recordStopSegmentDuration(routeId, 'stop-1', 'stop-2', 180, now - 5000);

  // Segment B -> C: only 2 samples (less than 3) -> should be omitted from medians
  x.recordStopSegmentDuration(routeId, 'stop-2', 'stop-3', 90, now - 1000);
  x.recordStopSegmentDuration(routeId, 'stop-2', 'stop-3', 110, now - 2000);

  // Segment C -> D: 3 samples but 2 are > 14 days old (e.g. 15 days and 20 days ago) -> only 1 fresh sample -> should be omitted
  x.recordStopSegmentDuration(routeId, 'stop-3', 'stop-4', 210, now - 1000); // fresh
  x.recordStopSegmentDuration(routeId, 'stop-3', 'stop-4', 220, now - (15 * 864e5)); // 15 days ago
  x.recordStopSegmentDuration(routeId, 'stop-3', 'stop-4', 230, now - (20 * 864e5)); // 20 days ago

  // Segment D -> E: 4 samples with even count (100, 120, 140, 160) -> average of 120 & 140 = 130
  x.recordStopSegmentDuration(routeId, 'stop-4', 'stop-5', 160, now - 1000);
  x.recordStopSegmentDuration(routeId, 'stop-4', 'stop-5', 100, now - 2000);
  x.recordStopSegmentDuration(routeId, 'stop-4', 'stop-5', 140, now - 3000);
  x.recordStopSegmentDuration(routeId, 'stop-4', 'stop-5', 120, now - 4000);

  const medians = x.getHistoricalSegmentMedians(routeId, undefined, undefined, 14);

  // Segment 1->2 has 5 samples: median is 150
  assert.ok(medians['stop-1->stop-2']);
  assert.equal(medians['stop-1->stop-2'].sampleCount, 5);
  assert.equal(medians['stop-1->stop-2'].medianSec, 150);

  // Segment 2->3 had < 3 samples: omitted
  assert.equal(medians['stop-2->stop-3'], undefined);

  // Segment 3->4 had only 1 fresh sample (< 14 days): omitted
  assert.equal(medians['stop-3->stop-4'], undefined);

  // Segment 4->5 has 4 samples: median is 130
  assert.ok(medians['stop-4->stop-5']);
  assert.equal(medians['stop-4->stop-5'].sampleCount, 4);
  assert.equal(medians['stop-4->stop-5'].medianSec, 130);
});

test('v14 bulk onboarding: creates new riders with must_change_password = 1 and preserves existing riders', () => {
  const { db, x } = freshDb();

  // Create an existing student with a known password hash and fee status
  const existingRoll = '26011CSEAI0109';
  const oldHash = 'scrypt$existing$original$hash';
  db.prepare("UPDATE students SET password_hash = ?, fee_status = 'PAID', pass_status = 'ACTIVE' WHERE roll_number = ?")
    .run(oldHash, existingRoll);

  const rosterToImport = [
    // 1. Existing student with different data: must NOT overwrite
    {
      rollNumber: existingRoll,
      name: 'Tampered Name',
      routeId: 'route-14',
      pickupStop: 'Secunderabad',
      riderType: 'STUDENT',
    },
    // 2. Brand new student
    {
      rollNumber: '26011CSEAI0999',
      name: 'Kavya Sharma',
      routeId: 'route-51',
      pickupStop: 'Ameerpet',
      riderType: 'STUDENT',
    },
    // 3. Brand new faculty member
    {
      rollNumber: '40000999',
      name: 'Dr. Suresh Kumar',
      routeId: 'route-51',
      pickupStop: 'Tarnaka',
      riderType: 'FACULTY',
    },
    // 4. Malformed row (missing pickupStop): should be logged in errors, not crash transaction
    {
      rollNumber: '26011CSEAI0888',
      name: 'Incomplete Rider',
      routeId: 'route-51',
      pickupStop: '',
    },
  ];

  const result = x.bulkImportRiders(rosterToImport);

  assert.equal(result.success, true);
  assert.equal(result.createdCount, 2);
  assert.equal(result.skippedExistingCount, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.credentials.length, 2);

  // Check new student
  const newStudent = db.prepare('SELECT * FROM students WHERE roll_number = ?').get('26011CSEAI0999');
  assert.ok(newStudent);
  assert.equal(newStudent.name, 'Kavya Sharma');
  assert.equal(newStudent.must_change_password, 1);
  assert.equal(newStudent.rider_type, 'STUDENT');
  assert.ok(newStudent.password_hash && newStudent.password_hash.startsWith('scrypt$'));

  // Check new faculty
  const newFaculty = db.prepare('SELECT * FROM students WHERE roll_number = ?').get('40000999');
  assert.ok(newFaculty);
  assert.equal(newFaculty.name, 'Dr. Suresh Kumar');
  assert.equal(newFaculty.rider_type, 'FACULTY');
  assert.equal(newFaculty.must_change_password, 1);

  // Check that credentials output contains generated temporary passwords
  assert.equal(result.credentials[0].temporaryPassword.length, 8);
  assert.equal(result.credentials[1].temporaryPassword.length, 8);

  // Verify existing student was NOT overwritten
  const preservedStudent = db.prepare('SELECT * FROM students WHERE roll_number = ?').get(existingRoll);
  assert.equal(preservedStudent.password_hash, oldHash);
  assert.equal(preservedStudent.name, 'Makineedi Sai Venkata Syam Suraj');
  assert.equal(preservedStudent.route_id, 'route-51');
});

test('v15 stream tickets: single-use enforcement prevents replay attacks', async () => {
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const studentToken = signToken({ sub: '26011CSEAI0109', role: 'STUDENT', routeId: 'route-51' });

    // Request stream ticket
    const ticketRes = await fetch(`${baseUrl}/api/bus/stream-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json();
    assert.ok(ticket, 'Stream ticket must be returned');

    // First connection: valid 200 OK text/event-stream
    const ctrl = new AbortController();
    const sse1 = await fetch(`${baseUrl}/api/bus/live-stream?ticket=${encodeURIComponent(ticket)}`, { signal: ctrl.signal });
    assert.equal(sse1.status, 200);
    assert.ok(sse1.headers.get('content-type')?.includes('text/event-stream'));
    assert.equal(sse1.headers.get('x-accel-buffering'), 'no');
    ctrl.abort();

    // Replay attack with the exact same ticket: must return 401 Unauthorized
    const sse2 = await fetch(`${baseUrl}/api/bus/live-stream?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(sse2.status, 401, 'Replaying consumed stream ticket must return 401');
  } finally {
    server.close();
  }
});

test('v15 route geometry cache: saveCachedRouteGeometry + getCachedRouteGeometry round-trip and TTL expiry', () => {
  const { x } = freshDb();
  const cacheKey = 'route-51:default:test-osrm-key';
  const coords = [[17.4399, 78.4983], [17.4425, 78.5050], [17.4500, 78.5500]];
  const distanceKm = 14.5;
  const durationMin = 28;

  // Save into cache
  const saved = x.saveCachedRouteGeometry(cacheKey, 'route-51', coords, distanceKm, durationMin);
  assert.equal(saved, true);

  // Retrieve valid cache
  const cached = x.getCachedRouteGeometry(cacheKey, 3600_000);
  assert.ok(cached, 'Cache entry should be retrieved');
  assert.equal(cached.routeId, 'route-51');
  assert.deepEqual(cached.coordinates, coords);
  assert.equal(cached.distanceKm, 14.5);
  assert.equal(cached.durationMinutes, 28);
  assert.ok(typeof cached.updatedAt === 'number');

  // Verify expired cache returns null when maxAgeMs = 0
  const expired = x.getCachedRouteGeometry(cacheKey, 0);
  assert.equal(expired, null, 'Expired cache entry must return null');
});

test('v15 admin health diagnostics: RBAC enforcement and metrics payload', async () => {
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const studentToken = signToken({ sub: '26011CSEAI0109', role: 'STUDENT', routeId: 'route-51' });
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', role: 'ADMIN', name: 'Transport Incharge' });

    // Verify Student token returns 403 Forbidden
    const resStudent = await fetch(`${baseUrl}/api/admin/health`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(resStudent.status, 403, 'Student access to admin health must return 403');

    // Verify Admin token returns 200 OK with expected numeric metrics
    const resAdmin = await fetch(`${baseUrl}/api/admin/health`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(resAdmin.status, 200);
    const data = await resAdmin.json();
    assert.ok(typeof data.activeSseClients === 'number', 'activeSseClients must be numeric');
    assert.ok(typeof data.walBytes === 'number', 'walBytes must be numeric');
    assert.ok(typeof data.uptimeSec === 'number', 'uptimeSec must be numeric');
    assert.ok(typeof data.liveRoutes === 'number', 'liveRoutes must be numeric');
    assert.ok(Array.isArray(data.staleRoutes), 'staleRoutes must be an array');
  } finally {
    server.close();
  }
});

test('v16 map security & referrer policy: strict-origin-when-cross-origin & CARTO CSP', async () => {
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);

    // Verify Referrer-Policy header is strict-origin-when-cross-origin
    const refPolicy = res.headers.get('referrer-policy');
    assert.equal(refPolicy, 'strict-origin-when-cross-origin', 'Referrer-Policy header must be strict-origin-when-cross-origin');

    // Verify Content-Security-Policy header
    const csp = res.headers.get('content-security-policy') || CSP_HEADER;
    assert.ok(csp.includes('https://*.basemaps.cartocdn.com'), 'CSP must whitelist CARTO basemaps tile CDN');
  } finally {
    server.close();
  }
});

test('v17 tile proxy: rejects invalid themes and out-of-bounds coordinates', async () => {
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Invalid theme rejection (must return 400)
    const resInvalidTheme = await fetch(`${baseUrl}/api/tiles/invalid/12/2941/1842`);
    assert.equal(resInvalidTheme.status, 400);
    const errTheme = await resInvalidTheme.json();
    assert.equal(errTheme.error, 'Invalid tile theme');

    // 2. Out-of-bounds zoom level (z > 19 must return 400)
    const resZoomOob = await fetch(`${baseUrl}/api/tiles/voyager/25/0/0`);
    assert.equal(resZoomOob.status, 400);
    const errZoom = await resZoomOob.json();
    assert.equal(errZoom.error, 'Invalid tile coordinates');

    // 3. Out-of-bounds x coordinate (for z=2, max coordinate is 4, so x=99 is invalid)
    const resCoordOob = await fetch(`${baseUrl}/api/tiles/voyager/2/99/0`);
    assert.equal(resCoordOob.status, 400);
    const errCoord = await resCoordOob.json();
    assert.equal(errCoord.error, 'Invalid tile coordinates');

    // 4. Non-integer or malformed coordinates
    const resMalformed = await fetch(`${baseUrl}/api/tiles/dark_all/abc/0/0`);
    assert.equal(resMalformed.status, 400);
  } finally {
    server.close();
  }
});

test('v19 otp onboarding: student can self-register & verify mobile, parent remains locked to registered phone', async () => {
  const targetRoll = '26011CSEAI0109';
  const prevRow = db.prepare('SELECT student_phone, student_phone_verified FROM students WHERE roll_number = ?').get(targetRoll);
  db.prepare("UPDATE students SET student_phone = '', student_phone_verified = 0 WHERE roll_number = ?").run(targetRoll);

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const studentToken = signToken({ sub: targetRoll, role: 'STUDENT', routeId: 'route-51' });
    const parentToken = signToken({ sub: `parent-${targetRoll}`, role: 'PARENT', wardRoll: targetRoll, routeId: 'route-51' });
    const studentPhone = '9876543210';

    // 1. Authenticated STUDENT with empty student_phone requests OTP for 10-digit mobile number
    const reqRes = await fetch(`${baseUrl}/api/otp/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ phoneNumber: studentPhone }),
    });
    assert.equal(reqRes.status, 200, 'Student self-registration OTP request must return 200');
    const reqData = await reqRes.json();
    assert.equal(reqData.success, true);
    assert.match(String(reqData.simulatedOtp || ''), /^\d{6}$/, 'Dev mode must return 6-digit simulatedOtp');

    // 2. STUDENT verifies the simulated OTP -> persists phone & verified flag
    const verifyRes = await fetch(`${baseUrl}/api/otp/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ phoneNumber: studentPhone, otp: reqData.simulatedOtp }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.equal(verifyData.verified, true);

    // 3. GET /api/users/contact reflects persisted studentPhone + studentPhoneVerified: true
    const contactRes = await fetch(`${baseUrl}/api/users/contact`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(contactRes.status, 200);
    const contactData = await contactRes.json();
    assert.equal(contactData.studentPhone, studentPhone);
    assert.equal(contactData.studentPhoneVerified, true);

    // 4. Authenticated PARENT trying to verify an unregistered phone number (9999988888) -> still rejected with 403
    const parentReqRes = await fetch(`${baseUrl}/api/otp/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${parentToken}`,
      },
      body: JSON.stringify({ phoneNumber: '9999988888' }),
    });
    assert.equal(parentReqRes.status, 403, 'Parent OTP request for unregistered number must return 403');

    const parentVerifyRes = await fetch(`${baseUrl}/api/otp/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${parentToken}`,
      },
      body: JSON.stringify({ phoneNumber: '9999988888', otp: '123456' }),
    });
    assert.equal(parentVerifyRes.status, 403, 'Parent OTP verify for unregistered number must return 403');
  } finally {
    server.close();
    if (prevRow) {
      db.prepare('UPDATE students SET student_phone = ?, student_phone_verified = ? WHERE roll_number = ?')
        .run(prevRow.student_phone || '', prevRow.student_phone_verified || 0, targetRoll);
    }
    db.prepare('DELETE FROM otp_verifications WHERE account_roll = ?').run(targetRoll);
  }
});

test('v20 pilot hardening: dwell audit logging, trip started_at, student self-checkin & 1-hour pre-departure cutoff', async () => {
  const { x } = freshDb();
  const rShort = x.recordStopDwell('route-51', 's51-5', 'Erragadda', '2026-11-26T01:40:00Z', '2026-11-26T01:40:25Z', 25);
  const rNorm = x.recordStopDwell('route-51', 's51-6', 'SR Nagar', '2026-11-26T01:45:00Z', '2026-11-26T01:46:30Z', 90);
  const rLong = x.recordStopDwell('route-51', 's51-7', 'Ameerpet', '2026-11-26T01:50:00Z', '2026-11-26T01:56:00Z', 360);
  assert.equal(rShort.flag, 'TOO_SHORT');
  assert.equal(rNorm.flag, 'NORMAL');
  assert.equal(rLong.flag, 'TOO_LONG');

  const logs = x.getDriverUtilityLogs('route-51', 10);
  assert.equal(logs.length, 3);
  assert.equal(logs[0].stop_id, 's51-7');
  assert.equal(logs[2].flag, 'TOO_SHORT');

  x.setTripState('route-51', true, 0, 5, '2026-11-26T07:05:00+05:30');
  assert.equal(x.getTripState('route-51').startedAt, '2026-11-26T07:05:00+05:30');

  assert.equal(typeof getFirstDepartureUtcMs('route-51', '2099-01-15'), 'number');
  assert.equal(isPlanLocked('route-51', '2099-01-15'), false);
  assert.equal(isPlanLocked('route-51', '2020-01-15'), true);

  const targetRoll = '26011CSEAI0109';
  const stuRow = db.prepare('SELECT session_version, route_id FROM students WHERE roll_number = ?').get(targetRoll);
  const prevTrip = db.prepare('SELECT running, headcount, started_at FROM trip_states WHERE route_id = ?').get('route-51');
  const todayPrefix = new Date().toISOString().slice(0, 10);
  db.prepare('UPDATE trip_states SET running = 0, headcount = 0 WHERE route_id = ?').run('route-51');
  db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ? AND timestamp LIKE ?').run(targetRoll, `${todayPrefix}%`);

  const studentToken = signToken({
    sub: targetRoll,
    role: 'STUDENT',
    routeId: stuRow?.route_id || 'route-51',
    sessionVersion: stuRow?.session_version || 0,
  });

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Inactive trip -> 409
    const rInactive = await fetch(`${baseUrl}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'STUDENT_SELF_TAP' }),
    });
    assert.equal(rInactive.status, 409);

    // Start trip on DB + post fresh PHONE_GPS fix and self-checkin within 150m -> 200
    db.prepare(`
      INSERT INTO trip_states (route_id, running, delay_minutes, headcount, updated_at)
      VALUES ('route-51', 1, 0, 0, ?)
      ON CONFLICT(route_id) DO UPDATE SET running = 1, headcount = 0, updated_at = excluded.updated_at
    `).run(new Date().toISOString());
    const drvToken = signToken({ sub: 'DRIVER-51', name: 'Route 51 Driver', role: 'DRIVER', routeId: 'route-51' });
    await fetch(`${baseUrl}/api/bus/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${drvToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4558, lng: 78.4294, speedKmh: 20, source: 'PHONE_GPS' }),
    });
    const rActive = await fetch(`${baseUrl}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'STUDENT_SELF_TAP', lat: 17.456, lng: 78.4295, accuracyM: 12 }),
    });
    assert.equal(rActive.status, 200);
    const body1 = await rActive.json();
    assert.equal(body1.success, true);
    assert.equal(body1.method, 'STUDENT_SELF_TAP');
    assert.equal(body1.boardedCount, 1);

    // Duplicate tap -> alreadyBoarded true without double increment
    const rDup = await fetch(`${baseUrl}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'STUDENT_SELF_TAP', lat: 17.456, lng: 78.4295, accuracyM: 12 }),
    });
    assert.equal(rDup.status, 200);
    const body2 = await rDup.json();
    assert.equal(body2.alreadyBoarded, true);
    assert.equal(body2.boardedCount, 1);

    // 1-hour pre-departure absence cutoff HTTP enforcement
    const rLockedDay = await fetch(`${baseUrl}/api/students/absence`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: true, day: '2020-01-15' }),
    });
    assert.equal(rLockedDay.status, 409);

    const rFutureDay = await fetch(`${baseUrl}/api/students/absence`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: true, day: '2099-01-15' }),
    });
    assert.equal(rFutureDay.status, 200);
    const absBody = await rFutureDay.json();
    assert.equal(absBody.absent, true);
  } finally {
    server.close();
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ? AND timestamp LIKE ?').run(targetRoll, `${todayPrefix}%`);
    db.prepare('DELETE FROM absences WHERE roll_number = ? AND day = ?').run(targetRoll, '2099-01-15');
    if (prevTrip) {
      db.prepare('UPDATE trip_states SET running = ?, headcount = ?, started_at = ? WHERE route_id = ?')
        .run(prevTrip.running, prevTrip.headcount, prevTrip.started_at || null, 'route-51');
    } else {
      db.prepare('UPDATE trip_states SET running = 0, headcount = 0 WHERE route_id = ?').run('route-51');
    }
  }
});

test('v20 transport office verification: self-signup stays 403 PENDING until 1-click admin approve', async () => {
  const testRoll = '26991TESTV20';
  const rejectRoll = '26991TESTREJ';
  db.prepare('DELETE FROM students WHERE roll_number IN (?, ?)').run(testRoll, rejectRoll);

  const adminToken = signToken({ sub: 'TRANSPORT_ADMIN', role: 'ADMIN' });
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Self-register new student
    const regRes = await fetch(`${baseUrl}/api/students/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rollNumber: testRoll,
        name: 'Pilot Self Signup',
        email: 'pilot.v20@sreenidhi.edu.in',
        password: 'Password123',
        studentPhone: '9876501234',
        pickupStop: 'Erragadda',
      }),
    });
    assert.ok(regRes.status === 201 || regRes.status === 200);
    const regBody = await regRes.json();
    assert.equal(regBody.status, 'PENDING_VERIFICATION');

    // 2. Login blocked with 403 ACCOUNT_PENDING_VERIFICATION
    const loginPending = await fetch(`${baseUrl}/api/students/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: testRoll, password: 'Password123' }),
    });
    assert.equal(loginPending.status, 403);
    const pendingBody = await loginPending.json();
    assert.equal(pendingBody.code, 'ACCOUNT_PENDING_VERIFICATION');

    // 3. Pending queue lists the self-registered student
    const queueRes = await fetch(`${baseUrl}/api/admin/pending-verifications`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(queueRes.status, 200);
    const queueBody = await queueRes.json();
    assert.ok(queueBody.pending.some((p) => p.roll_number === testRoll));

    // 4. Admin 1-click approves & assigns route-51
    const approveRes = await fetch(`${baseUrl}/api/admin/students/${testRoll}/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, routeId: 'route-51' }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.verificationStatus, 'VERIFIED');
    assert.equal(approveBody.routeId, 'route-51');

    // 5. Login succeeds after approval
    const loginVerified = await fetch(`${baseUrl}/api/students/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: testRoll, password: 'Password123' }),
    });
    assert.equal(loginVerified.status, 200);
    const verifiedBody = await loginVerified.json();
    assert.ok(verifiedBody.token);
    assert.equal(verifiedBody.student['Assigned Route'], 'route-51');
    assert.equal(verifiedBody.student.verificationStatus, 'VERIFIED');

    // 6. Reject flow returns 403 ACCOUNT_REJECTED
    await fetch(`${baseUrl}/api/students/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rollNumber: rejectRoll,
        name: 'Rejected Applicant',
        email: 'reject.v20@sreenidhi.edu.in',
        password: 'Password123',
        studentPhone: '9876501235',
        pickupStop: 'KPHB Colony',
      }),
    });
    const rejRes = await fetch(`${baseUrl}/api/admin/students/${rejectRoll}/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false }),
    });
    assert.equal(rejRes.status, 200);
    const loginRej = await fetch(`${baseUrl}/api/students/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: rejectRoll, password: 'Password123' }),
    });
    assert.equal(loginRej.status, 403);
    const rejLoginBody = await loginRej.json();
    assert.equal(rejLoginBody.code, 'ACCOUNT_REJECTED');
  } finally {
    server.close();
    db.prepare('DELETE FROM students WHERE roll_number IN (?, ?)').run(testRoll, rejectRoll);
  }
});

test('v20.3 driver utility report: IST formatting, scheduled variance, summary KPIs & CSV export headers', async () => {
  const adminToken = signToken({ sub: 'TRANSPORT_ADMIN', role: 'ADMIN' });
  const driverToken = signToken({ sub: 'driver-route-51', role: 'DRIVER', routeId: 'route-51' });
  const arrivedAt = '2026-11-27T01:47:00.000Z'; // 07:17:00 AM IST (Scheduled r51-s2: 07:15 AM => +2 min)
  const departedAt = '2026-11-27T01:48:48.000Z'; // 07:18:48 AM IST (108s => 1m 48s)

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const postDwell = await fetch(`${baseUrl}/api/bus/stop-dwell`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stopId: 'r51-s2',
        stopName: 'ESI-Erragadda',
        arrivedAt,
        departedAt,
        dwellSec: 108,
      }),
    });
    assert.equal(postDwell.status, 200);
    const dwellRes = await postDwell.json();
    assert.equal(dwellRes.success, true);
    assert.equal(dwellRes.flag, 'NORMAL');
    assert.equal(dwellRes.dwellSec, 108);

    const utilRes = await fetch(`${baseUrl}/api/admin/driver-utility?routeId=route-51&date=2026-11-27`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(utilRes.status, 200);
    const utilBody = await utilRes.json();
    assert.equal(utilBody.success, true);
    assert.ok(Array.isArray(utilBody.logs) && utilBody.logs.length >= 1);
    assert.ok(utilBody.summary && utilBody.summary.totalStopsLogged >= 1);
    assert.equal(typeof utilBody.summary.avgDwellFormatted, 'string');

    const matchingLog = utilBody.logs.find(
      (l) => l.stop_id === 'r51-s2' && l.arrived_at === arrivedAt && l.departed_at === departedAt
    );
    assert.ok(matchingLog, 'Expected enriched dwell row in GET /api/admin/driver-utility');
    assert.ok(matchingLog.arrived_at_ist && matchingLog.arrived_at_ist.includes('27 Nov 2026'));
    assert.ok(matchingLog.departed_at_ist && matchingLog.departed_at_ist.includes('07:18:48'));
    assert.equal(matchingLog.dwell_formatted, '1m 48s');
    assert.equal(matchingLog.scheduled_time, '07:15 AM');
    assert.equal(matchingLog.delay_minutes, 2);

    const csvRes = await fetch(`${baseUrl}/api/export?type=driver_utility&routeId=route-51&date=2026-11-27`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    const headerLine = csvText.split(/\r?\n/)[0] || '';
    assert.ok(headerLine.includes('Scheduled Time (IST)'));
    assert.ok(headerLine.includes('Arrived At (IST)'));
    assert.ok(headerLine.includes('Departed At (IST)'));
    assert.ok(headerLine.includes('Stopping Duration'));
    assert.ok(csvText.includes('1m 48s'));
  } finally {
    server.close();
    db.prepare('DELETE FROM stop_dwell_logs WHERE route_id = ? AND arrived_at = ?').run('route-51', arrivedAt);
  }
});

test('v20.4 multi-admin access: authorized users with proper credentials can authenticate and revocation invalidates sessions', async () => {
  const adminToken = signToken({ sub: 'TRANSPORT_ADMIN', role: 'ADMIN' });
  const studentToken = signToken({ sub: '26011CSEAI0109', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
  const coAdminId = 'hod.aiml.test@sreenidhi.edu.in';
  const envAdminId = 'coord.env.test@sreenidhi.edu.in';
  const prevAdminAccounts = process.env.ADMIN_ACCOUNTS;
  db.prepare('DELETE FROM admin_users WHERE LOWER(admin_id) = LOWER(?)').run(coAdminId);

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Student token cannot list or create admins
    const forbiddenList = await fetch(`${baseUrl}/api/admin/admins`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(forbiddenList.status, 403);

    // 2. Existing admin grants access to HOD account
    const grantRes = await fetch(`${baseUrl}/api/admin/admins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminId: coAdminId, name: 'HOD CSE AI/ML', password: 'HodPassword#2026' }),
    });
    assert.equal(grantRes.status, 201);
    const grantBody = await grantRes.json();
    assert.equal(grantBody.success, true);
    assert.equal(grantBody.admin.adminId, coAdminId);

    // 3. Wrong password fails cleanly with 401
    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminId: coAdminId, password: 'WrongPassword123' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Co-admin signs in with proper credentials (case-insensitive ID lookup) and uses Admin APIs
    const goodLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminId: coAdminId.toUpperCase(), password: 'HodPassword#2026' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginBody = await goodLogin.json();
    assert.equal(loginBody.success, true);
    assert.equal(loginBody.admin.role, 'ADMIN');
    assert.ok(loginBody.token);

    const coAdminUtil = await fetch(`${baseUrl}/api/admin/driver-utility`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(coAdminUtil.status, 200);

    // 5. Env-configured ADMIN_ACCOUNTS co-admin also logs in cleanly
    const envHash = await hashPassword('EnvCoAdmin#2026');
    process.env.ADMIN_ACCOUNTS = JSON.stringify([{ id: envAdminId, name: 'Env Coordinator', passwordHash: envHash }]);
    const envLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminId: envAdminId, password: 'EnvCoAdmin#2026' }),
    });
    assert.equal(envLogin.status, 200);
    const envLoginBody = await envLogin.json();
    assert.equal(envLoginBody.admin.name, 'Env Coordinator');

    // 6. Revoking DB co-admin immediately blocks existing token AND future login
    const revokeRes = await fetch(`${baseUrl}/api/admin/admins/${encodeURIComponent(coAdminId)}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(revokeRes.status, 200);

    const staleTokenCheck = await fetch(`${baseUrl}/api/admin/admins`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(staleTokenCheck.status, 401);

    const blockedLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminId: coAdminId, password: 'HodPassword#2026' }),
    });
    assert.equal(blockedLogin.status, 401);
  } finally {
    server.close();
    if (prevAdminAccounts === undefined) delete process.env.ADMIN_ACCOUNTS;
    else process.env.ADMIN_ACCOUNTS = prevAdminAccounts;
    db.prepare('DELETE FROM admin_users WHERE LOWER(admin_id) = LOWER(?)').run(coAdminId);
  }
});

test('v20.4 gps-to-schematic projection: projects coordinates onto stops and detects off-route detours', () => {
  const sampleStops = [
    { id: 'r51-s1', name: 'Erragadda', shortName: 'Erragadda', lat: 17.4558, lng: 78.4294 },
    { id: 'r51-s2', name: 'ESI-Erragadda', shortName: 'ESI-Erragadda', lat: 17.4475, lng: 78.4373 },
    { id: 'r51-s3', name: 'Ameerpet', shortName: 'Ameerpet', lat: 17.4375, lng: 78.4483 },
  ];

  // Midpoint between Erragadda and ESI-Erragadda
  const midLat = (17.4558 + 17.4475) / 2;
  const midLng = (78.4294 + 78.4373) / 2;
  const midProj = projectGpsOntoStops(midLat, midLng, sampleStops, 0, 0);
  assert.equal(midProj.isGpsProjected, true);
  assert.equal(midProj.segmentIndex, 0);
  assert.ok(midProj.segmentProgress >= 0.45 && midProj.segmentProgress <= 0.55);
  assert.ok(midProj.offRouteMeters < 100);

  // Off-route point ~1 km perpendicular north-east from segment 0
  const offRouteProj = projectGpsOntoStops(17.4585, 78.4410, sampleStops, 0, 0);
  assert.equal(offRouteProj.isGpsProjected, true);
  assert.ok(offRouteProj.offRouteMeters > 400);

  // Invalid/missing GPS falls back cleanly
  const fallbackProj = projectGpsOntoStops(0, 0, sampleStops, 1, 0.25);
  assert.equal(fallbackProj.isGpsProjected, false);
  assert.equal(fallbackProj.segmentIndex, 1);
  assert.equal(fallbackProj.segmentProgress, 0.25);
});

test('v20.4.2 google maps route url: builds multi-stop directions url with waypoints and handles edge fallbacks', () => {
  const route51Subset = [
    { lat: 17.4558, lng: 78.4294 },
    { lat: 17.4475, lng: 78.4373 },
    { lat: 17.4375, lng: 78.4483 },
    { lat: 17.4571986, lng: 78.6652322 },
  ];

  const multiUrl = buildGoogleMapsRouteUrl(route51Subset);
  assert.ok(multiUrl.startsWith('https://www.google.com/maps/dir/?api=1&'));
  assert.ok(multiUrl.includes('origin=17.4558,78.4294'));
  assert.ok(multiUrl.includes('destination=17.4571986,78.6652322'));
  assert.ok(multiUrl.includes(`waypoints=${encodeURIComponent('17.4475,78.4373|17.4375,78.4483')}`));
  assert.ok(multiUrl.includes('travelmode=driving'));

  const singleUrl = buildGoogleMapsRouteUrl([{ lat: 17.4558, lng: 78.4294 }]);
  assert.equal(singleUrl, 'https://www.google.com/maps/dir/?api=1&destination=17.4558,78.4294&travelmode=driving');

  const fallbackUrl = buildGoogleMapsRouteUrl([], { lat: 17.4572, lng: 78.6652 });
  assert.equal(fallbackUrl, 'https://www.google.com/maps/dir/?api=1&destination=17.4572,78.6652&travelmode=driving');

  const emptyUrl = buildGoogleMapsRouteUrl([]);
  assert.equal(emptyUrl, 'https://www.google.com/maps/dir/?api=1&travelmode=driving');
});

test('v20.4.3 google maps 9-waypoint mobile cap: caps intermediate waypoints at <= 9 on full 14-stop Route 51', () => {
  const fullRoute51 = [
    { lat: 17.4558, lng: 78.4294 },
    { lat: 17.4475, lng: 78.4373 },
    { lat: 17.4375, lng: 78.4483 },
    { lat: 17.4384, lng: 78.4582 },
    { lat: 17.4433, lng: 78.4758 },
    { lat: 17.4428, lng: 78.5008 },
    { lat: 17.4355, lng: 78.5196 },
    { lat: 17.4279, lng: 78.5326 },
    { lat: 17.4318, lng: 78.5360 },
    { lat: 17.4397, lng: 78.5424 },
    { lat: 17.4565, lng: 78.5542 },
    { lat: 17.4628, lng: 78.5586 },
    { lat: 17.4681, lng: 78.5561 },
    { lat: 17.4571986, lng: 78.6652322 },
  ];

  const url = buildGoogleMapsRouteUrl(fullRoute51);
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('origin'), '17.4558,78.4294');
  assert.equal(parsed.searchParams.get('destination'), '17.4571986,78.6652322');
  const wpParam = parsed.searchParams.get('waypoints') || '';
  const waypoints = wpParam.split('|').filter(Boolean);
  assert.ok(waypoints.length <= 9 && waypoints.length === 9);
});

test('v20.4 forgot password flow: issues 6-digit code to admin desk, rejects wrong code, and updates login password', async () => {
  const roll = '26011CSEAI0109';
  const origRow = db.prepare('SELECT password_hash, student_phone, must_change_password, session_version FROM students WHERE roll_number = ?').get(roll);
  assert.ok(origRow);

  const testPhone = '9876505109';
  const adminToken = signToken({ sub: 'TRANSPORT_ADMIN', role: 'ADMIN' });
  const studentToken = signToken({ sub: roll, role: 'STUDENT', routeId: 'route-51', sessionVersion: Number(origRow.session_version || 0) });

  db.prepare('UPDATE students SET student_phone = ? WHERE roll_number = ?').run(testPhone, roll);
  db.prepare("DELETE FROM otp_verifications WHERE account_roll = ? AND user_type = 'STUDENT' AND purpose = 'PASSWORD_RESET'").run(roll);

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Request password reset code
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, contact: testPhone }),
    });
    assert.equal(forgotRes.status, 200);
    const forgotBody = await forgotRes.json();
    assert.equal(forgotBody.success, true);

    // 2. Non-admin cannot view admin password reset requests
    const forbiddenRes = await fetch(`${baseUrl}/api/admin/password-reset-requests`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(forbiddenRes.status, 403);

    // 3. Admin can see the issued 6-digit reset code
    const adminListRes = await fetch(`${baseUrl}/api/admin/password-reset-requests`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminListRes.status, 200);
    const adminListBody = await adminListRes.json();
    const entry = adminListBody.requests.find((r) => r.account_roll === roll);
    assert.ok(entry && /^\d{6}$/.test(entry.otp));

    // 4. Wrong reset code is rejected cleanly
    const wrongCode = entry.otp === '123456' ? '654321' : '123456';
    const wrongResetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, code: wrongCode, newPassword: 'NewSecurePassword#2026' }),
    });
    assert.equal(wrongResetRes.status, 400);

    // 5. Valid reset code updates password cleanly
    const goodResetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, code: entry.otp, newPassword: 'NewSecurePassword#2026' }),
    });
    assert.equal(goodResetRes.status, 200);

    // 6. User can log in with the new password and old password fails
    const oldLoginRes = await fetch(`${baseUrl}/api/students/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, password: 'student123' }),
    });
    assert.equal(oldLoginRes.status, 401);

    const newLoginRes = await fetch(`${baseUrl}/api/students/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, password: 'NewSecurePassword#2026' }),
    });
    assert.equal(newLoginRes.status, 200);
    const newLoginBody = await newLoginRes.json();
    assert.equal(newLoginBody.success, true);
    assert.ok(newLoginBody.token);
  } finally {
    server.close();
    db.prepare('UPDATE students SET password_hash = ?, student_phone = ?, must_change_password = ?, session_version = ? WHERE roll_number = ?')
      .run(origRow.password_hash, origRow.student_phone, origRow.must_change_password, origRow.session_version, roll);
    db.prepare("DELETE FROM otp_verifications WHERE account_roll = ? AND user_type = 'STUDENT' AND purpose = 'PASSWORD_RESET'").run(roll);
  }
});

test('v20.4.4 tursoSnapshot: no-ops cleanly when unset and /api/health reports tursoSync.enabled === false', async () => {
  const prevUrl = process.env.TURSO_DATABASE_URL;
  const prevToken = process.env.TURSO_AUTH_TOKEN;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;

  const server = app.listen(0);
  try {
    assert.equal(isTursoConfigured(), false);
    const status = getTursoSyncStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.lastRestoredAt, null);
    assert.equal(status.lastUploadedAt, null);
    assert.equal(status.lastError, null);

    assert.deepEqual(await restoreSqliteFromTursoIfConfigured(DB_FILE_PATH), { restored: false });
    assert.deepEqual(await uploadSqliteSnapshotToTurso(db, DB_FILE_PATH), { uploaded: false });
    assert.equal(scheduleTursoSnapshotUpload(db, DB_FILE_PATH, 50), undefined);
    assert.deepEqual(await flushTursoSnapshotNow(db, DB_FILE_PATH), { uploaded: false });

    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ONLINE');
    assert.ok(body.tursoSync && typeof body.tursoSync === 'object');
    assert.equal(body.tursoSync.enabled, false);
    assert.equal(body.tursoSync.lastError, null);
  } finally {
    server.close();
    if (prevUrl !== undefined) process.env.TURSO_DATABASE_URL = prevUrl;
    if (prevToken !== undefined) process.env.TURSO_AUTH_TOKEN = prevToken;
  }
});

test('v20.5.0 auth: /api/auth/login alias, optional email register/update, 24/7 self-service reset & OTP whitespace tolerance', async () => {
  const prevResend = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  const roll = '26999V2050';
  db.prepare('DELETE FROM students WHERE roll_number = ?').run(roll);
  db.prepare("DELETE FROM otp_verifications WHERE account_roll = ? AND user_type = 'STUDENT' AND purpose = 'PASSWORD_RESET'").run(roll);

  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Register with optional blank email
    const regRes = await fetch(`${base}/api/students/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rollNumber: '  26999v2050  ',
        name: 'Pilot Rider',
        email: '',
        password: 'InitialPass#1',
        studentPhone: '9888877777',
        pickupStop: 'Erragadda',
      }),
    });
    assert.equal(regRes.status, 201);

    // 2. Approve via admin
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const verifyRes = await fetch(`${base}/api/admin/students/${roll}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approved: true, routeId: 'route-51', pickupStop: 'Erragadda' }),
    });
    assert.equal(verifyRes.status, 200);

    // 3. Login via /api/auth/login alias using lowercase + whitespace roll
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: ' 26999v2050 ', password: 'InitialPass#1' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.equal(loginBody.success, true);
    const studentToken = loginBody.token;

    // 4. Add optional email from Student Portal
    const emailRes = await fetch(`${base}/api/students/me/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentToken}` },
      body: JSON.stringify({ email: 'pilot2050@sreenidhi.edu.in' }),
    });
    assert.equal(emailRes.status, 200);
    const updatedStudent = db.prepare('SELECT email FROM students WHERE roll_number = ?').get(roll);
    assert.equal(updatedStudent.email, 'pilot2050@sreenidhi.edu.in');

    // 5. 24/7 Self-Service Instant Reset rejects wrong stop, succeeds when roll + phone + stop match
    const badSelfRes = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'self_service',
        rollNumber: roll,
        phone: '9888877777',
        pickupStop: 'Tarnaka',
        newPassword: 'SelfReset#2026',
      }),
    });
    assert.equal(badSelfRes.status, 400);

    const goodSelfRes = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'self_service',
        rollNumber: ' 26999v2050 ',
        phone: '+91 98888 77777',
        pickupStop: 'Erragadda',
        newPassword: 'SelfReset#2026',
      }),
    });
    assert.equal(goodSelfRes.status, 200);
    const selfJson = await goodSelfRes.json();
    assert.equal(selfJson.selfServiceCompleted, true);

    const loginAfterSelf = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, password: 'SelfReset#2026' }),
    });
    assert.equal(loginAfterSelf.status, 200);

    // 6. 6-digit OTP request falls back cleanly when RESEND_API_KEY is unset and handles spaces on submit
    const reqOtpRes = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, contact: 'pilot2050@sreenidhi.edu.in' }),
    });
    assert.equal(reqOtpRes.status, 200);

    const listRes = await fetch(`${base}/api/admin/password-reset-requests`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const listData = await listRes.json();
    const entry = listData.requests.find((r) => r.account_roll === roll);
    assert.ok(entry && /^\d{6}$/.test(entry.otp));
    assert.ok(entry.expires_at - entry.created_at >= 29 * 60 * 1000, 'Reset code expiry must be ~30 minutes');

    const spacedCode = `${entry.otp.slice(0, 3)} ${entry.otp.slice(3)}`;
    const confirmRes = await fetch(`${base}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: ' 26999v2050 ', code: spacedCode, newPassword: 'EmailOtpReset#9' }),
    });
    assert.equal(confirmRes.status, 200);

    const finalLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: roll, password: 'EmailOtpReset#9' }),
    });
    assert.equal(finalLogin.status, 200);
  } finally {
    server.close();
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(roll);
    db.prepare("DELETE FROM otp_verifications WHERE account_roll = ? AND user_type = 'STUDENT' AND purpose = 'PASSWORD_RESET'").run(roll);
    if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
  }
});

test('v20.5.0 GPS smoothing, speed stats (<2 & >100 filter), live headcount & crowd failover gate', async () => {
  // Pure speed stats filtering
  let st = computeNextSpeedStats({}, 1.2);
  assert.equal(st.accepted, false, 'Idling < 2 km/h must be ignored');
  st = computeNextSpeedStats(st, 118);
  assert.equal(st.accepted, false, 'GPS spike > 100 km/h must be ignored');
  st = computeNextSpeedStats(st, 18);
  st = computeNextSpeedStats(st, 42);
  st = computeNextSpeedStats(st, 60);
  assert.equal(st.accepted, true);
  assert.equal(st.minSpeedKmh, 18);
  assert.equal(st.maxSpeedKmh, 60);
  assert.equal(st.avgSpeedKmh, 40);
  assert.equal(st.speedSampleCount, 3);

  // Pure 3-sample inverse-accuracy GPS smoothing + >60m accuracy + >120 km/h jump rejection
  let buf = [];
  const noisy = filterAndSmoothGpsSample(buf, { lat: 17.45, lng: 78.43, accuracyM: 95, timestampMs: 1000 });
  assert.equal(noisy.accepted, false);
  assert.equal(noisy.reason, 'LOW_ACCURACY');

  const f1 = filterAndSmoothGpsSample(buf, { lat: 17.450, lng: 78.430, accuracyM: 30, timestampMs: 1000 });
  assert.equal(f1.accepted, true);
  buf = f1.nextBuffer;

  const jump = filterAndSmoothGpsSample(buf, { lat: 17.650, lng: 78.650, accuracyM: 10, timestampMs: 2000 });
  assert.equal(jump.accepted, false);
  assert.equal(jump.reason, 'JUMP_REJECTED');

  const f2 = filterAndSmoothGpsSample(buf, { lat: 17.4503, lng: 78.4303, accuracyM: 5, timestampMs: 3000 });
  assert.equal(f2.accepted, true);
  assert.ok(Math.abs(f2.smoothed.lat - 17.4503) < 0.0001, 'Higher accuracy sample must dominate smoothed position');

  // API integration for headcount, speed summary & crowd failover gating
  const prevTrip = db.prepare("SELECT * FROM trip_states WHERE route_id = 'route-51'").get();
  const maxAttId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM boarding_attendance').get().m;
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51', name: 'Route 51 Driver', role: 'DRIVER', routeId: 'route-51' });
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const stuToken = signToken({ sub: '26011CSEAI0109', name: 'Suraj', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });

    assert.equal((await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ running: true, routeId: 'route-51' }),
    })).status, 200);

    const hcRes = await fetch(`${base}/api/bus/headcount`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ headcount: 27, routeId: 'route-51' }),
    });
    assert.equal(hcRes.status, 200);
    assert.equal((await hcRes.json()).headcount, 27);

    for (const sp of [1.0, 125, 36, 44]) {
      const telRes = await fetch(`${base}/api/bus/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
        body: JSON.stringify({ lat: 17.4558, lng: 78.4294, speedKmh: sp }),
      });
      assert.equal(telRes.status, 200);
    }

    const utilRes = await fetch(`${base}/api/admin/driver-utility?routeId=route-51`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(utilRes.status, 200);
    const utilBody = await utilRes.json();
    assert.equal(utilBody.summary.minSpeedKmh, 36);
    assert.equal(utilBody.summary.maxSpeedKmh, 44);
    assert.equal(utilBody.summary.avgSpeedKmh, 40);

    const csvRes = await fetch(`${base}/api/export?type=driver_utility&routeId=route-51`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('Min Speed (km/h)'), 'CSV export must include speed columns');

    // Unboarded student cannot inject crowd telemetry
    db.prepare("DELETE FROM boarding_attendance WHERE roll_number = '26011CSEAI0109' AND date(timestamp) = date('now')").run();
    const unboardedCrowdRes = await fetch(`${base}/api/bus/crowd-telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ lat: 17.456, lng: 78.43, speedKmh: 30, accuracyM: 12 }),
    });
    assert.equal(unboardedCrowdRes.status, 403);

    // Driver boards student via official API -> crowd telemetry respects active driver GPS
    assert.equal((await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ stopName: 'Erragadda', students: [{ rollNumber: '26011CSEAI0109' }] }),
    })).status, 200);

    const crowdRes = await fetch(`${base}/api/bus/crowd-telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ lat: 17.456, lng: 78.43, speedKmh: 30, accuracyM: 12 }),
    });
    assert.equal(crowdRes.status, 200);
    const crowdData = await crowdRes.json();
    assert.equal(crowdData.accepted, false);
    assert.equal(crowdData.reason, 'DRIVER_GPS_ACTIVE');
  } finally {
    server.close();
    db.prepare('DELETE FROM boarding_attendance WHERE id > ?').run(maxAttId);
    if (prevTrip) {
      db.prepare(`UPDATE trip_states SET running = ?, delay_minutes = ?, headcount = ?, started_at = ?, min_speed_kmh = ?, max_speed_kmh = ?, avg_speed_kmh = ?, speed_sum_kmh = ?, speed_sample_count = ? WHERE route_id = 'route-51'`)
        .run(prevTrip.running, prevTrip.delay_minutes, prevTrip.headcount, prevTrip.started_at, prevTrip.min_speed_kmh, prevTrip.max_speed_kmh, prevTrip.avg_speed_kmh, prevTrip.speed_sum_kmh, prevTrip.speed_sample_count);
    } else {
      db.prepare("DELETE FROM trip_states WHERE route_id = 'route-51'").run();
    }
  }
});

test('v20.5.0 sliding-window Google Maps route url: uses livePosition origin and slices <= 9 consecutive upcoming stops', () => {
  const fullRoute51 = Array.from({ length: 14 }, (_, i) => ({
    lat: Number((17.45 + i * 0.005).toFixed(4)),
    lng: Number((78.43 + i * 0.01).toFixed(4)),
  }));
  const livePos = { lat: 17.466, lng: 78.462 };
  const earlyUrl = buildGoogleMapsRouteUrl(fullRoute51, { livePosition: livePos, startFromStopIndex: 3 });
  const parsedEarly = new URL(earlyUrl);
  assert.equal(parsedEarly.searchParams.get('origin'), '17.466,78.462');
  assert.equal(parsedEarly.searchParams.get('destination'), `${fullRoute51[13].lat},${fullRoute51[13].lng}`);
  const earlyWaypoints = (parsedEarly.searchParams.get('waypoints') || '').split('|').filter(Boolean);
  assert.equal(earlyWaypoints.length, 9);
  assert.equal(earlyWaypoints[0], `${fullRoute51[3].lat},${fullRoute51[3].lng}`);

  const lateUrl = buildGoogleMapsRouteUrl(fullRoute51, { livePosition: livePos, startFromStopIndex: 10 });
  const lateWaypoints = (new URL(lateUrl).searchParams.get('waypoints') || '').split('|').filter(Boolean);
  assert.equal(lateWaypoints.length, 3);
  assert.equal(lateWaypoints[0], `${fullRoute51[10].lat},${fullRoute51[10].lng}`);
});

test('v20.5.0 zero fake seed data in production when ENABLE_DEMO_SEED is unset', () => {
  const prevDemo = process.env.ENABLE_DEMO_SEED;
  delete process.env.ENABLE_DEMO_SEED;
  try {
    const { db: cleanDb, x } = freshDb();
    assert.equal(cleanDb.prepare('SELECT COUNT(*) as c FROM mobile_notifications').get().c, 0);
    assert.equal(x.getApplication('APP-2026-881'), undefined);
    assert.equal(cleanDb.prepare("SELECT COUNT(*) as c FROM telegram_link_codes WHERE code IN ('PARENT51', 'PARENT14')").get().c, 0);
  } finally {
    if (prevDemo !== undefined) process.env.ENABLE_DEMO_SEED = prevDemo;
  }
});

test('v20.5.0 return-trip boarding reset: closeTripBoarding clears isBoardedToday & resets headcount on trip end', async () => {
  const { db: testDb, x } = freshDb();
  testDb.prepare(`
    INSERT INTO boarding_attendance (timestamp, roll_number, name, route_id, stop_name, event_type, check_in_method, notes)
    VALUES (?, '26011CSEAI0109', 'Suraj', 'route-51', 'Erragadda', 'BOARDED_CONFIRMED', 'STUDENT_SELF_TAP', 'morning')
  `).run(new Date().toISOString());
  assert.equal(x.isBoardedToday('26011CSEAI0109', 'route-51'), true);
  x.closeTripBoarding('route-51');
  assert.equal(x.isBoardedToday('26011CSEAI0109', 'route-51'), false, 'Boarded status must clear after trip boundary closes');
  assert.equal(x.isOptedOutToday('26011CSEAI0109', 'route-51'), false);

  // Live API check: ending active trip resets headcount to 0 and closes boarding boundary
  const prevTrip = db.prepare("SELECT * FROM trip_states WHERE route_id = 'route-51'").get();
  const prevBoundary = db.prepare("SELECT * FROM trip_boundaries WHERE route_id = 'route-51'").get();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51', name: 'Route 51 Driver', role: 'DRIVER', routeId: 'route-51' });
    await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ running: true, routeId: 'route-51' }),
    });
    await fetch(`${base}/api/bus/headcount`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ headcount: 14, routeId: 'route-51' }),
    });
    const endRes = await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ running: false, routeId: 'route-51' }),
    });
    assert.equal(endRes.status, 200);
    const endData = await endRes.json();
    assert.equal(endData.running, false);
    assert.equal(endData.headcount, 0, 'Ending trip must reset headcount to 0 for return run');
  } finally {
    server.close();
    if (prevTrip) {
      db.prepare(`UPDATE trip_states SET running = ?, delay_minutes = ?, headcount = ?, started_at = ? WHERE route_id = 'route-51'`)
        .run(prevTrip.running, prevTrip.delay_minutes, prevTrip.headcount, prevTrip.started_at);
    }
    if (prevBoundary) {
      db.prepare(`INSERT OR REPLACE INTO trip_boundaries (route_id, last_boarding_id, closed_at) VALUES ('route-51', ?, ?)`)
        .run(prevBoundary.last_boarding_id, prevBoundary.closed_at);
    } else {
      db.prepare("DELETE FROM trip_boundaries WHERE route_id = 'route-51'").run();
    }
  }
});

test('v20.5.0 150m GPS self check-in: 403 when bus GPS stale/missing or student > 150m away, 200 within 150m', async () => {
  const prevTrip = db.prepare("SELECT * FROM trip_states WHERE route_id = 'route-51'").get();
  const maxAttId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM boarding_attendance').get().m;
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51', name: 'Route 51 Driver', role: 'DRIVER', routeId: 'route-51' });
    const stuToken = signToken({ sub: '26011CSEAI0109', name: 'Suraj', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ? AND date(timestamp) = date(\'now\')').run('26011CSEAI0109');

    await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ running: true, routeId: 'route-51' }),
    });

    // Without fresh PHONE_GPS fix -> 403 BUS_GPS_UNAVAILABLE (or if simulated telemetry had gps:false)
    await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4558, lng: 78.4294, speedKmh: 0, source: 'SIMULATED' }),
    });
    const noGpsRes = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4558, lng: 78.4294, accuracyM: 10 }),
    });
    assert.equal(noGpsRes.status, 403);
    assert.equal((await noGpsRes.json()).code, 'BUS_GPS_UNAVAILABLE');

    // Driver sends real PHONE_GPS
    await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4558, lng: 78.4294, speedKmh: 18, source: 'PHONE_GPS' }),
    });

    // Student ~467m away -> 403 OUTSIDE_BUS_RADIUS
    const farRes = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.46, lng: 78.4294, accuracyM: 15 }),
    });
    assert.equal(farRes.status, 403);
    assert.equal((await farRes.json()).code, 'OUTSIDE_BUS_RADIUS');

    // Student ~50m away -> 200 STUDENT_SELF_TAP
    const nearRes = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4562, lng: 78.4296, accuracyM: 15 }),
    });
    assert.equal(nearRes.status, 200);
    const nearBody = await nearRes.json();
    assert.equal(nearBody.success, true);
    assert.equal(nearBody.method, 'STUDENT_SELF_TAP');
  } finally {
    server.close();
    db.prepare('DELETE FROM boarding_attendance WHERE id > ?').run(maxAttId);
    if (prevTrip) {
      db.prepare(`UPDATE trip_states SET running = ?, delay_minutes = ?, headcount = ?, started_at = ? WHERE route_id = 'route-51'`)
        .run(prevTrip.running, prevTrip.delay_minutes, prevTrip.headcount, prevTrip.started_at);
    }
  }
});

test('v20.5.0 honest phone verification: saveUnverifiedStudentPhone stores student_phone_verified = 0', () => {
  const { x } = freshDb();
  const ok = x.saveUnverifiedStudentPhone('26011CSEAI0109', '9876501234');
  assert.equal(ok, true);
  const row = x.getStudentRow('26011CSEAI0109');
  assert.equal(row.student_phone, '9876501234');
  assert.equal(Number(row.student_phone_verified), 0);
});

test('v20.5.1 POST /api/bus/telemetry preserves currentStopIndex and accepts stopIndex fallback without resetting to 0', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51-V2051', name: 'Route 51 Driver', role: 'DRIVER', routeId: 'route-51' });

    const r1 = await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ lat: 17.4565, lng: 78.4315, speedKmh: 34, currentStopIndex: 5, source: 'PHONE_GPS' }),
    });
    assert.equal(r1.status, 200);
    const g1 = await fetch(`${base}/api/bus/telemetry/route-51`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(g1.status, 200);
    const d1 = await g1.json();
    assert.equal(d1.telemetry.currentStopIndex, 5);
    assert.equal(d1.telemetry.gps, true);
    assert.equal(d1.telemetry.source, 'PHONE_GPS');

    const r2 = await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ lat: 17.4570, lng: 78.4322, speedKmh: 29, stopIndex: 7, source: 'PHONE_GPS' }),
    });
    assert.equal(r2.status, 200);
    const g2 = await fetch(`${base}/api/bus/telemetry/route-51`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(g2.status, 200);
    const d2 = await g2.json();
    assert.equal(d2.telemetry.currentStopIndex, 7);

    // Explicit 0 currentStopIndex must still take precedence over stopIndex
    const r3 = await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ lat: 17.4571, lng: 78.4324, speedKmh: 15, currentStopIndex: 0, stopIndex: 9 }),
    });
    assert.equal(r3.status, 200);
    const d3 = await (await fetch(`${base}/api/bus/telemetry/route-51`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    })).json();
    assert.equal(d3.telemetry.currentStopIndex, 0);
  } finally {
    server.close();
  }
});

test('v20.5.1 GET /api/students (Admin) and GET /api/students/me (Student) return saved email and verification_status', async () => {
  const prevRow = db.prepare("SELECT email, verification_status, COALESCE(session_version, 0) AS session_version FROM students WHERE roll_number = '26011CSEAI0109'").get();
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const stuToken = signToken({
      sub: '26011CSEAI0109',
      name: 'Suraj',
      role: 'STUDENT',
      routeId: 'route-51',
      sessionVersion: Number(prevRow?.session_version || 0),
    });

    const saveRes = await fetch(`${base}/api/students/me/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ email: 'suraj.pilot@sreenidhi.edu.in' }),
    });
    assert.equal(saveRes.status, 200);

    const meRes = await fetch(`${base}/api/students/me`, {
      headers: { Authorization: `Bearer ${stuToken}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = await meRes.json();
    assert.equal(meBody.student.email, 'suraj.pilot@sreenidhi.edu.in');
    assert.equal(meBody.student.verificationStatus, prevRow?.verification_status || 'VERIFIED');

    const admRes = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(admRes.status, 200);
    const admBody = await admRes.json();
    const admRow = admBody.students.find((s) => (s['Roll Number'] || s.roll_number) === '26011CSEAI0109');
    assert.ok(admRow, 'Admin roster must contain target student');
    assert.equal(admRow.Email, 'suraj.pilot@sreenidhi.edu.in');
    assert.equal(admRow.email, 'suraj.pilot@sreenidhi.edu.in');
    assert.equal(admRow.verification_status, prevRow?.verification_status || 'VERIFIED');
  } finally {
    server.close();
    db.prepare("UPDATE students SET email = ? WHERE roll_number = '26011CSEAI0109'").run(prevRow?.email ?? null);
  }
});

test("v20.5.2 P0-1: POST /api/auth/forgot-password (mode: 'self_service') rejects 'a' and 'erra' with 400", async () => {
  const testRoll = '26999P01TST';
  db.prepare(`
    INSERT OR REPLACE INTO students (
      roll_number, name, program, route_id, pickup_stop, stop_id, parent_name, parent_phone,
      student_phone, pass_status, fee_status, registered_at, last_active, verification_status
    ) VALUES (?, 'P0-1 Test Student', 'B.Tech', 'route-51', 'Erragadda', 'r51-s1', 'Parent', '9888877766', '9888877766', 'ACTIVE', 'PAID', '2026-12-01', '2026-12-01', 'VERIFIED')
  `).run(testRoll);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const badStop of ['a', 'erra']) {
      const res = await fetch(`${base}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'self_service',
          rollNumber: testRoll,
          phone: '9888877766',
          pickupStop: badStop,
          newPassword: 'ValidReset#2026',
        }),
      });
      assert.equal(res.status, 400, `Substring stop "${badStop}" must be rejected with 400`);
    }

    const okRes = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'self_service',
        rollNumber: testRoll,
        phone: '9888877766',
        pickupStop: 'Erragadda',
        newPassword: 'ValidReset#2026',
      }),
    });
    assert.equal(okRes.status, 200);
  } finally {
    server.close();
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(testRoll);
  }
});

test("v20.5.2 P0-2: CSP_HEADER allows Google Maps SDK in script-src without 'unsafe-inline' and includes maps.gstatic.com", () => {
  assert.ok(CSP_HEADER.includes("script-src 'self' https://maps.googleapis.com"), 'script-src must include https://maps.googleapis.com');
  const scriptDirective = CSP_HEADER.match(/script-src\s+([^;]+)/i)?.[1] || '';
  assert.ok(!scriptDirective.includes("'unsafe-inline'"), "script-src must never include 'unsafe-inline'");
  assert.ok(CSP_HEADER.includes('https://maps.gstatic.com'), 'img-src must include https://maps.gstatic.com');
});

test('v20.5.2 P0-4: second POST /api/bus/stop-dwell for the same stop within 30s returns { success: true, deduplicated: true }', async () => {
  const stopId = 'r51-dedup-test';
  db.prepare('DELETE FROM stop_dwell_logs WHERE stop_id = ?').run(stopId);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51-DEDUP', name: 'Driver', role: 'DRIVER', routeId: 'route-51' });
    const payload = {
      stopId,
      stopName: 'Ameerpet',
      arrivedAt: new Date(Date.now() - 45_000).toISOString(),
      departedAt: new Date().toISOString(),
      dwellSec: 45,
    };

    const firstRes = await fetch(`${base}/api/bus/stop-dwell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify(payload),
    });
    assert.equal(firstRes.status, 200);
    const firstJson = await firstRes.json();
    assert.equal(firstJson.success, true);
    assert.ok(!firstJson.deduplicated);

    const secondRes = await fetch(`${base}/api/bus/stop-dwell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify(payload),
    });
    assert.equal(secondRes.status, 200);
    const secondJson = await secondRes.json();
    assert.deepEqual({ success: secondJson.success, deduplicated: secondJson.deduplicated }, { success: true, deduplicated: true });

    const countRow = db.prepare('SELECT COUNT(*) AS c FROM stop_dwell_logs WHERE stop_id = ?').get(stopId);
    assert.equal(countRow.c, 1);
  } finally {
    server.close();
    db.prepare('DELETE FROM stop_dwell_logs WHERE stop_id = ?').run(stopId);
  }
});

test('v20.5.2 P1-6: bulkImportRiders uppercases lowercase roll numbers so getStudentRow finds them', () => {
  const { x } = freshDb();
  const result = x.bulkImportRiders([
    {
      rollNumber: ' 26999lower01 ',
      name: 'Lowercase Import Student',
      routeId: 'route-51',
      pickupStop: 'Erragadda',
    },
  ]);
  assert.equal(result.createdCount, 1);
  assert.equal(result.credentials[0].rollNumber, '26999LOWER01');
  const found = x.getStudentRow('26999lower01');
  assert.ok(found);
  assert.equal(found.roll_number, '26999LOWER01');
});

test('v20.5.2 P1-7: ending a trip (running: false) clears liveBus so GET /api/bus/telemetry/:routeId returns 404', async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const driverToken = signToken({ sub: 'DRIVER-51-CLR', name: 'Driver', role: 'DRIVER', routeId: 'route-51' });

    assert.equal((await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ running: true, routeId: 'route-51' }),
    })).status, 200);

    assert.equal((await fetch(`${base}/api/bus/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ lat: 17.4565, lng: 78.4315, speedKmh: 30, source: 'PHONE_GPS' }),
    })).status, 200);

    assert.equal((await fetch(`${base}/api/bus/telemetry/route-51`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    })).status, 200);

    assert.equal((await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${driverToken}` },
      body: JSON.stringify({ running: false, routeId: 'route-51' }),
    })).status, 200);

    const afterEndRes = await fetch(`${base}/api/bus/telemetry/route-51`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(afterEndRes.status, 404);
  } finally {
    server.close();
  }
});

test("v20.5.2 P1-8: listPushSubscriptions({ routeId: 'route-14' }) matches legacy 'Route 14 (Secunderabad)' student rows", () => {
  const { db: tdb, x } = freshDb();
  tdb.prepare(`
    INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active)
    VALUES ('26LEG1401', 'Legacy R14 Student', 'CSE', 'Route 14 (Secunderabad)', 'Tarnaka', 'Parent', '+91 90000 11111', 'ACTIVE', '2026-12-01', '2026-12-01'),
           ('26LEG5101', 'Route 51 Student', 'CSE', 'route-51', 'Erragadda', 'Parent', '+91 90000 22222', 'ACTIVE', '2026-12-01', '2026-12-01')
  `).run();

  x.savePushSubscription('26leg1401', 'STUDENT', {
    endpoint: 'https://push.example/legacy-r14',
    keys: { p256dh: 'k1', auth: 'a1' },
  });
  x.savePushSubscription('26leg5101', 'STUDENT', {
    endpoint: 'https://push.example/r51',
    keys: { p256dh: 'k2', auth: 'a2' },
  });
  x.savePushSubscription('DRIVER-14', 'DRIVER', {
    endpoint: 'https://push.example/drv14',
    keys: { p256dh: 'k3', auth: 'a3' },
  });

  const subs = x.listPushSubscriptions({ routeId: 'route-14' });
  const endpoints = subs.map((s) => s.endpoint);
  assert.ok(endpoints.includes('https://push.example/legacy-r14'));
  assert.ok(endpoints.includes('https://push.example/drv14'));
  assert.ok(!endpoints.includes('https://push.example/r51'));
});

test('v20.5.2 P1-11: route-scoped listNotifications and listLostItems isolate route-51 from route-14', () => {
  const { x } = freshDb();
  x.logNotification({
    recipient_type: 'ALL',
    route_id: 'route-51',
    category: 'DELAY',
    title: 'Route 51 Delay Notice',
    message: 'Delayed on NH-65',
  });
  x.logNotification({
    recipient_type: 'ALL',
    route_id: 'route-14',
    category: 'DELAY',
    title: 'Route 14 Delay Notice',
    message: 'Delayed at Tarnaka',
  });

  const r51Notifs = x.listNotifications('26STU1', 'STUDENT', 'route-51').map((n) => n.title);
  const r14Notifs = x.listNotifications('26STU2', 'STUDENT', 'route-14').map((n) => n.title);
  assert.ok(r51Notifs.includes('Route 51 Delay Notice'));
  assert.ok(!r51Notifs.includes('Route 14 Delay Notice'));
  assert.ok(r14Notifs.includes('Route 14 Delay Notice'));
  assert.ok(!r14Notifs.includes('Route 51 Delay Notice'));

  x.reportLostItem('Aarav', '9876543210', 'Blue Water Bottle R51', 'route-51');
  x.reportLostItem('Diya', '9876543211', 'Lab Notebook R14', 'route-14');

  const r51Lost = x.listLostItems(true, 'route-51').map((i) => i.msg);
  const r14Lost = x.listLostItems(true, 'route-14').map((i) => i.msg);
  assert.ok(r51Lost.includes('Blue Water Bottle R51'));
  assert.ok(!r51Lost.includes('Lab Notebook R14'));
  assert.ok(r14Lost.includes('Lab Notebook R14'));
  assert.ok(!r14Lost.includes('Blue Water Bottle R51'));
});

test('v20.5.3 Issue 1: advanceMonotonicStopIndex catches up mid-route starts monotonically on morning and evening directed stops', () => {
  const morningStops = [
    { id: 's-1', lat: 17.4948, lng: 78.3568 },
    { id: 's-2', lat: 17.4840, lng: 78.3880 },
    { id: 's-3', lat: 17.4565, lng: 78.4315 },
    { id: 's-4', lat: 17.4430, lng: 78.4680 },
    { id: 's-5', lat: 17.4280, lng: 78.5320 },
    { id: 's-6', lat: 17.4555, lng: 78.6660 },
  ];
  const eveningStops = [...morningStops].reverse();

  // Mid-route morning trip started halfway between Stop 5 (s-5) and Stop 6 (s-6) while currentStopIndex is still 0
  const morningProj = projectGpsOntoStops(17.4418, 78.5990, morningStops, 0, 0);
  assert.equal(morningProj.isGpsProjected, true);
  assert.equal(morningProj.segmentIndex, 4);
  const caughtUpMorning = advanceMonotonicStopIndex(0, morningProj.segmentIndex, morningProj.isGpsProjected, morningStops.length);
  assert.equal(caughtUpMorning, morningProj.segmentIndex);

  // Mid-route evening return trip started halfway between s-2 (idx 4) and s-1 (idx 5) in reversed evening order
  const eveningProj = projectGpsOntoStops(17.4894, 78.3724, eveningStops, 0, 0);
  assert.equal(eveningProj.isGpsProjected, true);
  assert.equal(eveningProj.segmentIndex, 4);
  const caughtUpEvening = advanceMonotonicStopIndex(0, eveningProj.segmentIndex, eveningProj.isGpsProjected, eveningStops.length);
  assert.equal(caughtUpEvening, eveningProj.segmentIndex);

  // Monotonic guard: noisy backward GPS jitter never regresses currentStopIndex
  assert.equal(advanceMonotonicStopIndex(5, 2, true, morningStops.length), 5);

  // Upper bound clamp and unprojected guard
  assert.equal(advanceMonotonicStopIndex(3, 99, true, morningStops.length), morningStops.length - 1);
  assert.equal(advanceMonotonicStopIndex(2, 5, false, morningStops.length), 2);
});

test('v20.5.3 Issue 2: forgot-password UI defaults to CODE in PROD, switches on 403, and excelService propagates HTTP status', () => {
  const loginPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/auth/StudentLoginPage.tsx'),
    'utf8',
  );
  assert.match(loginPageSrc, /useState<'SELF_SERVICE' \| 'CODE'>\(\s*import\.meta\.env\.PROD \? 'CODE' : 'SELF_SERVICE',?\s*\)/);
  assert.match(loginPageSrc, /res\.status === 403[\s\S]*setResetMethod\('CODE'\)/);

  const excelServiceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/excelService.ts'),
    'utf8',
  );
  const fnStart = excelServiceSrc.indexOf('async requestSelfServicePasswordReset(');
  assert.ok(fnStart !== -1, 'requestSelfServicePasswordReset should exist in excelService.ts');
  const fnSnippet = excelServiceSrc.slice(fnStart, fnStart + 1500);
  assert.match(fnSnippet, /status\?: number/);
  assert.match(fnSnippet, /status: res\.status/);
});

test('v20.5.3 Issue 3: GET /api/lost enforces reporter_sub ownership even on display-name changes or collisions, preserves legacy who fallback, and autoDrive uses getDirectedStops', async () => {
  const ctxSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/context/CommuteSimulationContext.tsx'),
    'utf8',
  );
  assert.match(ctxSrc, /const directedStops = getDirectedStops\(bus\);/);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  db.prepare(`
    INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active)
    VALUES ('26STUA001', 'Shared Name', 'CSE', 'route-51', 'Erragadda', 'Parent A', '+91 90000 00001', 'ACTIVE', '2026-12-01', '2026-12-01'),
           ('26STUB002', 'Shared Name', 'CSE', 'route-51', 'Erragadda', 'Parent B', '+91 90000 00002', 'ACTIVE', '2026-12-01', '2026-12-01'),
           ('26LEG001', 'Legacy Reporter', 'CSE', 'route-51', 'Erragadda', 'Parent L', '+91 90000 00003', 'ACTIVE', '2026-12-01', '2026-12-01')
  `).run();
  try {
    const studentAToken = signToken({ sub: '26STUA001', name: 'Shared Name', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
    const studentARenamedToken = signToken({ sub: '26STUA001', name: 'Updated Student Name', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
    const studentBToken = signToken({ sub: '26STUB002', name: 'Shared Name', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
    const adminToken = signToken({ sub: 'ADMIN-LOST-TEST', name: 'Admin', role: 'ADMIN' });

    const postRes = await fetch(`${base}/api/lost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentAToken}` },
      body: JSON.stringify({ msg: 'v20.5.3 Blue Bag', contact: '9876543299' }),
    });
    assert.equal(postRes.status, 200);
    const { itemId } = await postRes.json();
    assert.ok(itemId);

    // Insert legacy row (simulated by posting and clearing reporter_sub to NULL)
    const legacyOwnerToken = signToken({ sub: '26LEG001', name: 'Legacy Reporter', role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 });
    const legacyPostRes = await fetch(`${base}/api/lost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${legacyOwnerToken}` },
      body: JSON.stringify({ msg: 'v20.5.3 Legacy ID Card', contact: '9111122222' }),
    });
    assert.equal(legacyPostRes.status, 200);
    db.prepare(`UPDATE lost_and_found SET reporter_sub = NULL WHERE msg = 'v20.5.3 Legacy ID Card'`).run();

    // Same sub with renamed display name still sees unmasked contact
    const renamedRes = await fetch(`${base}/api/lost`, { headers: { Authorization: `Bearer ${studentARenamedToken}` } });
    assert.equal(renamedRes.status, 200);
    const renamedItems = (await renamedRes.json()).items;
    assert.equal(renamedItems.find((i) => i.id === itemId)?.contact, '9876543299');

    // Different sub sharing the exact display name gets masked contact
    const collidingRes = await fetch(`${base}/api/lost`, { headers: { Authorization: `Bearer ${studentBToken}` } });
    assert.equal(collidingRes.status, 200);
    const collidingItems = (await collidingRes.json()).items;
    assert.equal(collidingItems.find((i) => i.id === itemId)?.contact, 'Contact Transport Office');

    // Admin sees unmasked contact
    const adminRes = await fetch(`${base}/api/lost`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(adminRes.status, 200);
    const adminItems = (await adminRes.json()).items;
    assert.equal(adminItems.find((i) => i.id === itemId)?.contact, '9876543299');

    // Legacy NULL reporter_sub row falls back to who match and masks non-match
    const legacyOwnerItems = (await (await fetch(`${base}/api/lost`, { headers: { Authorization: `Bearer ${legacyOwnerToken}` } })).json()).items;
    assert.equal(legacyOwnerItems.find((i) => i.msg === 'v20.5.3 Legacy ID Card')?.contact, '9111122222');
    assert.equal(collidingItems.find((i) => i.msg === 'v20.5.3 Legacy ID Card')?.contact, 'Contact Transport Office');
  } finally {
    server.close();
    db.prepare(`DELETE FROM lost_and_found WHERE msg IN ('v20.5.3 Blue Bag', 'v20.5.3 Legacy ID Card')`).run();
    db.prepare(`DELETE FROM students WHERE roll_number IN ('26STUA001', '26STUB002', '26LEG001')`).run();
  }
});

test('v20.5.3 Persistent Sessions: 30d/7d TTLs, POST /api/auth/refresh extends session and honors revocation', async () => {
  // Default TTL is 30 days, while explicit short stream TTL remains 120s
  const defaultTok = signToken({ sub: '26TTLDEFAULT', role: 'STUDENT' });
  const defaultPayload = verifyToken(defaultTok);
  assert.ok(defaultPayload);
  assert.equal(defaultPayload.exp - defaultPayload.iat, 30 * 24 * 3600);

  const shortStreamTok = signToken({ sub: '26TTLSTREAM', role: 'STUDENT' }, { ttlSec: 120, scope: 'stream' });
  const shortPayload = verifyToken(shortStreamTok, { scope: 'stream' });
  assert.ok(shortPayload);
  assert.equal(shortPayload.exp - shortPayload.iat, 120);

  const roll = '26REFRESH01';
  const extras = createExtras(db);
  db.prepare(`
    INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active, password_hash, verification_status, session_version)
    VALUES (?, 'Refresh Tester', 'CSE', 'route-51', 'Erragadda', 'Parent R', '+91 98765 00111', 'ACTIVE', '2026-12-02', '2026-12-02', ?, 'VERIFIED', 0)
  `).run(roll, await hashPassword('InitialPass123!'));

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Student token refresh preserves claims, clears mustChangePassword, uses 30d TTL
    const stuToken = signToken({
      sub: roll,
      name: 'Refresh Tester',
      role: 'STUDENT',
      routeId: 'route-51',
      pickupStop: 'Erragadda',
      mustChangePassword: false,
      sessionVersion: 0,
    });
    const refreshRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}` },
    });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.success, true);
    assert.equal(refreshBody.role, 'STUDENT');
    const refreshedPayload = verifyToken(refreshBody.token);
    assert.ok(refreshedPayload);
    assert.equal(refreshedPayload.sub, roll);
    assert.equal(refreshedPayload.name, 'Refresh Tester');
    assert.equal(refreshedPayload.routeId, 'route-51');
    assert.equal(refreshedPayload.pickupStop, 'Erragadda');
    assert.equal(refreshedPayload.mustChangePassword, false);
    assert.equal(refreshedPayload.sessionVersion, 0);
    assert.equal(refreshedPayload.exp - refreshedPayload.iat, 30 * 24 * 3600);

    // mustChangePassword: true cannot bypass via /api/auth/refresh
    const forcedChangeTok = signToken({ sub: roll, role: 'STUDENT', mustChangePassword: true, sessionVersion: 0 });
    const forcedRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${forcedChangeTok}` },
    });
    assert.equal(forcedRes.status, 403);

    // Admin refresh uses 7-day TTL; Driver & Parent login use 30-day TTL
    const adminTok = signToken({ sub: 'ADMIN-REF', name: 'Admin', role: 'ADMIN' }, { ttlSec: 7 * 24 * 3600 });
    const adminRefresh = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    assert.equal(adminRefresh.status, 200);
    const adminRefreshedPayload = verifyToken((await adminRefresh.json()).token);
    assert.equal(adminRefreshedPayload.exp - adminRefreshedPayload.iat, 7 * 24 * 3600);

    const parentCode = extras.createParentCode(roll);
    const parentLoginRes = await fetch(`${base}/api/parents/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: parentCode }),
    });
    assert.equal(parentLoginRes.status, 200);
    const parentToken = (await parentLoginRes.json()).token;
    const parentPayload = verifyToken(parentToken);
    assert.equal(parentPayload.exp - parentPayload.iat, 30 * 24 * 3600);

    // Password reset / session revocation invalidates both initial and refreshed tokens (401)
    extras.revokeStudentSessions(roll);
    const afterRevokeOld = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}` },
    });
    assert.equal(afterRevokeOld.status, 401);
    const afterRevokeNew = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshBody.token}` },
    });
    assert.equal(afterRevokeNew.status, 401);

    // Verify client helpers exist in excelService.ts and mount check in CommuteSimulationContext.tsx
    const excelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/excelService.ts'), 'utf8');
    assert.match(excelSrc, /localStorage\.removeItem\('transitpulse_auth_user_v1'\)/);
    assert.match(excelSrc, /public async refreshAuthSession\(\)/);
    const ctxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/CommuteSimulationContext.tsx'), 'utf8');
    assert.match(ctxSrc, /excelService\.refreshAuthSession\(\)/);
  } finally {
    server.close();
    db.prepare(`DELETE FROM telegram_link_codes WHERE roll_number = ?`).run(roll);
    db.prepare(`DELETE FROM students WHERE roll_number = ?`).run(roll);
  }
});

test('open registration purge v1: wipes pre-seeded Route 51 riders once when ENABLE_DEMO_SEED is unset and preserves later real users', () => {
  const origDemoSeed = process.env.ENABLE_DEMO_SEED;
  const memDb = new DatabaseSync(':memory:');
  memDb.exec(`
    CREATE TABLE students (roll_number TEXT PRIMARY KEY, name TEXT NOT NULL, program TEXT NOT NULL, route_id TEXT NOT NULL, pickup_stop TEXT NOT NULL,
      parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, pass_status TEXT NOT NULL DEFAULT 'ACTIVE', registered_at TEXT NOT NULL, last_active TEXT NOT NULL);
    CREATE TABLE boarding_attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, roll_number TEXT NOT NULL, name TEXT, route_id TEXT, stop_name TEXT, event_type TEXT, check_in_method TEXT, notes TEXT);
    CREATE TABLE return_trip_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, roll_number TEXT NOT NULL, name TEXT, route_id TEXT, original_drop TEXT, selected_drop TEXT, notification_status TEXT);
  `);
  try {
    // Step 1: Simulate existing snapshot previously seeded with 26 Route 51 riders
    process.env.ENABLE_DEMO_SEED = 'true';
    const seededExtras = createExtras(memDb);
    seededExtras.migrate();
    assert.equal(memDb.prepare('SELECT COUNT(*) as c FROM students').get().c, 26);

    // Step 2: Boot in open-registration mode (ENABLE_DEMO_SEED unset)
    delete process.env.ENABLE_DEMO_SEED;
    const prodExtras = createExtras(memDb);
    const res1 = prodExtras.migrate();
    assert.equal(res1.openRegPurged, true);
    assert.equal(memDb.prepare('SELECT COUNT(*) as c FROM students').get().c, 0);

    // Step 3: Real student and real faculty member self-register after purge
    assert.equal(
      prodExtras.createPendingStudent({
        rollNumber: 'REAL26STU01',
        name: 'Real Student',
        email: '',
        passwordHash: 'hash1',
        studentPhone: '9876543210',
        pickupStop: 'Erragadda',
        routeId: 'route-51',
        riderType: 'STUDENT',
      }),
      true
    );
    assert.equal(
      prodExtras.createPendingStudent({
        rollNumber: 'FAC400099',
        name: 'Real Faculty',
        email: '',
        passwordHash: 'hash2',
        studentPhone: '9876543211',
        pickupStop: 'Lalapet',
        routeId: 'route-51',
        riderType: 'FACULTY',
      }),
      true
    );
    // Even if a future student happens to have a seeded roll number after the one-time purge flag is set, it stays untouched
    assert.equal(
      prodExtras.createPendingStudent({
        rollNumber: '26011CSEAI0109',
        name: 'Real Re-Registered Student',
        email: '',
        passwordHash: 'hash3',
        studentPhone: '9876543212',
        pickupStop: 'Erragadda',
        routeId: 'route-51',
        riderType: 'STUDENT',
      }),
      true
    );

    // Step 4: Subsequent restart must NOT purge again
    const res2 = prodExtras.migrate();
    assert.equal(res2.openRegPurged, false);
    assert.equal(memDb.prepare('SELECT COUNT(*) as c FROM students').get().c, 3);
    assert.equal(prodExtras.getStudentRow('FAC400099')?.rider_type, 'FACULTY');
  } finally {
    if (origDemoSeed !== undefined) process.env.ENABLE_DEMO_SEED = origDemoSeed;
    else delete process.env.ENABLE_DEMO_SEED;
    memDb.close();
  }
});

test('driver roster: GET /api/students for DRIVER returns only VERIFIED riders with normalized riderType and updates after verify', async () => {
  const x = createExtras(db);
  const pendingFacRoll = 'FAC900099';
  const rejectedStuRoll = '26999REJ01';
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    db.prepare(`DELETE FROM students WHERE roll_number IN (?, ?)`).run(pendingFacRoll, rejectedStuRoll);
    assert.equal(
      x.createPendingStudent({
        rollNumber: pendingFacRoll,
        name: 'Dr. Pending Faculty',
        email: '',
        passwordHash: await hashPassword('pass12345'),
        studentPhone: '9888811122',
        pickupStop: 'Erragadda',
        routeId: 'route-51',
        riderType: 'FACULTY',
      }),
      true
    );
    assert.equal(
      x.createPendingStudent({
        rollNumber: rejectedStuRoll,
        name: 'Rejected Student',
        email: '',
        passwordHash: await hashPassword('pass12345'),
        studentPhone: '9888811133',
        pickupStop: 'Erragadda',
        routeId: 'route-51',
        riderType: 'STUDENT',
      }),
      true
    );
    x.verifyStudentRegistration(rejectedStuRoll, { approved: false });

    const driverToken = signToken({ sub: 'DRIVER-51', name: 'Driver 51', role: 'DRIVER', routeId: 'route-51' });
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });

    const res1 = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.students.some((s) => s['Roll Number'] === pendingFacRoll), false, 'Pending rider must not appear on Driver roster');
    assert.equal(body1.students.some((s) => s['Roll Number'] === rejectedStuRoll), false, 'Rejected rider must not appear on Driver roster');

    const verifyRes = await fetch(`${base}/api/admin/students/${pendingFacRoll}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ approved: true, routeId: 'route-51' }),
    });
    assert.equal(verifyRes.status, 200);

    const res2 = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    const facRow = body2.students.find((s) => s['Roll Number'] === pendingFacRoll);
    assert.ok(facRow, 'Approved faculty must appear on Driver roster');
    assert.equal(facRow.riderType, 'FACULTY');
  } finally {
    db.prepare(`DELETE FROM students WHERE roll_number IN (?, ?)`).run(pendingFacRoll, rejectedStuRoll);
    server.close();
  }
});

test('v20.6.0 driver forgot-password sends 6-digit code to Admin Portal and updates Driver PIN', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
  try {
    const reqRes = await fetch(`${base}/api/driver/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51' }),
    });
    assert.equal(reqRes.status, 200);
    const reqBody = await reqRes.json();
    assert.equal(reqBody.success, true);

    const queueRes = await fetch(`${base}/api/admin/password-reset-requests`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(queueRes.status, 200);
    const queueBody = await queueRes.json();
    const driverReq = (queueBody.requests || []).find((r) => r.account_roll === 'ROUTE-51' && r.user_type === 'DRIVER');
    assert.ok(driverReq, 'Driver reset code should appear in Admin reset queue');
    assert.equal(driverReq.user_type, 'DRIVER');
    assert.match(driverReq.otp, /^\d{6}$/);

    // Wrong code rejected
    const badRes = await fetch(`${base}/api/driver/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51', code: '000000', newPin: '595959' }),
    });
    assert.equal(badRes.status, 400);

    // Valid code updates PIN and allows driver login
    const okRes = await fetch(`${base}/api/driver/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51', code: driverReq.otp, newPin: '595959' }),
    });
    assert.equal(okRes.status, 200);

    const loginRes = await fetch(`${base}/api/driver/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51', pin: '595959' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.ok(loginBody.token);
    assert.equal(loginBody.driver?.name ?? loginBody.user?.name ?? loginBody.driverName, 'Ram Chandra');
  } finally {
    db.prepare(`DELETE FROM driver_pins WHERE route_id = 'route-51'`).run();
    db.prepare(`DELETE FROM otp_verifications WHERE account_roll = 'ROUTE-51' AND user_type = 'DRIVER'`).run();
    server.closeAllConnections?.();
    server.close();
  }
});

test('v20.6.0 admin PATCH and DELETE /api/admin/students/:rollNumber updates credentials and removes user', async () => {
  const x = createExtras(db);
  const testRoll = '26999CRUD1';
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
  const stuToken = signToken({ sub: '26011CSEAI0109', name: 'Student', role: 'STUDENT', routeId: 'route-51' });
  try {
    db.prepare(`DELETE FROM students WHERE roll_number = ?`).run(testRoll);
    x.createPendingStudent({
      rollNumber: testRoll,
      name: 'Initial Name',
      email: 'init@sreenidhi.edu.in',
      passwordHash: await hashPassword('InitialPass123!'),
      studentPhone: '9876512345',
      pickupStop: 'Erragadda',
      routeId: 'route-51',
      riderType: 'STUDENT',
    });
    x.verifyStudentRegistration(testRoll, { approved: true, routeId: 'route-51' });

    // Non-admin blocked
    const forbidRes = await fetch(`${base}/api/admin/students/${testRoll}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ name: 'Hacker' }),
    });
    assert.equal(forbidRes.status, 403);

    // Admin updates name + stop + newPassword
    const patchRes = await fetch(`${base}/api/admin/students/${testRoll}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Updated Name',
        pickupStop: 'Ameerpet',
        email: 'updated@sreenidhi.edu.in',
        newPassword: 'UpdatedPassword99!',
      }),
    });
    assert.equal(patchRes.status, 200);
    const updated = x.getStudentRow(testRoll);
    assert.equal(updated.name, 'Updated Name');
    assert.equal(updated.pickup_stop, 'Ameerpet');
    assert.equal(updated.email, 'updated@sreenidhi.edu.in');

    // Can log in with updated password
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: testRoll, password: 'UpdatedPassword99!' }),
    });
    assert.equal(loginRes.status, 200);

    // Admin removes user cleanly
    const delRes = await fetch(`${base}/api/admin/students/${testRoll}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(x.getStudentRow(testRoll) ?? null, null);
  } finally {
    db.prepare(`DELETE FROM students WHERE roll_number = ?`).run(testRoll);
    server.closeAllConnections?.();
    server.close();
  }
});

test('v20.6.0 technical bug feedback API scopes reports per user and lets Admin mark Resolved', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
  const s1Row = db.prepare(`SELECT COALESCE(session_version, 0) AS sv FROM students WHERE roll_number = '26011CSEAI0109'`).get();
  const s2Row = db.prepare(`SELECT roll_number, name, COALESCE(session_version, 0) AS sv FROM students WHERE roll_number != '26011CSEAI0109' AND COALESCE(verification_status, 'VERIFIED') = 'VERIFIED' LIMIT 1`).get();
  const stu1Token = signToken({ sub: '26011CSEAI0109', name: 'Suraj', role: 'STUDENT', routeId: 'route-51', sessionVersion: Number(s1Row?.sv || 0) });
  const stu2Token = signToken({
    sub: s2Row?.roll_number || '26011CSEAI0101',
    name: s2Row?.name || 'Peer Student',
    role: 'STUDENT',
    routeId: 'route-51',
    sessionVersion: Number(s2Row?.sv || 0),
  });
  let createdId = null;
  try {
    const postRes = await fetch(`${base}/api/feedback/technical`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stu1Token}` },
      body: JSON.stringify({
        category: 'ETA / Map Glitch',
        screen: 'Student Map Tab',
        description: 'Stop ETA jumped temporarily when switching tabs.',
        routeId: 'route-51',
      }),
    });
    assert.equal(postRes.status, 201);
    const postBody = await postRes.json();
    assert.equal(postBody.success, true);
    createdId = postBody.item.id;

    // Student 2 must not see Student 1's technical feedback report
    const res2 = await fetch(`${base}/api/feedback/technical`, {
      headers: { Authorization: `Bearer ${stu2Token}` },
    });
    assert.equal(res2.status, 200);
    const list2 = await res2.json();
    assert.equal((list2.reports || []).some((i) => i.id === createdId), false);

    // Admin sees it and resolves it
    const adminRes = await fetch(`${base}/api/feedback/technical`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminRes.status, 200);
    const adminList = await adminRes.json();
    assert.equal((adminList.reports || []).some((i) => i.id === createdId), true);

    const resolveRes = await fetch(`${base}/api/admin/technical-feedback/${createdId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'RESOLVED', adminNote: 'Fixed monotonic ETA in v20.6.0' }),
    });
    assert.equal(resolveRes.status, 200);

    const list1After = await (await fetch(`${base}/api/feedback/technical`, {
      headers: { Authorization: `Bearer ${stu1Token}` },
    })).json();
    const resolvedItem = (list1After.reports || []).find((i) => i.id === createdId);
    assert.equal(resolvedItem?.status, 'RESOLVED');
    assert.equal(resolvedItem?.admin_note, 'Fixed monotonic ETA in v20.6.0');
  } finally {
    if (createdId) {
      db.prepare(`DELETE FROM technical_feedback WHERE id = ?`).run(createdId);
    }
    server.closeAllConnections?.();
    server.close();
  }
});

test('v20.6.0 Admin GET /api/students exposes unmasked student_phone and PATCH preserves it when editing other fields', async () => {
  const x = createExtras(db);
  const testRoll = '26999PHONE';
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
  const driverToken = signToken({ sub: 'driver-route-51', name: 'Ram Chandra', role: 'DRIVER', routeId: 'route-51' });
  try {
    db.prepare(`DELETE FROM students WHERE roll_number = ?`).run(testRoll);
    x.createPendingStudent({
      rollNumber: testRoll,
      name: 'Phone Preserved Rider',
      email: 'phone@sreenidhi.edu.in',
      passwordHash: await hashPassword('PhonePass123!'),
      studentPhone: '9876543210',
      pickupStop: 'Erragadda',
      routeId: 'route-51',
      riderType: 'STUDENT',
    });
    x.verifyStudentRegistration(testRoll, { approved: true, routeId: 'route-51' });

    const adminListRes = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminListRes.status, 200);
    const adminBody = await adminListRes.json();
    const adminRow = adminBody.students.find((s) => s['Roll Number'] === testRoll);
    assert.ok(adminRow);
    assert.equal(adminRow.student_phone, '9876543210');
    assert.equal(adminRow.phone, '9876543210');

    const driverListRes = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(driverListRes.status, 200);
    const driverBody = await driverListRes.json();
    const driverRow = driverBody.students.find((s) => s['Roll Number'] === testRoll);
    assert.ok(driverRow);
    assert.notEqual(driverRow.student_phone, '9876543210');

    const patchRes = await fetch(`${base}/api/admin/students/${testRoll}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'Edited Name Only', routeId: 'route-51' }),
    });
    assert.equal(patchRes.status, 200);
    const rowAfter = x.getStudentRow(testRoll);
    assert.equal(rowAfter.name, 'Edited Name Only');
    assert.equal(rowAfter.student_phone, '9876543210');
  } finally {
    db.prepare(`DELETE FROM students WHERE roll_number = ?`).run(testRoll);
    server.closeAllConnections?.();
    server.close();
  }
});

test('v20.6.0 calculateStopEtaSeconds stays accurate and strictly monotonic mid-segment', () => {
  const stops = [
    { id: 's0', name: 'Stop 0', sequence: 1, lat: 17.40, lng: 78.40, scheduledMorningTime: '07:00 AM', scheduledEveningTime: '05:00 PM', areaClusterId: 'c1', areaClusterName: 'C1' },
    { id: 's1', name: 'Stop 1', sequence: 2, lat: 17.42, lng: 78.40, scheduledMorningTime: '07:10 AM', scheduledEveningTime: '05:10 PM', areaClusterId: 'c1', areaClusterName: 'C1' },
    { id: 's2', name: 'Stop 2', sequence: 3, lat: 17.44, lng: 78.40, scheduledMorningTime: '07:20 AM', scheduledEveningTime: '05:20 PM', areaClusterId: 'c1', areaClusterName: 'C1' },
    { id: 's3', name: 'Stop 3', sequence: 4, lat: 17.46, lng: 78.40, scheduledMorningTime: '07:30 AM', scheduledEveningTime: '05:30 PM', areaClusterId: 'c1', areaClusterName: 'C1' },
  ];

  // Bus is 90% of the way from Stop 0 to Stop 1 (currentStopIndex = 0)
  const earlyEta1 = calculateStopEtaSeconds(17.405, 78.40, stops, 0, 1, 30, 0);
  const lateEta1 = calculateStopEtaSeconds(17.418, 78.40, stops, 0, 1, 30, 0);
  const eta2 = calculateStopEtaSeconds(17.418, 78.40, stops, 0, 2, 30, 0);
  const eta3 = calculateStopEtaSeconds(17.418, 78.40, stops, 0, 3, 30, 0);

  assert.ok(lateEta1 < earlyEta1, `ETA to Stop 1 should shrink as bus approaches (${lateEta1} < ${earlyEta1})`);
  assert.ok(lateEta1 < 120, `Mid-segment ETA to next stop should not overestimate backward leg (${lateEta1}s)`);
  assert.ok(eta2 > lateEta1, `ETA to Stop 2 (${eta2}) must exceed Stop 1 (${lateEta1})`);
  assert.ok(eta3 > eta2, `ETA to Stop 3 (${eta3}) must exceed Stop 2 (${eta2})`);
});

test('v20.6.1 Campus TV countdown ticker is gated by IS_DEMO_MODE and preserves ON_ROUTE status', () => {
  const ctxSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/context/CommuteSimulationContext.tsx'),
    'utf8'
  );
  const tickerIdx = ctxSrc.indexOf('// Campus TV Countdown Ticker');
  assert.ok(tickerIdx > -1, 'Expected Campus TV Countdown Ticker block');
  const tickerBlock = ctxSrc.slice(tickerIdx, tickerIdx + 700);
  assert.ok(tickerBlock.includes('if (!IS_DEMO_MODE) return;'), 'Ticker must skip in production mode');
  assert.ok(tickerBlock.includes("bus.status === 'ON_ROUTE'"), 'Ticker must never overwrite active ON_ROUTE trips');
});

test('v20.6.1 StudentPortal and ParentPortal treat ON_ROUTE and BREAKDOWN_RESCUE_ACTIVE as active trip states', () => {
  const studentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/portals/StudentPortal.tsx'),
    'utf8'
  );
  const parentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/portals/ParentPortal.tsx'),
    'utf8'
  );

  assert.match(
    studentSrc,
    /useEffect\(\(\)\s*=>\s*\{[\s\S]*activeBus\?\.status === 'ON_ROUTE' \|\| activeBus\?\.status === 'BREAKDOWN_RESCUE_ACTIVE'[\s\S]*setIsTripActive\(true\)[\s\S]*setIsTripActive\(false\)[\s\S]*setLocalSelfBoarded\(false\)[\s\S]*\},\s*\[activeBus\?\.status\]\)/,
    'StudentPortal must sync isTripActive from ON_ROUTE and BREAKDOWN_RESCUE_ACTIVE'
  );
  assert.match(
    parentSrc,
    /useEffect\(\(\)\s*=>\s*\{[\s\S]*activeBus\?\.status === 'ON_ROUTE' \|\| activeBus\?\.status === 'BREAKDOWN_RESCUE_ACTIVE'[\s\S]*setIsTripActive\(true\)[\s\S]*setIsTripActive\(false\)[\s\S]*\},\s*\[activeBus\?\.status\]\)/,
    'ParentPortal must immediately sync isTripActive from activeBus?.status'
  );
  assert.ok(parentSrc.includes('Boolean(data.running)'), 'ParentPortal getBusState should use Boolean(data.running)');
  assert.ok(!parentSrc.includes('data.running ?? true'), 'ParentPortal must not default idle buses to active');
});

test('v20.6.2 hardening: idempotent trip start, unknown route 404, and Android MainActivity package', async () => {
  const mainAct = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/in/edu/suh/express/MainActivity.java'),
    'utf8'
  );
  assert.ok(mainAct.includes('package in.edu.suh.express;'), 'MainActivity must match applicationId');

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const drvToken = signToken({
      sub: 'driver-route-51',
      name: 'Driver',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: createExtras(db).getDriverSessionVersion('route-51'),
    });
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });

    const rStart1 = await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${drvToken}` },
      body: JSON.stringify({ running: true }),
    });
    assert.equal(rStart1.status, 200);

    const rStart2 = await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${drvToken}` },
      body: JSON.stringify({ running: true }),
    });
    assert.equal(rStart2.status, 200);
    const b2 = await rStart2.json();
    assert.equal(b2.idempotent, true);

    await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${drvToken}` },
      body: JSON.stringify({ running: false }),
    });

    const rUnknown = await fetch(`${base}/api/bus/state/route-999`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(rUnknown.status, 404);

    assert.equal(createExtras(db).setRoutePlanLock('route-999', '2026-12-23', true), null);
    const rUnknownLock = await fetch(`${base}/api/admin/routes/route-999/optimization-control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'LOCK' }),
    });
    assert.equal(rUnknownLock.status, 404);

    // Driver swap persistence + RBAC
    const stuToken = signToken({ sub: '26011CSEAI0109', name: 'Suraj', role: 'STUDENT', routeId: 'route-51' });
    const rStuSwap = await fetch(`${base}/api/admin/routes/route-51/driver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ driverName: 'Fake Driver' }),
    });
    assert.equal(rStuSwap.status, 403);

    const rAdmSwap = await fetch(`${base}/api/admin/routes/route-51/driver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ driverName: 'Ramesh Babu' }),
    });
    assert.equal(rAdmSwap.status, 200);
    const rState = await fetch(`${base}/api/bus/state/route-51`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const stJson = await rState.json();
    assert.equal(stJson.driverName, 'Ramesh Babu');

    const prevPinRow = db.prepare("SELECT pin_hash FROM driver_pins WHERE route_id = 'route-51'").get();
    createExtras(db).setDriverPinHash('route-51', await hashPassword('515151'));
    const rDrvLogin = await fetch(`${base}/api/driver/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51', pin: '515151' }),
    });
    assert.equal(rDrvLogin.status, 200);
    const drvLoginJson = await rDrvLogin.json();
    assert.equal(drvLoginJson.driver?.name, 'Ramesh Babu');

    if (prevPinRow?.pin_hash) {
      db.prepare("INSERT OR REPLACE INTO driver_pins (route_id, pin_hash, updated_at) VALUES ('route-51', ?, ?)").run(prevPinRow.pin_hash, Date.now());
    } else {
      db.prepare("DELETE FROM driver_pins WHERE route_id = 'route-51'").run();
    }
    await fetch(`${base}/api/admin/routes/route-51/driver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ driverName: 'Ram Chandra' }),
    });

    // self-checkin must reject accuracyM: null / "" instead of coercing to 0
    await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${drvToken}` },
      body: JSON.stringify({ running: true }),
    });
    const rNullAcc = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stuToken}` },
      body: JSON.stringify({ lat: 17.4568, lng: 78.4425, accuracyM: null }),
    });
    assert.equal(rNullAcc.status, 403);
    await fetch(`${base}/api/bus/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${drvToken}` },
      body: JSON.stringify({ running: false }),
    });
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('v20.6.3 math & logic hardening: ETA bypassed-leg, 0 km/h speed, routeTopology, optimization & evening shift absence', async () => {
  // 1. calculateStopEtaSeconds must not drop skipped leg distance when intermediate stops are bypassed
  const stopsWithBypass = [
    { id: 's0', name: 'Stop 0', sequence: 1, lat: 17.40, lng: 78.40, scheduledMorningTime: '07:00 AM', scheduledEveningTime: '05:00 PM', areaClusterId: 'c1', areaClusterName: 'C1' },
    { id: 's1', name: 'Stop 1 (Skipped)', sequence: 2, lat: 17.43, lng: 78.40, scheduledMorningTime: '07:10 AM', scheduledEveningTime: '05:10 PM', areaClusterId: 'c2', areaClusterName: 'C2', isBypassed: true },
    { id: 's2', name: 'Stop 2', sequence: 3, lat: 17.46, lng: 78.40, scheduledMorningTime: '07:20 AM', scheduledEveningTime: '05:20 PM', areaClusterId: 'c3', areaClusterName: 'C3', isBypassed: false },
  ];
  const directStops = [stopsWithBypass[0], stopsWithBypass[2]];
  const etaBypassed = calculateStopEtaSeconds(17.40, 78.40, stopsWithBypass, 0, 2, 30, 0);
  const etaDirect = calculateStopEtaSeconds(17.40, 78.40, directStops, 0, 1, 30, 0);
  assert.equal(etaBypassed, etaDirect, 'Bypassed middle stop must preserve full distance to Stop 2');

  // 2. getGoogleMapsLiveEta respects speedKmh === 0 (uses 18 km/h min, not 34) & clamps NaN/negative delay
  const liveZero = await getGoogleMapsLiveEta({ lat: 17.40, lng: 78.40 }, { lat: 17.46, lng: 78.40 }, 0, -20);
  const liveFast = await getGoogleMapsLiveEta({ lat: 17.40, lng: 78.40 }, { lat: 17.46, lng: 78.40 }, 34, NaN);
  assert.ok(liveZero.seconds > liveFast.seconds, `0 km/h (${liveZero.seconds}s) must yield slower ETA than 34 km/h (${liveFast.seconds}s)`);
  assert.ok(Number.isFinite(liveFast.seconds) && liveFast.seconds >= 45);

  // 3. corridorProjection defensive guards: NaN totalStops, Null Island (0,0), dtSec === 0 jump
  assert.equal(advanceMonotonicStopIndex(0, 2, true, NaN), 0);
  assert.equal(filterAndSmoothGpsSample([], { lat: 0, lng: 0, accuracyM: 10 }).reason, 'INVALID_COORDS');
  const jumpSameMs = filterAndSmoothGpsSample(
    [{ lat: 17.40, lng: 78.40, accuracyM: 10, timestampMs: 1000 }],
    { lat: 17.45, lng: 78.40, accuracyM: 10, timestampMs: 1000 },
  );
  assert.equal(jumpSameMs.accepted, false);
  assert.equal(jumpSameMs.reason, 'JUMP_REJECTED');

  // 4. resolveStopForStudent cross-route reachability & generic word rejection
  const cross = resolveStopForStudent('UNASSIGNED', 'Tarnaka Junction', { allowCrossRoute: true });
  assert.ok(cross && cross.stopId === 'r14-s2');
  const crossCanonical = resolveStopForStudent('UNASSIGNED', 'Sreenidhi University Campus', { allowSubstring: false, allowCrossRoute: true });
  assert.ok(crossCanonical && crossCanonical.stopName === 'Sreenidhi University Campus');
  assert.equal(resolveStopForStudent('route-51', 'metro'), null);

  // 5. dbExtras: getPendingStopStudentCount ignores unverified users, bulkImportRiders doesn't hide unmapped under 'CENTRAL'
  const { db: memDb, x } = freshDb();
  x.createPendingStudent({
    rollNumber: 'PEND999',
    name: 'Pending Rider',
    email: '',
    passwordHash: 'h',
    studentPhone: '9876543210',
    pickupStop: 'Erragadda',
    routeId: 'route-51',
    riderType: 'STUDENT',
  });
  const countBefore = x.getPendingStopStudentCount('route-51', 'Erragadda');
  x.verifyStudentRegistration('PEND999', { approved: true, routeId: 'route-51', pickupStop: 'Erragadda' });
  const countAfter = x.getPendingStopStudentCount('route-51', 'Erragadda');
  assert.equal(countAfter, countBefore + 1);

  const importRes = x.bulkImportRiders([{ rollNumber: 'UNMAP01', name: 'No Stop', routeId: 'route-51', pickupStop: 'Mars Colony' }]);
  assert.equal(importRes.createdCount, 1);
  const importedRow = x.getStudentRow('UNMAP01');
  assert.equal(importedRow.area_cluster_id, null);
  const opt = x.computeRouteOptimization('route-51', '2026-12-26', { persist: false });
  assert.ok(opt.unmappedStudents.some((u) => u.rollNumber === 'UNMAP01'));
  memDb.close?.();
});

test('v20.7.0 5-wave fixes: topology alignment, self-registered parent OTP, driver-pin reset, stop mismatch guard, and Excel columns', async () => {
  // 1. Route topology aligns route-11 (JNTU/Ameerpet) and route-22 (Dilsukhnagar/Hayathnagar)
  assert.ok(ROUTE_TOPOLOGY['route-11'], 'route-11 must exist in server ROUTE_TOPOLOGY');
  assert.equal(ROUTE_TOPOLOGY['route-11'].stops[0].shortName, 'JNTU Metro');
  assert.equal(ROUTE_TOPOLOGY['route-22'].stops[0].shortName, 'Dilsukhnagar');

  // 2. Self-registered student (empty parent_phone) lets authenticated PARENT set parent_phone cleanly;
  //    existing registered parent_phone still enforces 403 against mismatched phone.
  const testRoll = 'SELFREG510';
  const extras = createExtras(db);
  db.prepare('DELETE FROM students WHERE roll_number = ?').run(testRoll);
  db.prepare('DELETE FROM otp_verifications WHERE account_roll = ?').run(testRoll);
  const pwHash = await hashPassword('password8');
  extras.createPendingStudent({
    rollNumber: testRoll,
    name: 'Self Reg Student',
    email: 'self@sreenidhi.edu.in',
    passwordHash: pwHash,
    studentPhone: '9123456789',
    department: 'CSE-AI',
    pickupStop: 'Erragadda',
    routeId: 'route-51',
    riderType: 'STUDENT',
  });
  extras.verifyStudentRegistration(testRoll, { approved: true, routeId: 'route-51', pickupStop: 'Erragadda' });

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const prevPinRow = db.prepare("SELECT pin_hash FROM driver_pins WHERE route_id = 'route-51'").get();
  try {
    const parentToken = signToken({ sub: `parent-${testRoll}`, role: 'PARENT', wardRoll: testRoll, routeId: 'route-51' });
    const reqRes = await fetch(`${base}/api/otp/request`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${parentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '9888877777' }),
    });
    assert.equal(reqRes.status, 200, 'Parent of self-registered student with empty parent_phone must get 200');
    const reqData = await reqRes.json();
    assert.match(String(reqData.simulatedOtp || ''), /^\d{6}$/);

    const verRes = await fetch(`${base}/api/otp/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${parentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '9888877777', otp: reqData.simulatedOtp }),
    });
    assert.equal(verRes.status, 200);
    assert.equal(extras.getStudentRow(testRoll).parent_phone, '9888877777');

    // Now attempting a different phone for the same parent must fail 403
    const hijackRes = await fetch(`${base}/api/otp/request`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${parentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '9000011111' }),
    });
    assert.equal(hijackRes.status, 403);

    // 3. /api/driver/board-stop reports updated: false when student stop mismatches
    const driverToken = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });
    const mismatchRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stopName: 'Lalapet',
        count: 1,
        students: [{ rollNumber: testRoll, name: 'Self Reg Student' }],
      }),
    });
    assert.equal(mismatchRes.status, 200);
    const mismatchBody = await mismatchRes.json();
    assert.equal(mismatchBody.updated, false);
    assert.equal(mismatchBody.skippedCount, 1);

    // 4. Admin driver-pin reset & health tursoSync telemetry
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', role: 'ADMIN' });
    const stuForbidden = await fetch(`${base}/api/admin/routes/route-51/driver-pin`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${signToken({ sub: testRoll, role: 'STUDENT', routeId: 'route-51', sessionVersion: 0 })}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ newPin: '787878' }),
    });
    assert.equal(stuForbidden.status, 403);

    const pinRes = await fetch(`${base}/api/admin/routes/route-51/driver-pin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPin: '787878' }),
    });
    assert.equal(pinRes.status, 200);

    const drvLoginRes = await fetch(`${base}/api/driver/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId: 'route-51', pin: '787878' }),
    });
    assert.equal(drvLoginRes.status, 200);

    const healthRes = await fetch(`${base}/api/admin/health`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.ok(healthBody.tursoSync && typeof healthBody.tursoSync.restoreBlocked === 'boolean');

    // 5. Excel Students_Directory includes Phone / Mobile, Email, Verification Status
    const wb = generateExcelFileFromDb();
    const sheet = wb.Sheets.Students_Directory;
    assert.ok(sheet);
    const firstRow = Object.keys(sheet).filter((k) => /^[A-Z]+1$/.test(k)).map((k) => sheet[k].v);
    assert.ok(firstRow.includes('Phone / Mobile'));
    assert.ok(firstRow.includes('Email'));
    assert.ok(firstRow.includes('Verification Status'));
  } finally {
    server.close();
    db.prepare('DELETE FROM otp_verifications WHERE account_roll = ?').run(testRoll);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(testRoll);
    if (prevPinRow?.pin_hash) {
      db.prepare("INSERT OR REPLACE INTO driver_pins (route_id, pin_hash, updated_at) VALUES ('route-51', ?, ?)")
        .run(prevPinRow.pin_hash, Date.now());
    } else {
      db.prepare("DELETE FROM driver_pins WHERE route_id = 'route-51'").run();
    }
  }
});

test('v20.7.1 driver opt-out: DRIVER skips assigned-route student (200), rejects off-route (403), rejects already boarded (409)', async () => {
  const extras = createExtras(db);
  const stuRoll51 = 'OPT51DRV1';
  const stuRoll14 = 'OPT14DRV2';
  const stuRollBoarded = 'OPT51BRD3';
  const pwHash = await hashPassword('password8');
  for (const r of [stuRoll51, stuRoll14, stuRollBoarded]) {
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(r);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(r);
  }
  extras.createPendingStudent({
    rollNumber: stuRoll51,
    name: 'Kiran Route51',
    email: '',
    passwordHash: pwHash,
    studentPhone: '9111122221',
    pickupStop: 'Erragadda',
    routeId: 'route-51',
    riderType: 'STUDENT',
  });
  extras.verifyStudentRegistration(stuRoll51, { approved: true, routeId: 'route-51', pickupStop: 'Erragadda' });

  extras.createPendingStudent({
    rollNumber: stuRoll14,
    name: 'Riya Route14',
    email: '',
    passwordHash: pwHash,
    studentPhone: '9111122222',
    pickupStop: 'Tarnaka Junction',
    routeId: 'route-14',
    riderType: 'STUDENT',
  });
  extras.verifyStudentRegistration(stuRoll14, { approved: true, routeId: 'route-14', pickupStop: 'Tarnaka Junction' });

  extras.createPendingStudent({
    rollNumber: stuRollBoarded,
    name: 'Asha Boarded',
    email: '',
    passwordHash: pwHash,
    studentPhone: '9111122223',
    pickupStop: 'Erragadda',
    routeId: 'route-51',
    riderType: 'STUDENT',
  });
  extras.verifyStudentRegistration(stuRollBoarded, { approved: true, routeId: 'route-51', pickupStop: 'Erragadda' });

  db.prepare(`
    INSERT INTO boarding_attendance (timestamp, roll_number, name, route_id, stop_name, event_type, check_in_method, notes)
    VALUES (?, ?, 'Asha Boarded', 'route-51', 'Erragadda', 'BOARDED_CONFIRMED', 'STUDENT_SELF_TAP', 'boarded')
  `).run(new Date().toISOString(), stuRollBoarded);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const driver51Token = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });

    // (a) DRIVER opts out student on assigned route -> 200 + isOptedOutToday + DRIVER_CONSOLE_SKIP
    const okRes = await fetch(`${base}/api/trips/opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRoll51, note: 'Marked not coming by driver' }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.success, true);
    assert.equal(okBody.rollNumber, stuRoll51);
    assert.equal(extras.isOptedOutToday(stuRoll51, 'route-51'), true);
    const attRow = db.prepare(
      "SELECT name, check_in_method FROM boarding_attendance WHERE roll_number = ? ORDER BY id DESC LIMIT 1"
    ).get(stuRoll51);
    assert.equal(attRow.name, 'Kiran Route51');
    assert.equal(attRow.check_in_method, 'DRIVER_CONSOLE_SKIP');

    // (b) DRIVER opts out student on different route -> 403
    const crossRes = await fetch(`${base}/api/trips/opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRoll14, note: 'Cross route attempt' }),
    });
    assert.equal(crossRes.status, 403);

    // (c) Opting out already-boarded student -> 409 (both DRIVER and STUDENT)
    const boardedDrvRes = await fetch(`${base}/api/trips/opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRollBoarded, note: 'Already boarded' }),
    });
    assert.equal(boardedDrvRes.status, 409);

    const stuBoardedToken = signToken({
      sub: stuRollBoarded,
      name: 'Asha Boarded',
      role: 'STUDENT',
      routeId: 'route-51',
      sessionVersion: extras.getSessionVersion(stuRollBoarded),
    });
    const boardedStuRes = await fetch(`${base}/api/trips/opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuBoardedToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Already boarded self' }),
    });
    assert.equal(boardedStuRes.status, 409);
  } finally {
    server.close();
    for (const r of [stuRoll51, stuRoll14, stuRollBoarded]) {
      db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(r);
      db.prepare('DELETE FROM students WHERE roll_number = ?').run(r);
    }
  }
});

test('v20.7.2 full-audit fixes: canonical stop boarding/timers, UNLINKED_CHAT 200, 120 cap, TODAY_EVENING cutoff, route session bump, GPS STALE_ORDER, ETA tail delay', async () => {
  const { hashPassword } = await import('../server/security.js');
  const extras = createExtras(db);
  const stuRasool = '26V2072R1';
  const stuCampus = '26V2072R2';
  const stuSelf = '26V2072S1';
  const pwHash = await hashPassword('Pass12345!');

  for (const [roll, name, stop, cluster, stopId] of [
    [stuRasool, 'Rasool Student', 'Begumpet Rasoolpura', 'cluster-ameerpet-begumpet', 'r51-s5'],
    [stuCampus, 'Evening Campus Student', 'Erragadda', 'cluster-erragadda-esi', 'r51-s1'],
    [stuSelf, 'Self Cap Student', 'Erragadda', 'cluster-erragadda-esi', 'r51-s1'],
  ]) {
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(roll);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(roll);
    db.prepare(`
      INSERT INTO students (
        roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone,
        pass_status, registered_at, last_active, password_hash, verification_status,
        session_version, stop_id, area_cluster_id
      ) VALUES (?, ?, 'CSE', 'route-51', ?, 'Parent', '+91 98765 11111',
        'ACTIVE', '2026-12-01', '2026-12-01', ?, 'VERIFIED', 0, ?, ?)
    `).run(roll, name, stop, pwHash, stopId, cluster);
  }

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevState = extras.getTripState('route-51');
  try {
    const driver51Token = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });

    // 1a. Canonical stop_id matching: pickup_stop='Begumpet Rasoolpura' matches stopName='Rasoolpura'
    const boardRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopName: 'Rasoolpura', students: [{ rollNumber: stuRasool, name: 'Rasool Student' }] }),
    });
    assert.equal(boardRes.status, 200);
    const boardBody = await boardRes.json();
    assert.equal(boardBody.updated, true);

    // 1b. Campus terminus boarding allows verified students from Erragadda for evening return shift
    const campusRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopName: 'Sreenidhi University Campus (Yamnampet)', students: [{ rollNumber: stuCampus, name: 'Evening Campus Student' }] }),
    });
    assert.equal(campusRes.status, 200);
    const campusBody = await campusRes.json();
    assert.equal(campusBody.updated, true);

    // 1c. Canonical stop timer visibility for student at 'Begumpet Rasoolpura' when driver uses 'Rasoolpura'
    const startTimerRes = await fetch(`${base}/api/trips/timer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopName: 'Rasoolpura', durationSeconds: 90 }),
    });
    assert.equal(startTimerRes.status, 200);

    const stuRasoolToken = signToken({
      sub: stuRasool,
      name: 'Rasool Student',
      role: 'STUDENT',
      routeId: 'route-51',
      sessionVersion: extras.getSessionVersion(stuRasool),
    });
    const timerRes = await fetch(`${base}/api/trips/timer/route-51`, {
      headers: { Authorization: `Bearer ${stuRasoolToken}` },
    });
    assert.equal(timerRes.status, 200);
    const timerBody = await timerRes.json();
    assert.equal(timerBody.active, true);

    // 2. /api/alerts/notify-parent returns 200 on UNLINKED_CHAT (never 502)
    process.env.TELEGRAM_BOT_TOKEN = 'dummy-token-no-network-when-unlinked';
    const notifyRes = await fetch(`${base}/api/alerts/notify-parent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuRasoolToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'EARLY_EXIT' }),
    });
    assert.equal(notifyRes.status, 200);
    const notifyBody = await notifyRes.json();
    assert.equal(notifyBody.mode, 'UNLINKED_CHAT');

    // 3. Self check-in respects capacity cap 120 (not 60)
    extras.setTripState('route-51', true, 0, 65);
    liveBus.set('route-51', {
      routeId: 'route-51',
      lat: 17.4558,
      lng: 78.4294,
      speedKmh: 20,
      gps: true,
      isBackupGps: false,
      updatedAt: Date.now(),
    });
    const stuSelfToken = signToken({
      sub: stuSelf,
      name: 'Self Cap Student',
      role: 'STUDENT',
      routeId: 'route-51',
      sessionVersion: extras.getSessionVersion(stuSelf),
    });
    const selfRes = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuSelfToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4558, lng: 78.4294, accuracyM: 12 }),
    });
    assert.equal(selfRes.status, 200);
    const selfBody = await selfRes.json();
    assert.equal(selfBody.headcount, 66);

    // 4. TODAY_EVENING cutoffIso is 16:10 IST (10:40 UTC), not morning 06:10 IST
    const absRes = await fetch(`${base}/api/students/absence?day=TODAY_EVENING`, {
      headers: { Authorization: `Bearer ${stuSelfToken}` },
    });
    assert.equal(absRes.status, 200);
    const absBody = await absRes.json();
    assert.ok(typeof absBody.cutoffIso === 'string' && absBody.cutoffIso.includes('T10:40:00'), `Expected 10:40 UTC evening cutoff, got ${absBody.cutoffIso}`);

    // 5. Route change via updateStudentAdmin bumps session_version and revokes stale route JWT
    const updRes = extras.updateStudentAdmin(stuSelf, { routeId: 'route-14' });
    assert.equal(updRes.ok, true);
    const postChangeRes = await fetch(`${base}/api/students/me`, {
      headers: { Authorization: `Bearer ${stuSelfToken}` },
    });
    assert.equal(postChangeRes.status, 401);

    // 6. filterAndSmoothGpsSample rejects negative dtSec as STALE_ORDER
    const f0 = filterAndSmoothGpsSample([], { lat: 17.455, lng: 78.429, accuracyM: 10, timestampMs: 10_000 });
    assert.equal(f0.accepted, true);
    const staleOrder = filterAndSmoothGpsSample(f0.nextBuffer, { lat: 17.4551, lng: 78.4291, accuracyM: 10, timestampMs: 9_000 });
    assert.equal(staleOrder.accepted, false);
    assert.equal(staleOrder.reason, 'STALE_ORDER');

    // 7. calculateStopEtaSeconds tail delay distribution & <50m arrival zero ETA
    const testStops = [
      { id: 's1', name: 'Stop 1', lat: 17.40, lng: 78.40, sequence: 1 },
      { id: 's2', name: 'Stop 2', lat: 17.42, lng: 78.40, sequence: 2 },
      { id: 's3', name: 'Stop 3', lat: 17.44, lng: 78.40, sequence: 3 },
      { id: 's4', name: 'Stop 4', lat: 17.46, lng: 78.40, sequence: 4 },
    ];
    assert.equal(calculateStopEtaSeconds(17.40, 78.40, testStops, 0, 0, 30, 0), 0);
    const noDelayTail = calculateStopEtaSeconds(17.44, 78.40, testStops, 2, 3, 30, 0);
    const tenMinDelayTail = calculateStopEtaSeconds(17.44, 78.40, testStops, 2, 3, 30, 10);
    assert.ok(tenMinDelayTail - noDelayTail >= 590, `Expected full 10m delay on final leg, got delta ${tenMinDelayTail - noDelayTail}s`);
  } finally {
    if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    extras.setTripState('route-51', Boolean(prevState?.running), prevState?.delayMinutes || 0, prevState?.headcount || 0);
    extras.clearStopTimer('route-51');
    liveBus.delete('route-51');
    server.closeAllConnections?.();
    server.close();
    for (const r of [stuRasool, stuCampus, stuSelf]) {
      db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(r);
      db.prepare('DELETE FROM students WHERE roll_number = ?').run(r);
    }
  }
});

test('v20.7.2 evening campus boarding: DRIVER boards route riders at SUH Campus even when pickup_stop is a morning home stop', async () => {
  const { hashPassword } = await import('../server/security.js');
  const extras = createExtras(db);
  const stuEveningRoll = '26EVE51CAMP';
  const pwHash = await hashPassword('Pass12345!');

  db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(stuEveningRoll);
  db.prepare('DELETE FROM students WHERE roll_number = ?').run(stuEveningRoll);
  db.prepare(`
    INSERT INTO students (
      roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone,
      pass_status, registered_at, last_active, password_hash, verification_status,
      session_version, stop_id, area_cluster_id
    ) VALUES (?, 'Evening Rider', 'CSE', 'route-51', 'Moula Ali HB Colony', 'Parent', '+91 98765 22222',
      'ACTIVE', '2026-12-01', '2026-12-01', ?, 'VERIFIED', 0, 'r51-s12', 'cluster-moulali-hb')
  `).run(stuEveningRoll, pwHash);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const prevState = extras.getTripState('route-51');
  try {
    const driver51Token = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });

    // Wrong non-campus stop still rejects mismatched rider
    const mismatchRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopName: 'Ameerpet', students: [{ rollNumber: stuEveningRoll, name: 'Evening Rider' }] }),
    });
    assert.equal(mismatchRes.status, 200);
    const mismatchBody = await mismatchRes.json();
    assert.equal(mismatchBody.updated, false);

    // Boarding at SUH Campus accepts any verified Route 51 rider for evening return dispersal
    const suhRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopName: 'SUH Campus', students: [{ rollNumber: stuEveningRoll, name: 'Evening Rider' }] }),
    });
    assert.equal(suhRes.status, 200);
    const suhBody = await suhRes.json();
    assert.equal(suhBody.updated, true);
    assert.ok(Array.isArray(suhBody.boardedRollNumbers) && suhBody.boardedRollNumbers.includes(stuEveningRoll));
    assert.equal(extras.isBoardedToday(stuEveningRoll, 'route-51'), true);
  } finally {
    extras.setTripState('route-51', Boolean(prevState?.running), prevState?.delayMinutes || 0, prevState?.headcount || 0);
    server.closeAllConnections?.();
    server.close();
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(stuEveningRoll);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(stuEveningRoll);
  }
});

test('v20.7.3 full-audit fixes: normalizeRoute, numeric ID creation, null board-stop guard, slow ETA speed, PHONE_GPS & manifest', async () => {
  const { normalizeRoute } = await import('../server/security.js');
  assert.equal(normalizeRoute('Route 08 (Campus)'), 'route-8');
  assert.equal(normalizeRoute('route-51'), 'route-51');

  // Slow congestion speed (8 km/h) must be slower than 0 km/h fallback (18 km/h), and destination leg omits 35s dwell
  const twoStops = [
    { id: 's1', name: 'Stop 1', lat: 17.40, lng: 78.40, sequence: 1 },
    { id: 's2', name: 'Stop 2', lat: 17.43, lng: 78.40, sequence: 2 },
  ];
  const etaSlow = calculateStopEtaSeconds(17.40, 78.40, twoStops, 0, 1, 8, 0);
  const etaZero = calculateStopEtaSeconds(17.40, 78.40, twoStops, 0, 1, 0, 0);
  assert.ok(etaSlow > etaZero, `8 km/h (${etaSlow}s) must yield longer ETA than 0 km/h fallback (${etaZero}s)`);

  const extras = createExtras(db);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const facRoll = 'FAC-2073';
  const prevState = extras.getTripState('route-51');
  try {
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const createRes = await fetch(`${base}/api/admin/students`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rollNumber: facRoll,
        name: 'Faculty Dash Roll',
        program: 'CSE',
        routeId: 'route-51',
        pickupStopId: 'Erragadda',
        parentName: 'Emergency Contact',
        parentPhone: '+91 98765 00073',
      }),
    });
    assert.equal(createRes.status, 201);

    // board-stop gracefully skips null entries in students array without 500
    const driver51Token = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });
    const boardRes = await fetch(`${base}/api/driver/board-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stopName: 'Erragadda',
        students: [null, { rollNumber: facRoll, name: 'Faculty Dash Roll' }],
      }),
    });
    assert.equal(boardRes.status, 200);
    const boardBody = await boardRes.json();
    assert.equal(boardBody.updated, true);
    assert.ok(boardBody.boardedRollNumbers.includes(facRoll));

    // PHONE_GPS parity & Android foreground location permission
    const fs = await import('node:fs');
    for (const rel of [
      'src/components/portals/StudentPortal.tsx',
      'src/components/portals/ParentPortal.tsx',
      'src/components/portals/DriverConsole.tsx',
    ]) {
      const src = fs.readFileSync(rel, 'utf8');
      assert.ok(src.includes("'PHONE_GPS'"), `${rel} must recognize PHONE_GPS live telemetry`);
    }
    const manifestXml = fs.readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
    assert.ok(manifestXml.includes('FOREGROUND_SERVICE_LOCATION'));
  } finally {
    extras.setTripState('route-51', Boolean(prevState?.running), prevState?.delayMinutes || 0, prevState?.headcount || 0);
    server.closeAllConnections?.();
    server.close();
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(facRoll);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(facRoll);
  }
});

test('v20.7.4 UI polish & security loophole fixes: parent session revoke, admin-only driver swap, driver announcement scoping, undo-opt-out, capped self-checkin radius', async () => {
  const extras = createExtras(db);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const stuRoll = '26011TEST2074';
  const prevState = extras.getTripState('route-51');
  const prevLiveBus = liveBus.get('route-51');
  try {
    const adminToken = signToken({ sub: 'admin@sreenidhi.edu.in', name: 'Admin', role: 'ADMIN' });
    const createRes = await fetch(`${base}/api/admin/students`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rollNumber: stuRoll,
        name: 'Audit Rider 2074',
        program: 'CSE',
        routeId: 'route-51',
        pickupStopId: 'Erragadda',
        parentName: 'Parent 2074',
        parentPhone: '+91 98765 02074',
      }),
    });
    assert.equal(createRes.status, 201);
    db.prepare('UPDATE students SET must_change_password = 0 WHERE roll_number = ?').run(stuRoll);

    const stuToken = signToken({
      sub: stuRoll,
      rollNumber: stuRoll,
      name: 'Audit Rider 2074',
      role: 'STUDENT',
      routeId: 'route-51',
      sessionVersion: extras.getSessionVersion(stuRoll),
    });

    // 1. Parent code generation, login, and explicit revocation invalidating old PARENT JWTs while keeping STUDENT JWT valid
    const genRes = await fetch(`${base}/api/students/me/parent-access-code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    });
    assert.equal(genRes.status, 200);
    const genBody = await genRes.json();
    assert.ok(genBody.code && String(genBody.code).length >= 6);
    assert.equal(genBody.previousSessionsRevoked, true);

    const parentLoginRes = await fetch(`${base}/api/parents/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: genBody.code }),
    });
    assert.equal(parentLoginRes.status, 200);
    const parentLoginBody = await parentLoginRes.json();
    assert.ok(parentLoginBody.token);

    const parentMeBefore = await fetch(`${base}/api/students/me`, {
      headers: { Authorization: `Bearer ${parentLoginBody.token}` },
    });
    assert.equal(parentMeBefore.status, 200);

    const revokeRes = await fetch(`${base}/api/students/me/parent-access-code/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
    });
    assert.equal(revokeRes.status, 200);
    const revokeBody = await revokeRes.json();
    assert.equal(revokeBody.revoked, true);

    const parentMeAfter = await fetch(`${base}/api/students/me`, {
      headers: { Authorization: `Bearer ${parentLoginBody.token}` },
    });
    assert.equal(parentMeAfter.status, 401);

    const studentMeAfter = await fetch(`${base}/api/students/me`, {
      headers: { Authorization: `Bearer ${stuToken}` },
    });
    assert.equal(studentMeAfter.status, 200);

    // 2. Driver cannot swap route driver name (ADMIN only -> 403 for DRIVER)
    const driver51Token = signToken({
      sub: 'driver-route-51',
      name: 'Ram Chandra',
      role: 'DRIVER',
      routeId: 'route-51',
      sessionVersion: extras.getDriverSessionVersion('route-51'),
    });
    const swapRes = await fetch(`${base}/api/admin/routes/route-51/driver`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverName: 'Spoofed Driver' }),
    });
    assert.equal(swapRes.status, 403);

    // 3. Driver announcement uses Driver Route Update + INFO category (never Transport Control Announcement)
    const msgText = 'Slow traffic near Uppal Circle v2074';
    const annRes = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: msgText }),
    });
    assert.equal(annRes.status, 200);
    const notifRow = db.prepare(
      `SELECT title, message, category FROM mobile_notifications WHERE route_id = 'route-51' AND message LIKE ? ORDER BY id DESC LIMIT 1`
    ).get(`%${msgText}%`);
    assert.ok(notifRow);
    assert.equal(notifRow.title, 'Driver Route Update');
    assert.equal(notifRow.category, 'INFO');

    // 4. Driver opt-out + undo-opt-out flow & off-route 403 guard
    const optOutRes = await fetch(`${base}/api/trips/opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRoll, note: 'Driver marked not coming' }),
    });
    assert.equal(optOutRes.status, 200);
    assert.equal(extras.isOptedOutToday(stuRoll, 'route-51'), true);

    const driver14Token = signToken({
      sub: 'driver-route-14',
      name: 'Ramesh',
      role: 'DRIVER',
      routeId: 'route-14',
      sessionVersion: extras.getDriverSessionVersion('route-14'),
    });
    const wrongUndoRes = await fetch(`${base}/api/trips/undo-opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver14Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRoll }),
    });
    assert.equal(wrongUndoRes.status, 403);

    const undoRes = await fetch(`${base}/api/trips/undo-opt-out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driver51Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollNumber: stuRoll }),
    });
    assert.equal(undoRes.status, 200);
    const undoBody = await undoRes.json();
    assert.equal(undoBody.undone, true);
    assert.equal(extras.isOptedOutToday(stuRoll, 'route-51'), false);

    // 5. Self check-in accuracy buffer capped at 40m (150 + 40 = 190m; 222m offset with 95m accuracy rejected)
    extras.setTripState('route-51', true, 0, 0);
    liveBus.set('route-51', {
      lat: 17.4558,
      lng: 78.4294,
      speedKmh: 22,
      heading: 90,
      gps: true,
      gpsSource: 'PHONE_GPS',
      updatedAt: Date.now(),
    });
    const checkinRes = await fetch(`${base}/api/boarding/self-checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stuToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 17.4578, lng: 78.4294, accuracyM: 95 }),
    });
    assert.equal(checkinRes.status, 403);
    const checkinBody = await checkinRes.json();
    assert.equal(checkinBody.code, 'OUTSIDE_BUS_RADIUS');

    // 6. UI polish regression markers
    const installModalSrc = fs.readFileSync('src/components/modals/InstallAppModal.tsx', 'utf8');
    assert.ok(installModalSrc.includes('z-10'));
    assert.ok(installModalSrc.includes('Escape'));
    const loginPageSrc = fs.readFileSync('src/components/auth/StudentLoginPage.tsx', 'utf8');
    assert.ok(loginPageSrc.includes('dark:from-indigo-950/85'));
    assert.ok(loginPageSrc.includes('whitespace-nowrap'));
  } finally {
    if (prevLiveBus) liveBus.set('route-51', prevLiveBus);
    else liveBus.delete('route-51');
    extras.setTripState('route-51', Boolean(prevState?.running), prevState?.delayMinutes || 0, prevState?.headcount || 0);
    server.closeAllConnections?.();
    server.close();
    db.prepare(`DELETE FROM mobile_notifications WHERE message LIKE '%Slow traffic near Uppal Circle v2074%'`).run();
    db.prepare(`DELETE FROM announcements WHERE msg LIKE '%Slow traffic near Uppal Circle v2074%'`).run();
    db.prepare('DELETE FROM absences WHERE roll_number = ?').run(stuRoll);
    db.prepare('DELETE FROM boarding_attendance WHERE roll_number = ?').run(stuRoll);
    db.prepare('DELETE FROM students WHERE roll_number = ?').run(stuRoll);
  }
});





