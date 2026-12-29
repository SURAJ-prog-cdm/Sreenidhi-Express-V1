// server/tursoSnapshot.js — Zero-refactor Turso (libSQL) gzipped + SHA-256 snapshot sync for Render Free
try { process.loadEnvFile?.(); } catch {}
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { createClient } from '@libsql/client/http';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const TURSO_TIMEOUT_MS = 20_000;
const RESTORE_MAX_ATTEMPTS = 3;

const SNAPSHOT_ID = 'primary';
const CHUNK_SIZE = 256 * 1024; // 262144 chars per chunk
const SNAPSHOT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _sreenidhi_snapshots (
    snapshot_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    total_chunks INTEGER NOT NULL,
    data_b64 TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (snapshot_id, chunk_index)
  )
`;

let lastSha256 = null;
let lastRestoredAt = null;
let lastUploadedAt = null;
let lastError = null;
let restoreBlockedUploads = false;
let schemaEnsured = false;
let uploading = false;
let pendingUpload = false;
let debounceTimer = null;
let maxWaitTimer = null;
let activeUploadPromise = null;

/**
 * Returns true only when both Turso HTTP connection variables are configured.
 */
export function isTursoConfigured() {
  const url = typeof process.env.TURSO_DATABASE_URL === 'string' ? process.env.TURSO_DATABASE_URL.trim() : '';
  const authToken = typeof process.env.TURSO_AUTH_TOKEN === 'string' ? process.env.TURSO_AUTH_TOKEN.trim() : '';
  return Boolean(url && authToken);
}

/**
 * Returns live Turso snapshot sync telemetry safe to expose on /api/health.
 */
export function getTursoSyncStatus() {
  return {
    enabled: isTursoConfigured(),
    lastRestoredAt,
    lastUploadedAt,
    lastError,
    restoreBlocked: restoreBlockedUploads,
  };
}

function createTursoHttpClient() {
  const rawUrl = String(process.env.TURSO_DATABASE_URL || '').trim();
  const normalizedUrl = rawUrl.replace(/^(?:libsql|wss):\/\//i, 'https://');
  const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
  return createClient({ url: normalizedUrl, authToken });
}

async function withTursoTimeout(client, promise, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { client?.close?.(); } catch {}
          reject(new Error(`Turso ${label} timed out after ${TURSO_TIMEOUT_MS}ms`));
        }, TURSO_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Restores the latest gzipped, SHA-256-verified SQLite snapshot from Turso before DatabaseSync opens.
 * Never throws so temporary network outages cannot crash server startup.
 */
export async function restoreSqliteFromTursoIfConfigured(dbFilePath) {
  if (!isTursoConfigured() || typeof dbFilePath !== 'string' || !dbFilePath) {
    restoreBlockedUploads = false;
    return { restored: false };
  }

  let lastAttemptErr = null;
  for (let attempt = 1; attempt <= RESTORE_MAX_ATTEMPTS; attempt++) {
    let client = null;
    const restoreTmpPath = `${dbFilePath}.restore.tmp`;
    try {
      client = createTursoHttpClient();
      await withTursoTimeout(client, client.execute(SNAPSHOT_TABLE_SQL), 'schema');
      schemaEnsured = true;

      const res = await withTursoTimeout(
        client,
        client.execute({
          sql: 'SELECT chunk_index, total_chunks, data_b64, sha256, updated_at FROM _sreenidhi_snapshots WHERE snapshot_id = ? ORDER BY chunk_index ASC',
          args: [SNAPSHOT_ID],
        }),
        'restore'
      );

      const rows = Array.isArray(res?.rows) ? res.rows : [];
      if (rows.length === 0) {
        lastError = null;
        restoreBlockedUploads = false;
        return { restored: false, reason: 'EMPTY' };
      }

      const totalChunks = Number(rows[0].total_chunks);
      const expectedSha = String(rows[0].sha256 || '');
      const isComplete =
        Number.isInteger(totalChunks) &&
        totalChunks > 0 &&
        rows.length === totalChunks &&
        rows.every((r, idx) => r.chunk_index !== null && Number(r.chunk_index) === idx && String(r.sha256 || '') === expectedSha);

      if (!isComplete || !expectedSha) {
        lastError = 'Incomplete or inconsistent snapshot chunks in Turso';
        restoreBlockedUploads = true;
        console.warn(`[TursoSync] Skipping restore (uploads guarded): ${lastError}`);
        return { restored: false, error: lastError };
      }

      const b64 = rows.map((r) => String(r.data_b64 || '')).join('');
      const gzBuf = Buffer.from(b64, 'base64');
      const rawDbBuf = await gunzipAsync(gzBuf);
      const actualSha = crypto.createHash('sha256').update(rawDbBuf).digest('hex');

      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch (expected ${expectedSha}, got ${actualSha})`);
      }

      fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
      try { await fs.promises.rm(restoreTmpPath, { force: true }); } catch {}

      await fs.promises.writeFile(restoreTmpPath, rawDbBuf);
      await fs.promises.rename(restoreTmpPath, dbFilePath);

      for (const suffix of ['-wal', '-shm']) {
        try { await fs.promises.rm(`${dbFilePath}${suffix}`, { force: true }); } catch {}
      }

      lastSha256 = expectedSha;
      lastRestoredAt = new Date().toISOString();
      lastError = null;
      restoreBlockedUploads = false;

      console.log(`[TursoSync] Restored snapshot (${rawDbBuf.length} bytes, ${rows.length} chunk(s))`);
      return { restored: true, bytes: rawDbBuf.length, chunks: rows.length, sha256: expectedSha };
    } catch (err) {
      try { await fs.promises.rm(restoreTmpPath, { force: true }); } catch {}
      lastAttemptErr = err?.message || String(err);
      if (attempt < RESTORE_MAX_ATTEMPTS) {
        const waitMs = 1500 * attempt;
        console.warn(`[TursoSync] Restore attempt ${attempt}/${RESTORE_MAX_ATTEMPTS} failed (${lastAttemptErr}); retrying in ${waitMs}ms...`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    } finally {
      try {
        client?.close?.();
      } catch {}
    }
  }

  lastError = lastAttemptErr || 'Turso restore failed';
  restoreBlockedUploads = true;
  console.warn(`[TursoSync] Restore failed after ${RESTORE_MAX_ATTEMPTS} attempts (uploads guarded, continuing with local SQLite): ${lastError}`);
  return { restored: false, error: lastError };
}

