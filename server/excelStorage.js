import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import * as xlsxModule from 'xlsx';
import { restoreSqliteFromTursoIfConfigured } from './tursoSnapshot.js';

const XLSX = xlsxModule.default || xlsxModule;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
export const DB_FILE_PATH = process.env.DB_FILE_PATH || path.join(DATA_DIR, 'transitpulse.db');
export const EXCEL_FILE_PATH = process.env.EXCEL_FILE_PATH || path.join(DATA_DIR, 'sreenidhi_transit_master.xlsx');

// Ensure data folder exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Restore latest persisted cloud snapshot before opening SQLite (no-op unless Turso env is set)
await restoreSqliteFromTursoIfConfigured(DB_FILE_PATH);

// Initialize SQLite with WAL mode for ultra-fast, concurrent, non-blocking ACID transactions
export const db = new DatabaseSync(DB_FILE_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -16000;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS students (
    roll_number TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    program TEXT NOT NULL,
    route_id TEXT NOT NULL,
    pickup_stop TEXT NOT NULL,
    parent_name TEXT NOT NULL,
    parent_phone TEXT NOT NULL,
    pass_status TEXT NOT NULL DEFAULT 'ACTIVE',
    registered_at TEXT NOT NULL,
    last_active TEXT NOT NULL,
    rider_type TEXT NOT NULL DEFAULT 'STUDENT',
    gender TEXT DEFAULT 'M'
  );

  CREATE TABLE IF NOT EXISTS boarding_attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    roll_number TEXT NOT NULL,
    name TEXT,
    route_id TEXT,
    stop_name TEXT,
    event_type TEXT,
    check_in_method TEXT,
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS return_trip_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    roll_number TEXT NOT NULL,
    name TEXT,
    route_id TEXT,
    original_drop TEXT,
    selected_drop TEXT,
    notification_status TEXT
  );

  CREATE TABLE IF NOT EXISTS lost_item_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    claim_id TEXT,
    roll_number TEXT,
    name TEXT,
    route_id TEXT,
    item_type TEXT,
    seat_zone TEXT,
    status TEXT
  );

  CREATE TABLE IF NOT EXISTS parent_alerts_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    alert_id TEXT,
    recipient_name TEXT,
    recipient_phone TEXT,
    student_roll TEXT,
    category TEXT,
    alert_type TEXT,
    title TEXT,
    message TEXT,
    delivery_status TEXT
  );

  CREATE TABLE IF NOT EXISTS driver_trip_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    route_id TEXT,
    driver_name TEXT,
    bus_reg TEXT,
    direction TEXT,
    skipped_clusters TEXT,
    fuel_saved TEXT,
    cost_saved TEXT
  );

  CREATE TABLE IF NOT EXISTS alerts_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    alert_id TEXT,
    recipient_name TEXT,
    recipient_phone TEXT,
    category TEXT,
    title TEXT,
    message TEXT,
    delivery_status TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_trip_logs_route_ts ON driver_trip_logs(route_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_parent_alerts_ts ON parent_alerts_log(timestamp);
`);

// 90-day retention pruning for parent alerts on database boot
try {
  const ninetyDaysAgoIso = new Date(Date.now() - 90 * 864e5).toISOString();
  db.prepare('DELETE FROM parent_alerts_log WHERE datetime(timestamp) < datetime(?)').run(ninetyDaysAgoIso);
} catch {
  // Non-fatal if table not yet initialized
}

// Cache prepared statements (previously re-prepared on every call)
const _stmts = new Map();
const prep = (sql) => { let st = _stmts.get(sql); if (!st) { st = db.prepare(sql); _stmts.set(sql, st); } return st; };

// Seed initial student records if empty (strictly gated to demo/test mode)
const countStmt = prep('SELECT COUNT(*) as cnt FROM students');
const { cnt } = countStmt.get();
if (cnt === 0 && process.env.ENABLE_DEMO_SEED === 'true') {
  try {
    const { UNIFIED_SEED_STUDENTS } = await import('../tests/fixtures/demoSeeds.js');
    const insertStudent = prep(`
      INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active, rider_type, gender)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    UNIFIED_SEED_STUDENTS.forEach((s) => {
      insertStudent.run(
        s.roll_number,
        s.name,
        s.program,
        s.route_id,
        s.pickup_stop,
        s.parent_name,
        s.parent_phone,
        s.pass_status,
        s.registered_at,
        s.last_active,
        s.rider_type || 'STUDENT',
        s.gender || 'M'
      );
    });
    console.log('[SQLiteStorage] Seeded demo student directory into SQLite (ENABLE_DEMO_SEED=true)');
  } catch (e) {
    console.warn('[SQLiteStorage] Demo seed fixtures unavailable:', e?.message || e);
  }
}

