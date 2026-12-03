#!/usr/bin/env node
/**
 * Migration CLI (M2):
 *   node tools/migrate.mjs up      [workspace]  # JSON v2 → SQLite (idempotent)
 *   node tools/migrate.mjs back    [workspace]  # SQLite → JSON v2 (rollback)
 *   node tools/migrate.mjs status  [workspace]  # migration status probe
 *
 * Default workspace: .demo-workspace (same default as demo-server).
 * Zero side effects on routes/protocol — this wraps src/migrate.mjs only.
 */
import { resolve } from 'node:path';
import {
  migrateToSQLite,
  rollbackToJSON,
  migrationStatus,
} from '../deeptutor-plugin/src/migrate.mjs';

const [cmd, wsArg] = process.argv.slice(2);
const workspace = resolve(wsArg || '.demo-workspace');

try {
  switch (cmd) {
    case 'up': {
      const r = migrateToSQLite(workspace);
      console.log(`[migrate] ${r.migrated ? 'migrated' : 'already migrated (converged)'}: items=${r.items} kbs=${r.kbs}${r.backedUpTo ? ` backup=${r.backedUpTo}` : ''}`);
      break;
    }
    case 'back': {
      const r = rollbackToJSON(workspace);
      console.log(`[migrate] ${r.rolledBack ? 'rolled back' : `no-op (${r.reason})`}${r.items != null ? `: items=${r.items} kbs=${r.kbs}` : ''}`);
      break;
    }
    case 'status': {
      const s = migrationStatus(workspace);
      console.log(`[migrate] ${JSON.stringify(s)}`);
      // explicit non-zero when not migrated, useful in scripts
      process.exitCode = s.migrated ? 0 : 3;
      break;
    }
    default:
      console.error('usage: node tools/migrate.mjs <up|back|status> [workspace]');
      process.exit(2);
  }
} catch (err) {
  console.error(`[migrate] FAILED: ${err?.message || err}`);
  if (err?.code === 'SQLITE_UNAVAILABLE') {
    console.error('[migrate] better-sqlite3 native module unavailable on this environment;');
    console.error('[migrate] fallback per task T-34: pure-JS storage stays authoritative, record the reason in the acceptance notes.');
  }
  process.exit(1);
}
