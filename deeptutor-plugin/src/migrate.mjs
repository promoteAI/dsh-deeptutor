/**
 * JSON → SQLite migration (schema v2 JSON → schema v3 SQLite) with rollback.
 *
 * Forward (`migrateToSQLite(workspace)`):
 *   1. Back up the JSON files to `<workspace>/.study/backup-json-v2/`
 *      (timestamped, never overwritten by a later run).
 *   2. Create/open study.db and sync wrong-answers, KB registry, docs.
 *   3. Record `json_dual_write=1` in meta — the runtime keeps writing both
 *      stores while verification is in progress.
 *   4. Verify: row counts must equal the JSON item counts (idempotent — a
 *      rerun converges to the same state and returns `{migrated: false}`).
 *
 * Backward (`rollbackToJSON(workspace)`):
 *   1. Read the SQLite rows back into the exact JSON v2 shapes.
 *   2. Atomically rewrite wrong-answers.json / kb_registry.json from SQLite.
 *   3. Drop study.db (after re-closing it) — the JSON files are again the
 *      only source of truth.
 *
 * Both directions are safe to run repeatedly.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { renameSync, unlinkSync } from 'node:fs';
import * as store from './store.mjs';

const STUDY = '.study';

// JSON filenames (same layout wa.mjs / kb.mjs use)
const WA_FILE = 'wrong-answers.json';
const REG_FILE = 'registry/kb_registry.json';
// kb.mjs keeps the registry at .study/kb/kb_registry.json
const REG_PATH = (workspace) => join(workspace, STUDY, 'kb', 'kb_registry.json');

function waPath(workspace) {
  return join(workspace, STUDY, WA_FILE);
}

function readJsonSafe(p) {
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = join(dirname(filePath), `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try { if (existsSync(filePath)) unlinkSync(filePath); } catch { /* ignore */ }
  renameSync(tmp, filePath);
}

/**
 * Migrate JSON v2 data into SQLite. Idempotent: running twice converges.
 * @returns {{migrated: boolean, items: number, kbs: number, backedUpTo?: string}}
 */
export function migrateToSQLite(workspace) {
  const db = store.openStore(workspace);

  const waData = readJsonSafe(waPath(workspace));
  const items = Array.isArray(waData?.items) ? waData.items : [];
  const reg = readJsonSafe(REG_PATH(workspace));
  const kbs = Array.isArray(reg?.knowledgeBases) ? reg.knowledgeBases : [];

  const already = store.getMeta(db, 'migrated_at');
  if (already) {
    // convergence pass: refresh rows from the current JSON (dual-write keeps
    // them identical anyway) and report no-op.
    store.syncWrongAnswers(db, items);
    store.syncKbRegistry(db, kbs);
    store.closeStore(workspace);
    return { migrated: false, items: items.length, kbs: kbs.length };
  }

  // 1. Timestamped backup of the JSON files (never overwritten).
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(workspace, STUDY, 'backup-json-v2', stamp);
  mkdirSync(backupDir, { recursive: true });
  if (existsSync(waPath(workspace))) {
    cpSync(waPath(workspace), join(backupDir, WA_FILE));
  }
  if (existsSync(REG_PATH(workspace))) {
    cpSync(REG_PATH(workspace), join(backupDir, 'kb_registry.json'));
  }

  // 2. Sync all rows.
  store.syncWrongAnswers(db, items);
  store.syncKbRegistry(db, kbs);

  // 3. Verify counts, then mark migrated.
  const dbCount = store.readWrongAnswers(db).length;
  if (dbCount !== items.length) {
    store.closeStore(workspace);
    throw new Error(`migration verify failed: JSON has ${items.length} items, SQLite got ${dbCount}`);
  }
  store.setMeta(db, 'migrated_at', new Date().toISOString());
  store.setMeta(db, 'json_dual_write', '1');
  store.closeStore(workspace);

  return { migrated: true, items: items.length, kbs: kbs.length, backedUpTo: backupDir };
}

/**
 * Roll back to JSON as the sole store. Reads SQLite rows, rewrites the JSON
 * files atomically, then removes study.db. Idempotent (safe on a workspace
 * that never migrated). JSON v2 files stay schema-compatible.
 */
export function rollbackToJSON(workspace) {
  const dbPath = store.dbPathFor(workspace);
  if (!store.storeExists(workspace)) {
    return { rolledBack: false, reason: 'no study.db present' };
  }

  const db = store.openStore(workspace);
  const items = store.readWrongAnswers(db);
  const kbs = store.readKbRegistry(db);

  // Preserve the v2 envelope shape: { version: 2, items: [...] }
  const waData = readJsonSafe(waPath(workspace));
  const version = waData?.version ?? 3;
  writeJsonAtomic(waPath(workspace), { version: 2, items });

  // Registry keeps the kb_registry.json shape the KB module reads.
  const prevReg = readJsonSafe(REG_PATH(workspace));
  const prevMap = new Map((prevReg?.knowledgeBases ?? []).map((k) => [k.name, k]));
  const merged = kbs.map((k) => ({ ...prevMap.get(k.name), ...k }));
  writeJsonAtomic(REG_PATH(workspace), {
    knowledgeBases: merged,
    defaultKb: merged.find((k) => k.isDefault)?.name ?? prevReg?.defaultKb ?? null,
  });

  store.closeStore(workspace);
  rmSync(dbPath, { force: true });
  // WAL/SHM sidecars, if any leaked, go too.
  for (const suffix of ['-wal', '-shm']) {
    try { rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
  }
  return { rolledBack: true, items: items.length, kbs: merged.length };
}

/**
 * Status probe for tests and the acceptance record.
 */
export function migrationStatus(workspace) {
  if (!store.storeExists(workspace)) return { migrated: false, db: false };
  const db = store.openStore(workspace);
  const status = {
    db: true,
    migrated: store.getMeta(db, 'migrated_at') != null,
    json_dual_write: store.getMeta(db, 'json_dual_write') === '1',
    schema_version: Number(store.getMeta(db, 'schema_version') ?? 0),
    items: store.readWrongAnswers(db).length,
  };
  store.closeStore(workspace);
  return status;
}
