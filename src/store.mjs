/**
 * SQLite storage layer (M2) — better-sqlite3, schema v3.
 *
 * Scope (task T-34): wrong-answer notebook, grade history, and KB metadata
 * move into SQLite under `<workspace>/.study/study.db`. The JSON files remain
 * the export/import-compatible source of truth during the dual-write
 * verification period: every SQLite write also writes the JSON file (JSON
 * 双写), and the migration script can roll back fully.
 *
 * Schema v2 compatibility: every wrong-answer field of the JSON schema v2 is
 * preserved verbatim (id, topic, question, options, correctIndex, userAnswer,
 * correctAnswer, explanation, wrongAt, dueAt, mastered, masteredAt,
 * intervalDays) — no field dropped.
 *
 * Failure policy: SQLite is an additive store during verification. If the
 * native module is unavailable (this file fails to import), callers must fall
 * back to the JSON-only path (wa.mjs / kb.mjs) and record the reason.
 */

import { join, dirname } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';

let Database = null;
/** Set when better-sqlite3 failed to load; JSON-only callers report this. */
export let SQLITE_UNAVAILABLE_REASON = null;
try {
  // lazy dynamic import keeps the JSON-only fallback possible when the native
  // module is missing (e.g. a target env without node-gyp toolchain)
  Database = (await import('better-sqlite3')).default;
} catch (err) {
  Database = null;
  SQLITE_UNAVAILABLE_REASON = err?.message || String(err);
}

export const SCHEMA_VERSION = 3;
export const DB_FILE = 'study.db';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wrong_answers (
  id            TEXT PRIMARY KEY,
  topic         TEXT NOT NULL DEFAULT '',
  question      TEXT NOT NULL DEFAULT '',
  options       TEXT NOT NULL DEFAULT '["","","",""]',  -- JSON array of 4 strings
  correct_index INTEGER NOT NULL DEFAULT 0,
  user_answer   INTEGER,
  correct_answer TEXT NOT NULL DEFAULT '',
  explanation   TEXT NOT NULL DEFAULT '',
  wrong_at      TEXT NOT NULL,
  due_at        TEXT NOT NULL,
  mastered      INTEGER NOT NULL DEFAULT 0,
  mastered_at   TEXT,
  interval_days INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_wrong_answers_due ON wrong_answers (due_at);
CREATE INDEX IF NOT EXISTS idx_wrong_answers_topic ON wrong_answers (topic);

CREATE TABLE IF NOT EXISTS grade_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  graded_at     TEXT NOT NULL,
  score         INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  wrong_count   INTEGER NOT NULL,
  payload       TEXT NOT NULL   -- full grade result JSON (perQuestion, wrongItems)
);
CREATE INDEX IF NOT EXISTS idx_grade_history_time ON grade_history (graded_at);

