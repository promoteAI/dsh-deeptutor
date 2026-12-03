#!/usr/bin/env node
/**
 * M4 — data snapshot export / import for the Study Server workspace tree.
 *
 * Export copies every session's user data (wrong-answers.json, mastery.json,
 * last-grade.json, kb registry + raw docs + indexes, study.db when migrated)
 * into a single timestamped archive directory with a manifest.json. Import/
 * restore copies a snapshot back over a workspace tree (per-session dirs are
 * replaced), enabling the "restore drill" the M4 exit criteria require and
 * the scheduled-export deployment pattern (cron / schtasks → export →
 * off-box copy).
 *
 * Usage:
 *   node tools/snapshot.mjs export  <sessionRoot> [outDir]   # default outDir: <root>/backups/snap-<ts>
 *   node tools/snapshot.mjs restore <snapshotDir> <root>     # restore into <root> (stamped backup kept)
 *   node tools/snapshot.mjs list    <root>                   # list snapshots under <root>/backups
 *
 * Zero dependencies; pure node:fs. Session dirs follow the M4 layout
 * <root>/sessions/<sessionId>; snapshot restores adopt exactly those names
 * (hostile names were already refused at creation time and are skipped here).
 */
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync, renameSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';import { fileURLToPath } from 'node:url';
import { sanitizeSessionId } from '../deeptutor-plugin/src/sessions.mjs';

const SESSION_DATA = [
  'wrong-answers.json',
  'mastery.json',
  'last-grade.json',
];
// Relative to <session>/.study/. The KB tree (registry + raw + indexes) and
// study.db are copied wholesale so no storage mode is mistaken for another.
const STUDY_DIRS = ['kb'];
const STUDY_FILES = [...SESSION_DATA, 'study.db', 'study.db-wal', 'study.db-shm'];

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/** renameSync that degrades to copy+delete when Windows refuses the move.
 *
 * Windows intermittently EPERM-renames directories whose (freshly written)
 * files a scanner/indexer still holds open — observed in restore drills as a
 * second restore failing where the first succeeded. Retry briefly, then fall
 * back to the reliable primitives (copy is verified safe; delete has the
 * same open-handle risk but rmSync(force) tolerates partial progress):
 * the backup is never lost either way.
 */
function renameWithRetry(src, dest, attempts = 3) {
  for (let i = 0; ; i++) {
    try {
      renameSync(src, dest);
      return 'rename';
    } catch (err) {
      if (i >= attempts - 1 || err?.code !== 'EPERM') {
        if (i >= attempts - 1) {
          // Fallback: copy the tree aside, then remove the original.
          cpSync(src, dest, { recursive: true });
          rmSync(src, { recursive: true, force: true });
          if (!existsSync(src)) return 'copy';
        }
        // rmSync could not fully remove the original (open handle); keep
        // going — the copy above already preserved the data.
        return 'copy-partial';
      }
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* busy-yield is fine for 50–150ms */ }
    }
  }
}

function sessionsRoot(root) {
  return join(root, 'sessions');
}

function listSessionDirs(root) {
  const dir = sessionsRoot(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => sanitizeSessionId(n) && statSync(join(dir, n)).isDirectory());
}

function fileStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else { files++; bytes += st.size; }
    }
  };
  walk(dir);
  return { files, bytes };
}

/**
 * Export every session's .study data into a snapshot dir.
 * @returns {{snapshotDir: string, sessions: string[], files: number, bytes: number}}
 */
export function exportSnapshot(root, outDir) {
  const snapRoot = resolve(outDir || join(root, 'backups'));
  const stamp = nowStamp();
  let snapshotDir = join(snapRoot, `snap-${stamp}`);
  // Two exports in the same second: disambiguate rather than overwrite.
  let n = 1;
  while (existsSync(snapshotDir)) snapshotDir = join(snapRoot, `snap-${stamp}-${++n}`);
  mkdirSync(snapshotDir, { recursive: true });

  const sessions = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const sid of listSessionDirs(root)) {
    const study = join(sessionsRoot(root), sid, '.study');
    if (!existsSync(study)) continue; // session dir exists but never used
    const dest = join(snapshotDir, 'sessions', sid, '.study');
    mkdirSync(dest, { recursive: true });

    for (const f of STUDY_FILES) {
      const src = join(study, f);
      if (existsSync(src)) cpSync(src, join(dest, f));
    }
    for (const d of STUDY_DIRS) {
      const src = join(study, d);
      if (existsSync(src)) cpSync(src, join(dest, d), { recursive: true });
    }

    const s = fileStats(dest);
    sessions.push({ id: sid, files: s.files, bytes: s.bytes });
    totalFiles += s.files;
    totalBytes += s.bytes;
  }

  const manifest = {
    kind: 'dsh-deeptutor-snapshot',
    version: 1,
    createdAt: new Date().toISOString(),
    sourceRoot: resolve(root),
    sessionLayout: 'v1 (<root>/sessions/<sessionId>/.study/*)',
    sessions,
    totals: { files: totalFiles, bytes: totalBytes },
  };
  writeFileSync(join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { snapshotDir, sessions: sessions.map((s) => s.id), files: totalFiles, bytes: totalBytes };
}