async function performSingleSnapshotUpload(db, dbFilePath) {
  if (!db || !dbFilePath) {
    return { uploaded: false };
  }
  if (restoreBlockedUploads) {
    return { uploaded: false, skipped: true, reason: 'RESTORE_FAILED_GUARD' };
  }

  const tempSnapshotPath = `${dbFilePath}.turso.tmp`;
  try { await fs.promises.rm(tempSnapshotPath, { force: true }); } catch {}

  let client = null;
  try {
    const normalizedPath = tempSnapshotPath.replace(/\\/g, '/').replace(/'/g, "''");
    db.exec(`VACUUM INTO '${normalizedPath}'`);

    const buf = await fs.promises.readFile(tempSnapshotPath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha256 === lastSha256) {
      lastError = null;
      return { uploaded: false, skipped: true, sha256 };
    }

    const gzBuf = await gzipAsync(buf, { level: 6 });
    const b64 = gzBuf.toString('base64');
    const chunks = [];
    for (let i = 0; i < b64.length; i += CHUNK_SIZE) {
      chunks.push(b64.slice(i, i + CHUNK_SIZE));
    }
    if (chunks.length === 0) chunks.push('');

    client = createTursoHttpClient();
    if (!schemaEnsured) {
      await withTursoTimeout(client, client.execute(SNAPSHOT_TABLE_SQL), 'schema');
      schemaEnsured = true;
    }

    const updatedAt = Date.now();
    const totalChunks = chunks.length;
    const statements = [
      {
        sql: 'DELETE FROM _sreenidhi_snapshots WHERE snapshot_id = ?',
        args: [SNAPSHOT_ID],
      },
      ...chunks.map((chunk, chunkIndex) => ({
        sql: 'INSERT INTO _sreenidhi_snapshots (snapshot_id, chunk_index, total_chunks, data_b64, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [SNAPSHOT_ID, chunkIndex, totalChunks, chunk, sha256, updatedAt],
      })),
    ];

    await withTursoTimeout(client, client.batch(statements, 'write'), 'upload');

    lastSha256 = sha256;
    lastUploadedAt = new Date().toISOString();
    lastError = null;

    console.log(`[TursoSync] Uploaded snapshot (${buf.length} bytes raw -> ${gzBuf.length} bytes gz, ${chunks.length} chunk(s))`);
    return {
      uploaded: true,
      rawBytes: buf.length,
      gzBytes: gzBuf.length,
      chunks: chunks.length,
      sha256,
    };
  } catch (err) {
    lastError = err?.message || String(err);
    console.warn(`[TursoSync] Upload failed: ${lastError}`);
    return { uploaded: false, error: lastError };
  } finally {
    try { await fs.promises.rm(tempSnapshotPath, { force: true }); } catch {}
    try {
      client?.close?.();
    } catch {}
  }
}

/**
 * Creates a hot SQLite VACUUM INTO snapshot and atomically uploads gzipped chunks to Turso.
 * Serializes concurrent triggers so rapid overlapping requests coalesce cleanly.
 */
export async function uploadSqliteSnapshotToTurso(db, dbFilePath) {
  if (!isTursoConfigured()) {
    return { uploaded: false };
  }

  if (uploading) {
    pendingUpload = true;
    return activeUploadPromise ?? { uploaded: false, queued: true };
  }

  uploading = true;
  const run = (async () => {
    let result = { uploaded: false };
    try {
      do {
        pendingUpload = false;
        result = await performSingleSnapshotUpload(db, dbFilePath);
      } while (pendingUpload);
      return result;
    } finally {
      uploading = false;
      pendingUpload = false;
      activeUploadPromise = null;
    }
  })();

  activeUploadPromise = run;
  return run;
}

/**
 * Debounces snapshot uploads after mutating HTTP requests so bursts coalesce into one Turso batch,
 * bounded by a 20s maxWaitMs ceiling so rapid non-telemetry writes cannot starve syncs.
 */
export function scheduleTursoSnapshotUpload(db, dbFilePath, delayMs = 5000, maxWaitMs = 20_000) {
  if (!isTursoConfigured()) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    void uploadSqliteSnapshotToTurso(db, dbFilePath);
  }, delayMs);
  debounceTimer.unref?.();

  if (!maxWaitTimer) {
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = null;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      void uploadSqliteSnapshotToTurso(db, dbFilePath);
    }, maxWaitMs);
    maxWaitTimer.unref?.();
  }
}

/**
 * Cancels any pending debounce timer and immediately flushes the latest snapshot to Turso.
 */
export async function flushTursoSnapshotNow(db, dbFilePath) {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (maxWaitTimer) {
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
  }
  return uploadSqliteSnapshotToTurso(db, dbFilePath);
}