CREATE TABLE IF NOT EXISTS kb_registry (
  name        TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kb_docs (
  kb         TEXT NOT NULL,
  slug       TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kb, slug)
);
`;

// ---------------------------------------------------------------------------
// Connection management (one Database per workspace path, reused)
// ---------------------------------------------------------------------------

/** @type {Map<string, import('better-sqlite3').Database>} */
const connections = new Map();

/**
 * Open (or reuse) the study DB for a workspace. Throws when better-sqlite3
 * is unavailable — callers treat that as the JSON-only fallback signal.
 */
export function openStore(workspace) {
  if (!Database) {
    const err = new Error(`better-sqlite3 unavailable: ${SQLITE_UNAVAILABLE_REASON}`);
    err.code = 'SQLITE_UNAVAILABLE';
    throw err;
  }
  const dbPath = dbPathFor(workspace);
  let db = connections.get(dbPath);
  if (!db) {
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(SCHEMA_SQL);
    setMeta(db, 'schema_version', String(SCHEMA_VERSION));
    connections.set(dbPath, db);
  }
  return db;
}

/** Close and forget the cached connection (used by tests and rollback). */
export function closeStore(workspace) {
  const dbPath = dbPathFor(workspace);
  const db = connections.get(dbPath);
  if (db) {
    db.close();
    connections.delete(dbPath);
  }
}

export function dbPathFor(workspace) {
  return join(workspace, '.study', DB_FILE);
}

export function storeExists(workspace) {
  return existsSync(dbPathFor(workspace));
}

/**
 * Readiness probe for the storage subsystem (M4). JSON-only mode is a
 * SUPPORTED state (the native module may be unavailable), so it reports
 * ready — the grouped health view surfaces the mode either way. A
 * migrated store must be openable and carry the current schema version;
 * anything else is a genuine readiness failure.
 * @returns {{mode: 'sqlite'|'json-only', schemaVersion: number|null, ready: boolean, reason?: string}}
 */
export function storeReadiness(workspace) {
  if (!Database) {
    return {
      mode: 'json-only',
      schemaVersion: null,
      ready: true,
      reason: `better-sqlite3 unavailable: ${SQLITE_UNAVAILABLE_REASON}`,
    };
  }
  if (!storeExists(workspace)) {
    return { mode: 'json-only', schemaVersion: null, ready: true };
  }
  try {
    const db = openStore(workspace);
    const version = Number(getMeta(db, 'schema_version'));
    const ready = version === SCHEMA_VERSION;
    return {
      mode: 'sqlite',
      schemaVersion: Number.isFinite(version) ? version : null,
      ready,
      ...(ready ? {} : { reason: `schema version ${version} != expected ${SCHEMA_VERSION}` }),
    };
  } catch (err) {
    return { mode: 'sqlite', schemaVersion: null, ready: false, reason: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// meta helpers
// ---------------------------------------------------------------------------

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

// ---------------------------------------------------------------------------
// Wrong-answer notebook (schema v2 field set, 1:1 with wa.mjs JSON items)
// ---------------------------------------------------------------------------

/** JSON v2 item -> row. `options` is stored as its JSON string. */
function itemToRow(item) {
  return {
    id: item.id,
    topic: item.topic ?? '',
    question: item.question ?? '',
    options: JSON.stringify(
      (Array.isArray(item.options) ? item.options : []).slice(0, 4).concat(Array(4).fill('')).slice(0, 4),
    ),
    correct_index: typeof item.correctIndex === 'number' ? item.correctIndex : 0,
    user_answer: item.userAnswer === undefined || item.userAnswer === null ? null : item.userAnswer,
    correct_answer: item.correctAnswer ?? '',
    explanation: item.explanation ?? '',
    wrong_at: item.wrongAt ?? new Date().toISOString(),
    due_at: item.dueAt ?? new Date().toISOString(),
    mastered: item.mastered ? 1 : 0,
    mastered_at: item.masteredAt ?? null,
    interval_days: typeof item.intervalDays === 'number' ? item.intervalDays : 1,
  };
}

/** Row -> JSON v2 item (exact v2 field set, options parsed back to array). */
function rowToItem(row) {
  let options = [];
  try { options = JSON.parse(row.options); } catch { options = []; }
  return {
    id: row.id,
    topic: row.topic,
    question: row.question,
    options: Array.isArray(options) ? options : [],
    correctIndex: row.correct_index,
    userAnswer: row.user_answer,
    correctAnswer: row.correct_answer,
    explanation: row.explanation,
    wrongAt: row.wrong_at,
    dueAt: row.due_at,
    mastered: !!row.mastered,
    masteredAt: row.mastered_at,
    intervalDays: row.interval_days,
  };
}

const UPSERT_WA = `
INSERT INTO wrong_answers
  (id, topic, question, options, correct_index, user_answer, correct_answer,
   explanation, wrong_at, due_at, mastered, mastered_at, interval_days)
VALUES
  (@id, @topic, @question, @options, @correct_index, @user_answer, @correct_answer,
   @explanation, @wrong_at, @due_at, @mastered, @mastered_at, @interval_days)
ON CONFLICT(id) DO UPDATE SET
  topic = excluded.topic,
  question = excluded.question,
  options = excluded.options,
  correct_index = excluded.correct_index,
  user_answer = excluded.user_answer,
  correct_answer = excluded.correct_answer,
  explanation = excluded.explanation,
  wrong_at = excluded.wrong_at,
  due_at = excluded.due_at,
  mastered = excluded.mastered,
  mastered_at = excluded.mastered_at,
  interval_days = excluded.interval_days