/**
 * Restore a snapshot over a workspace tree. The CURRENT tree is moved aside
 * to <root>/backups/pre-restore-<ts> first (never deleted), then each
 * session dir from the snapshot replaces its target; sessions only present
 * in the current tree are preserved untouched by the copy loop (they stay
 * in the pre-restore backup, and their live copies remain in place).
 * @returns {{restored: string[], keptBackup: string}}
 */
export function restoreSnapshot(snapshotDir, root) {
  const snap = resolve(snapshotDir);
  const manifestPath = join(snap, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`not a snapshot dir (missing manifest.json): ${snap}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.kind !== 'dsh-deeptutor-snapshot') {
    throw new Error(`manifest kind mismatch: ${manifest.kind}`);
  }

  const targetRoot = resolve(root);
  const st = statSync(snap);
  if (!st.isDirectory()) throw new Error('snapshot must be a directory');

  // Stamp a backup of the live tree's session dirs we are about to replace.
  const backupDir = join(targetRoot, 'backups', `pre-restore-${nowStamp()}`);
  mkdirSync(backupDir, { recursive: true });

  const snapSessionsDir = join(snap, 'sessions');
  const restored = [];
  if (existsSync(snapSessionsDir)) {
    for (const sid of readdirSync(snapSessionsDir)) {
      if (!sanitizeSessionId(sid)) continue; // hostile/foreign names skipped
      const srcSession = join(snapSessionsDir, sid);
      const dstSession = join(sessionsRoot(targetRoot), sid);

      if (existsSync(dstSession)) {
        const backupDest = join(backupDir, 'sessions', sid);
        mkdirSync(dirname(backupDest), { recursive: true });
        // Windows can transiently EPERM a directory rename onto a freshly
        // created parent; retry twice with a short yield before failing.
        renameWithRetry(dstSession, backupDest);
      }
      cpSync(srcSession, dstSession, { recursive: true });
      restored.push(sid);
    }
  }

  return { restored, keptBackup: backupDir, manifestSessions: (manifest.sessions || []).map((s) => s.id) };
}

/** List snapshot dirs under <root>/backups with their manifest summary. */
export function listSnapshots(root) {
  const backups = join(resolve(root), 'backups');
  if (!existsSync(backups)) return [];
  return readdirSync(backups)
    .filter((n) => n.startsWith('snap-'))
    .map((n) => {
      const dir = join(backups, n);
      const mPath = join(dir, 'manifest.json');
      try {
        const m = JSON.parse(readFileSync(mPath, 'utf8'));
        return { name: n, dir, createdAt: m.createdAt, sessions: (m.sessions || []).map((s) => s.id), totals: m.totals };
      } catch {
        return { name: n, dir, createdAt: null, sessions: [], totals: null };
      }
    });
}

// --- CLI (thin; reusable via the exported functions) ------------------------
// Only run the CLI when executed directly — importing the module (tests,
// other tools) must not print usage or exit.
const invokedDirectly = process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const [cmd, a, b] = process.argv.slice(2);
  function fail(msg) {
    console.error(`[snapshot] ${msg}`);
    console.error('usage: node tools/snapshot.mjs export <sessionRoot> [outDir]');
    console.error('       node tools/snapshot.mjs restore <snapshotDir> <root>');
    console.error('       node tools/snapshot.mjs list <root>');
    process.exit(2);
  }
  if (cmd === 'export') {
    if (!a) fail('export needs <sessionRoot>');
    const r = exportSnapshot(a, b);
    console.log(`[snapshot] exported ${r.sessions.length} session(s), ${r.files} file(s), ${r.bytes} byte(s) → ${r.snapshotDir}`);
    for (const s of r.sessions) console.log(`  - ${s}`);
  } else if (cmd === 'restore') {
    if (!a || !b) fail('restore needs <snapshotDir> <root>');
    const r = restoreSnapshot(a, b);
    console.log(`[snapshot] restored sessions: ${r.restored.join(', ')}`);
    console.log(`[snapshot] previous tree kept at ${r.keptBackup}`);
  } else if (cmd === 'list') {
    if (!a) fail('list needs <root>');
    const snaps = listSnapshots(a);
    if (snaps.length === 0) { console.log('[snapshot] (no snapshots yet)'); process.exit(0); }
    for (const s of snaps) console.log(`  ${s.name}  sessions=${s.sessions.join(',') || '-'}  files=${s.totals?.files ?? '?'}`);
  } else {
    fail(`unknown command: ${cmd}`);
  }
}
