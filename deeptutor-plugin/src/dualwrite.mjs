/**
 * Dual-write bridge (M2, verification period).
 *
 * Policy: the JSON files (wa.mjs / kb.mjs) remain the source of truth the
 * runtime reads from. Every write the study routes perform is also mirrored
 * into SQLite (study.db) through this module, so verification can compare
 * both stores and the JSON export/import contract (schema v2) never breaks.
 *
 * Failure policy: a SQLite failure must never break the study flow — the
 * JSON write already succeeded when dual-write runs, so errors are captured
 * into a bounded in-memory error log (surfaced via dualWriteStatus()) and
 * the call still returns normally.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as store from './store.mjs';

/** Bounded ring of recent dual-write failures (diagnostics only). */
const errorLog = [];
const ERROR_LOG_MAX = 20;

function recordError(op, err) {
  errorLog.push({ op, at: new Date().toISOString(), message: err?.message || String(err) });
  if (errorLog.length > ERROR_LOG_MAX) errorLog.shift();
}

function withDb(workspace, op, fn) {
  try {
    if (store.SQLITE_UNAVAILABLE_REASON) return { skipped: 'sqlite-unavailable' };
    if (!store.storeExists(workspace)) return { skipped: 'not-migrated' };
    const db = store.openStore(workspace);
    try {
      const out = fn(db);
      return { ok: true, ...out };
    } finally {
      // Close per operation: the dual-write bridge runs inside whichever
      // process serves the routes, and rollback must be able to delete
      // study.db from another process — a lingering open handle (notably on
      // Windows) would make the db file undeletable. Write frequency here is
      // low (grade events, KB edits), so the open/close cost is negligible.
      store.closeStore(workspace);
    }
  } catch (err) {
    recordError(op, err);
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Mirror one wrong-answer upsert (grade route, per wrong item).
 */
export function dualWriteWrongAnswer(workspace, item) {
  return withDb(workspace, 'wrong-answer', (db) => {
    store.upsertWrongAnswer(db, item);
    return {};
  });
}

/**
 * Mirror the last-grade summary as a grade_history row.
 */
export function dualWriteGrade(workspace, gradeResult) {
  return withDb(workspace, 'grade', (db) => {
    const id = store.appendGrade(db, gradeResult);
    return { rowId: id };
  });
}

/**
 * Mirror a KB registry write: after kb.mjs touches kb_registry.json, refresh
 * the kb_registry table from it. Cheap — registry tables are tiny.
 */
export function syncKbRegistryFromJSON(workspace) {
  return withDb(workspace, 'kb-registry', (db) => {
    const p = join(workspace, '.study', 'kb', 'kb_registry.json');
    if (!existsSync(p)) return {};
    const reg = JSON.parse(readFileSync(p, 'utf8'));
    store.syncKbRegistry(db, Array.isArray(reg?.knowledgeBases) ? reg.knowledgeBases : []);
    return {};
  });
}

/**
 * Mirror a KB doc add/delete (kb_docs metadata table). Document *content*
 * stays in raw/*.md — SQLite holds the catalog, not the payload.
 */
export function dualWriteKbDoc(workspace, kb, slug, { title = '', deleted = false } = {}) {
  return withDb(workspace, 'kb-doc', (db) => {
    if (deleted) {
      store.deleteKbDoc(db, kb, slug);
    } else {
      store.upsertKbDoc(db, kb, slug, title || slug);
    }
    return {};
  });
}

/**
 * Diagnostics: recent dual-write errors + availability.
 */
export function dualWriteStatus() {
  return {
    available: !store.SQLITE_UNAVAILABLE_REASON,
    unavailableReason: store.SQLITE_UNAVAILABLE_REASON,
    recentErrors: errorLog.slice(),
  };
}

/** Test hook: clear the in-memory error log. */
export function resetDualWriteDiagnostics() {
  errorLog.length = 0;
}