/**
 * Formula Injection Protection:
 * Any cell string starting with '=', '+', '-', or '@' can execute arbitrary commands when opened in MS Excel.
 * We prepend a single quote (') to escape formula execution.
 */
function sanitizeCell(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (/^[=@]/.test(t) || (/^[+\-]/.test(t) && !/^\+?[\d\s()-]+$/.test(t))) return `'${val}`;
  return val;
}

function sanitizeRow(row) {
  const clean = {};
  for (const [k, v] of Object.entries(row)) {
    clean[k] = sanitizeCell(v);
  }
  return clean;
}

export function ensureExcelFileExists() {
  // No-op: the workbook is an export, built on demand (rate-limited) by the download route.
}

/**
 * High-performance on-demand Excel generator:
 * Queries the ACID SQLite database and generates the 7-sheet workbook cleanly without race conditions.
 */
export function generateExcelFileFromDb() {
  const wb = XLSX.utils.book_new();

  // 1. Students_Directory
  const students = prep('SELECT * FROM students ORDER BY roll_number').all();
  const studentsFormatted = students.map((s) => sanitizeRow({
    'Roll Number': s.roll_number,
    'Student Name': s.name,
    'Department / Program': s.program,
    'Assigned Route': s.route_id,
    'Pickup Stop': s.pickup_stop,
    'Parent Name': s.parent_name,
    'Parent Phone': s.parent_phone,
    'Phone / Mobile': s.student_phone || '',
    'Email': s.email || '',
    'Verification Status': s.verification_status || 'VERIFIED',
    'Pass Status': s.pass_status,
    'Registered At': s.registered_at,
    'Last Active': s.last_active,
    'Rider Type': s.rider_type || 'STUDENT',
    'Gender': s.gender || 'M',
  }));
  const wsStudents = XLSX.utils.json_to_sheet(studentsFormatted.length ? studentsFormatted : [{ 'Roll Number': '' }]);
  wsStudents['!cols'] = Array(15).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsStudents, 'Students_Directory');

  // 2. Boarding_Attendance
  const attendance = prep('SELECT * FROM boarding_attendance ORDER BY id DESC').all();
  const attendanceFormatted = attendance.map((a) => sanitizeRow({
    Timestamp: a.timestamp,
    'Roll Number': a.roll_number,
    'Student Name': a.name,
    'Route ID': a.route_id,
    'Stop Name': a.stop_name,
    'Event Type': a.event_type,
    'Check-In Method': a.check_in_method,
    Notes: a.notes,
  }));
  const wsAtt = XLSX.utils.json_to_sheet(attendanceFormatted.length ? attendanceFormatted : [{ Timestamp: new Date().toISOString() }]);
  wsAtt['!cols'] = Array(8).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsAtt, 'Boarding_Attendance');

  // 3. Return_Trip_Changes
  const returnTrips = prep('SELECT * FROM return_trip_changes ORDER BY id DESC').all();
  const returnFormatted = returnTrips.map((r) => sanitizeRow({
    Timestamp: r.timestamp,
    'Roll Number': r.roll_number,
    'Student Name': r.name,
    'Route ID': r.route_id,
    'Original Drop Stop': r.original_drop,
    'Selected Alternate Stop': r.selected_drop,
    'Parent Notification Status': r.notification_status,
  }));
  const wsReturn = XLSX.utils.json_to_sheet(returnFormatted.length ? returnFormatted : [{ Timestamp: new Date().toISOString() }]);
  wsReturn['!cols'] = Array(7).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsReturn, 'Return_Trip_Changes');

  // 4. Lost_Item_Claims
  const lostItems = prep('SELECT * FROM lost_item_claims ORDER BY id DESC').all();
  const lostFormatted = lostItems.map((l) => sanitizeRow({
    Timestamp: l.timestamp,
    'Claim ID': l.claim_id,
    'Roll Number': l.roll_number,
    'Student Name': l.name,
    'Route ID': l.route_id,
    'Item Type': l.item_type,
    'Seat Zone': l.seat_zone,
    Status: l.status,
  }));
  const wsLost = XLSX.utils.json_to_sheet(lostFormatted.length ? lostFormatted : [{ Timestamp: new Date().toISOString() }]);
  wsLost['!cols'] = Array(8).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsLost, 'Lost_Item_Claims');

  // 5. Parent_Alerts_Log
  const parentAlerts = prep('SELECT * FROM parent_alerts_log ORDER BY id DESC').all();
  const parentFormatted = parentAlerts.map((p) => sanitizeRow({
    Timestamp: p.timestamp,
    'Alert ID': p.alert_id,
    'Recipient Name': p.recipient_name,
    'Recipient Phone': p.recipient_phone,
    Category: p.category,
    Title: p.title,
    Message: p.message,
    'Delivery Status': p.delivery_status,
  }));
  const wsParent = XLSX.utils.json_to_sheet(parentFormatted.length ? parentFormatted : [{ Timestamp: new Date().toISOString() }]);
  wsParent['!cols'] = Array(8).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsParent, 'Parent_Alerts_Log');

  // 6. Driver_Trip_Logs
  const driverLogs = prep('SELECT * FROM driver_trip_logs ORDER BY id DESC').all();
  const tripStatesByRoute = new Map();
  try {
    prep('SELECT route_id, min_speed_kmh, max_speed_kmh, avg_speed_kmh, speed_sample_count, updated_at FROM trip_states').all()
      .forEach((row) => tripStatesByRoute.set(String(row.route_id || '').toLowerCase(), row));
  } catch {}
  const driverFormatted = driverLogs.map((d) => {
    const rawKey = String(d.route_id || '').toLowerCase();
    const numMatch = rawKey.match(/\d+/);
    const normKey = numMatch ? `route-${Number(numMatch[0])}` : rawKey;
    const st = tripStatesByRoute.get(normKey) || tripStatesByRoute.get(rawKey);
    return sanitizeRow({
      Timestamp: d.timestamp,
      'Route ID': d.route_id,
      'Driver Name': d.driver_name,
      'Bus Registration': d.bus_reg,
      Direction: d.direction,
      'Skipped Clusters': d.skipped_clusters,
      'Fuel Saved (L)': d.fuel_saved,
      'Cost Saved (INR)': d.cost_saved,
      'Min Speed (km/h)': st?.min_speed_kmh ?? '',
      'Max Speed (km/h)': st?.max_speed_kmh ?? '',
      'Avg Speed (km/h)': st?.avg_speed_kmh ?? '',
      'Speed Samples': st?.speed_sample_count ?? 0,
    });
  });
  const liveSpeedFallbackRows = !driverFormatted.length
    ? [...tripStatesByRoute.values()]
        .filter((st) => Number(st.speed_sample_count || 0) > 0)
        .map((st) => sanitizeRow({
          Timestamp: st.updated_at || new Date().toISOString(),
          'Route ID': st.route_id,
          'Driver Name': 'Live Telemetry',
          'Bus Registration': '',
          Direction: '',
          'Skipped Clusters': '',
          'Fuel Saved (L)': 0,
          'Cost Saved (INR)': 0,
          'Min Speed (km/h)': st.min_speed_kmh ?? '',
          'Max Speed (km/h)': st.max_speed_kmh ?? '',
          'Avg Speed (km/h)': st.avg_speed_kmh ?? '',
          'Speed Samples': st.speed_sample_count ?? 0,
        }))
    : [];
  const wsDriver = XLSX.utils.json_to_sheet(
    driverFormatted.length
      ? driverFormatted
      : (liveSpeedFallbackRows.length ? liveSpeedFallbackRows : [{ Timestamp: new Date().toISOString() }])
  );
  wsDriver['!cols'] = Array(12).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsDriver, 'Driver_Trip_Logs');

  // 7. Alerts_Notifications (Unified 7th sheet)
  const notifications = prep('SELECT * FROM alerts_notifications ORDER BY id DESC').all();
  const notifFormatted = notifications.map((n) => sanitizeRow({
    Timestamp: n.timestamp,
    'Alert ID': n.alert_id,
    'Recipient Name': n.recipient_name,
    'Recipient Phone': n.recipient_phone,
    Category: n.category,
    Title: n.title,
    Message: n.message,
    'Delivery Status': n.delivery_status,
  }));
  const wsNotif = XLSX.utils.json_to_sheet(notifFormatted.length ? notifFormatted : [{ Timestamp: new Date().toISOString() }]);
  wsNotif['!cols'] = Array(8).fill({ wch: 22 });
  XLSX.utils.book_append_sheet(wb, wsNotif, 'Alerts_Notifications');

  const tmp = `${EXCEL_FILE_PATH}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(EXCEL_FILE_PATH), { recursive: true });
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    fs.writeFileSync(tmp, xlsxBuf);
    fs.renameSync(tmp, EXCEL_FILE_PATH); // atomic: a download never sees a half-written file
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return wb;
}

export function readWorkbook() {
  return generateExcelFileFromDb();
}

export function writeWorkbook(_wb) {
  // Maintained for backward compatibility; live state is in SQLite
  generateExcelFileFromDb();
}

export function getExcelFilePath() {
  return EXCEL_FILE_PATH;
}

export function appendSheetRow(sheetName, rowObject) {
  const row = rowObject && typeof rowObject === 'object' ? rowObject : {};
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const time = row.Timestamp || now;

  switch (sheetName) {
    case 'Boarding_Attendance': {
      const stmt = prep(`
        INSERT INTO boarding_attendance (timestamp, roll_number, name, route_id, stop_name, event_type, check_in_method, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Roll Number'] || rowObject.rollNumber || '',
        rowObject['Student Name'] || rowObject.studentName || rowObject.name || '',
        rowObject['Route ID'] || rowObject.routeId || '',
        rowObject['Stop Name'] || rowObject.stopName || '',
        rowObject['Event Type'] || rowObject.eventType || '',
        rowObject['Check-In Method'] || rowObject.checkInMethod || '',
        rowObject.Notes || rowObject.notes || ''
      );
      break;
    }
    case 'Parent_Alerts_Log': {
      const stmt = prep(`
        INSERT INTO parent_alerts_log (timestamp, alert_id, recipient_name, recipient_phone, category, title, message, delivery_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Alert ID'] || rowObject.alertId || '',
        rowObject['Recipient Name'] || rowObject.recipientName || '',
        rowObject['Recipient Phone'] || rowObject.recipientPhone || '',
        rowObject.Category || rowObject.category || '',
        rowObject.Title || rowObject.title || '',
        rowObject.Message || rowObject.message || '',
        rowObject['Delivery Status'] || rowObject.deliveryStatus || ''
      );
      break;
    }
    case 'Alerts_Notifications': {
      const stmt = prep(`
        INSERT INTO alerts_notifications (timestamp, alert_id, recipient_name, recipient_phone, category, title, message, delivery_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Alert ID'] || rowObject.alertId || '',
        rowObject['Recipient Name'] || rowObject.recipientName || '',
        rowObject['Recipient Phone'] || rowObject.recipientPhone || '',
        rowObject.Category || rowObject.category || '',
        rowObject.Title || rowObject.title || '',
        rowObject.Message || rowObject.message || '',
        rowObject['Delivery Status'] || rowObject.deliveryStatus || ''
      );
      break;
    }
    case 'Return_Trip_Changes': {
      const stmt = prep(`
        INSERT INTO return_trip_changes (timestamp, roll_number, name, route_id, original_drop, selected_drop, notification_status)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Roll Number'] || rowObject.rollNumber || '',
        rowObject['Student Name'] || rowObject.studentName || '',
        rowObject['Route ID'] || rowObject.routeId || '',
        rowObject['Original Drop Stop'] || rowObject.originalDrop || '',
        rowObject['Selected Alternate Stop'] || rowObject.selectedDrop || '',
        rowObject['Parent Notification Status'] || rowObject.notificationStatus || ''
      );
      break;
    }
    case 'Lost_Item_Claims': {
      const stmt = prep(`
        INSERT INTO lost_item_claims (timestamp, claim_id, roll_number, name, route_id, item_type, seat_zone, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Claim ID'] || rowObject.claimId || `LOST-${Date.now()}`,
        rowObject['Roll Number'] || rowObject.rollNumber || '',
        rowObject['Student Name'] || rowObject.studentName || rowObject.name || '',
        rowObject['Route ID'] || rowObject.routeId || '',
        rowObject['Item Type'] || rowObject.itemType || '',
        rowObject['Seat Zone'] || rowObject.seatZone || '',
        rowObject.Status || rowObject.status || 'REPORTED'
      );
      break;
    }
    case 'Driver_Trip_Logs': {
      const stmt = prep(`
        INSERT INTO driver_trip_logs (timestamp, route_id, driver_name, bus_reg, direction, skipped_clusters, fuel_saved, cost_saved)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        time,
        rowObject['Route ID'] || rowObject.routeId || '',
        rowObject['Driver Name'] || rowObject.driverName || '',
        rowObject['Bus Registration'] || rowObject.busReg || '',
        rowObject.Direction || rowObject.direction || '',
        rowObject['Skipped Clusters'] || rowObject.skippedClusters || '',
        row['Fuel Saved (L)'] ?? row.fuelSaved ?? '',
        row['Cost Saved (INR)'] ?? row.costSaved ?? ''
      );
      break;
    }
    default: {
      // Store in alerts_notifications fallback
      const stmt = prep(`
        INSERT INTO alerts_notifications (timestamp, alert_id, recipient_name, recipient_phone, category, title, message, delivery_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let serialized = '{}';
      try { serialized = JSON.stringify(row); } catch {}
      stmt.run(time, `GEN-${Date.now()}`, 'System', '', sheetName, 'Event Logged', serialized, 'SAVED');
    }
  }

  return { success: true, sheetName };
}

export function upsertStudentRecord(studentData) {
  const sd = studentData && typeof studentData === 'object' ? studentData : {};
  const roll = String(sd['Roll Number'] ?? sd.rollNumber ?? '').trim().toUpperCase();
  if (!roll) throw new Error('Roll number is required');

  const existing = prep('SELECT * FROM students WHERE roll_number = ?').get(roll);
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const name = sd['Student Name'] || sd.name || existing?.name || `Student ${roll}`;
  const program = sd['Department / Program'] || sd.program || existing?.program || 'B.Tech CSE';
  const routeId = sd['Assigned Route'] || sd.routeId || existing?.route_id || 'route-51';
  const pickupStop = sd['Pickup Stop'] || sd.pickupStopId || existing?.pickup_stop || '';
  const parentName = sd['Parent Name'] || sd.parentName || existing?.parent_name || 'Guardian';
  const parentPhone = sd['Parent Phone'] || sd.parentPhone || existing?.parent_phone || '';
  const passStatus = sd['Pass Status'] || sd.passStatus || existing?.pass_status || 'ACTIVE';
  const registeredAt = existing?.registered_at || sd['Registered At'] || sd.registeredAt || now;

  const routeChanged = Boolean(existing && (routeId !== existing.route_id || pickupStop !== existing.pickup_stop));
  const stmt = prep(`
    INSERT INTO students (roll_number, name, program, route_id, pickup_stop, parent_name, parent_phone, pass_status, registered_at, last_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(roll_number) DO UPDATE SET
      name = excluded.name,
      program = excluded.program,
      route_id = excluded.route_id,
      pickup_stop = excluded.pickup_stop,
      parent_name = excluded.parent_name,
      parent_phone = excluded.parent_phone,
      pass_status = excluded.pass_status,
      stop_id = CASE WHEN ? = 1 THEN NULL ELSE students.stop_id END,
      area_cluster_id = CASE WHEN ? = 1 THEN NULL ELSE students.area_cluster_id END,
      last_active = excluded.last_active
  `);

  stmt.run(roll, name, program, routeId, pickupStop, parentName, parentPhone, passStatus, registeredAt, now, routeChanged ? 1 : 0, routeChanged ? 1 : 0);

  const total = prep('SELECT COUNT(*) as count FROM students').get().count;

  return {
    student: {
      'Roll Number': roll,
      'Student Name': name,
      'Department / Program': program,
      'Assigned Route': routeId,
      'Pickup Stop': pickupStop,
      'Parent Name': parentName,
      'Parent Phone': parentPhone,
      'Pass Status': passStatus,
      'Registered At': registeredAt,
      'Last Active': now,
    },
    totalStudents: total,
  };
}

export function getAllStudents(maskPhone = true) {
  const rows = prep('SELECT * FROM students ORDER BY roll_number').all();
  return rows.map((s) => ({
    'Roll Number': s.roll_number,
    'Student Name': s.name,
    'Department / Program': s.program,
    'Assigned Route': s.route_id,
    'Pickup Stop': s.pickup_stop,
    'Parent Name': s.parent_name,
    'Parent Phone': maskPhone ? maskPhoneNumber(s.parent_phone) : s.parent_phone,
    parent_phone: maskPhone ? maskPhoneNumber(s.parent_phone) : (s.parent_phone || ''),
    parentName: s.parent_name || '',
    student_phone: maskPhone ? maskPhoneNumber(s.student_phone) : (s.student_phone || ''),
    phone: maskPhone ? maskPhoneNumber(s.student_phone) : (s.student_phone || ''),
    'Pass Status': s.pass_status,
    riderType: (s.rider_type || 'STUDENT').toUpperCase(),
    Email: s.email || '',
    email: s.email || '',
    verification_status: s.verification_status || 'VERIFIED',
    'Registered At': s.registered_at,
    'Last Active': s.last_active,
  }));
}

export function maskPhoneNumber(phone) {
  if (!phone) return '+91 ••••• •••••';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    return `+91 ${digits.slice(-10, -8)}••• ••${digits.slice(-2)}`;
  }
  return '+91 ••••• •••••';
}

export function getExcelSummary() {
  const studentsCount = prep('SELECT COUNT(*) as c FROM students').get().c;
  const attCount = prep('SELECT COUNT(*) as c FROM boarding_attendance').get().c;
  const returnCount = prep('SELECT COUNT(*) as c FROM return_trip_changes').get().c;
  const lostCount = prep('SELECT COUNT(*) as c FROM lost_item_claims').get().c;
  const alertsCount = prep('SELECT COUNT(*) as c FROM parent_alerts_log').get().c;
  const driverCount = prep('SELECT COUNT(*) as c FROM driver_trip_logs').get().c;
  const notifCount = prep('SELECT COUNT(*) as c FROM alerts_notifications').get().c;

  return {
    fileName: 'sreenidhi_transit_master.xlsx',
    filePath: EXCEL_FILE_PATH,
    databaseEngine: 'SQLite WAL Mode (ACID Compliant)',
    totalSheets: 7,
    lastModified: fs.existsSync(EXCEL_FILE_PATH) ? fs.statSync(EXCEL_FILE_PATH).mtime.toISOString() : null,
    sheets: [
      { sheetName: 'Students_Directory', rowCount: studentsCount },
      { sheetName: 'Boarding_Attendance', rowCount: attCount },
      { sheetName: 'Return_Trip_Changes', rowCount: returnCount },
      { sheetName: 'Lost_Item_Claims', rowCount: lostCount },
      { sheetName: 'Parent_Alerts_Log', rowCount: alertsCount },
      { sheetName: 'Driver_Trip_Logs', rowCount: driverCount },
      { sheetName: 'Alerts_Notifications', rowCount: notifCount },
    ],
  };
}

export function createSqliteBackup() {
  const backupsDir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const timestampStr = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `transitpulse-${timestampStr}.db`;
  const backupPath = path.join(backupsDir, fileName);

  // In SQLite, VACUUM INTO creates an atomic snapshot safe under active WAL mode.
  const normalizedPath = backupPath.replace(/\\/g, '/').replace(/'/g, "''");
  try {
    db.exec(`VACUUM INTO '${normalizedPath}'`);
  } catch (err) {
    try { if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath); } catch {}
    throw err;
  }

  // Retention: Keep newest 7 files, prune older
  const files = fs.readdirSync(backupsDir)
    .filter((f) => f.startsWith('transitpulse-') && f.endsWith('.db'))
    .sort()
    .reverse();

  let deletedCount = 0;
  if (files.length > 7) {
    const toDelete = files.slice(7);
    for (const f of toDelete) {
      try {
        fs.unlinkSync(path.join(backupsDir, f));
        deletedCount++;
      } catch {}
    }
  }

  return {
    success: true,
    fileName,
    backupCount: Math.max(0, files.length - deletedCount),
    backupPath,
  };
}