`;

/** Upsert one wrong-answer item (idempotent on id). */
export function upsertWrongAnswer(db, item) {
  db.prepare(UPSERT_WA).run(itemToRow(item));
}

/** Upsert the full items array in one transaction (used by migration sync). */
export function syncWrongAnswers(db, items) {
  const tx = db.transaction((rows) => {
    db.prepare('DELETE FROM wrong_answers').run();
    for (const item of rows) db.prepare(UPSERT_WA).run(itemToRow(item));
  });
  tx(items);
}

/** All wrong-answer items as JSON v2 objects, ordered by insertion id. */
export function readWrongAnswers(db) {
  return db
    .prepare('SELECT * FROM wrong_answers ORDER BY rowid')
    .all()
    .map(rowToItem);
}

// ---------------------------------------------------------------------------
// Grade history
// ---------------------------------------------------------------------------

/** Append one grade result; returns the row id. */
export function appendGrade(db, gradeResult, gradedAt) {
  const info = db
    .prepare(
      'INSERT INTO grade_history (graded_at, score, total, wrong_count, payload) VALUES (?, ?, ?, ?, ?)',
    )
    .run(
      gradedAt ?? new Date().toISOString(),
      gradeResult.score ?? 0,
      gradeResult.total ?? 0,
      gradeResult.wrongCount ?? 0,
      JSON.stringify(gradeResult),
    );
  return info.lastInsertRowid;
}

/** Most recent grade result (parsed payload) or null. */
export function lastGrade(db) {
  const row = db
    .prepare('SELECT payload FROM grade_history ORDER BY id DESC LIMIT 1')
    .get();
  if (!row) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}

/** All grade results, oldest first. */
export function readGrades(db) {
  return db
    .prepare('SELECT payload FROM grade_history ORDER BY id')
    .all()
    .map((r) => { try { return JSON.parse(r.payload); } catch { return null; } })
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// KB metadata
// ---------------------------------------------------------------------------

const UPSERT_KB = `
INSERT INTO kb_registry (name, description, created_at, updated_at, is_default)
VALUES (@name, @description, @created_at, @updated_at, @is_default)
ON CONFLICT(name) DO UPDATE SET
  description = excluded.description,
  updated_at = excluded.updated_at,
  is_default = excluded.is_default
`;

export function syncKbRegistry(db, registries) {
  const tx = db.transaction((rows) => {
    db.prepare('DELETE FROM kb_registry').run();
    for (const kb of rows) {
      db.prepare(UPSERT_KB).run({
        name: kb.name,
        description: kb.description ?? '',
        created_at: kb.createdAt ?? new Date().toISOString(),
        updated_at: kb.updatedAt ?? new Date().toISOString(),
        is_default: kb.isDefault ? 1 : 0,
      });
    }
  });
  tx(registries);
}

export function readKbRegistry(db) {
  return db
    .prepare('SELECT * FROM kb_registry ORDER BY created_at')
    .all()
    .map((r) => ({
      name: r.name,
      description: r.description,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      isDefault: !!r.is_default,
    }));
}

const UPSERT_KB_DOC = `
INSERT INTO kb_docs (kb, slug, title, created_at, updated_at)
VALUES (@kb, @slug, @title, @created_at, @updated_at)
ON CONFLICT(kb, slug) DO UPDATE SET
  title = excluded.title,
  updated_at = excluded.updated_at
`;

export function upsertKbDoc(db, kb, slug, title, updatedAt) {
  const now = updatedAt ?? new Date().toISOString();
  const existing = db
    .prepare('SELECT created_at FROM kb_docs WHERE kb = ? AND slug = ?')
    .get(kb, slug);
  db.prepare(UPSERT_KB_DOC).run({
    kb,
    slug,
    title: title ?? slug,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  });
}

export function deleteKbDoc(db, kb, slug) {
  db.prepare('DELETE FROM kb_docs WHERE kb = ? AND slug = ?').run(kb, slug);
}

export function deleteKb(db, kb) {
  db.prepare('DELETE FROM kb_docs WHERE kb = ?').run(kb);
  db.prepare('DELETE FROM kb_registry WHERE name = ?').run(kb);
}
