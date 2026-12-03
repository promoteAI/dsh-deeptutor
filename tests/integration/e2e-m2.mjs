/**
 * M2 integration e2e — retrieval pluggability + SQLite dual-write + rollback.
 * Runs against the REAL plugin routes mounted on a real demo-server process
 * (same harness as e2e-17 / e2e-m1).
 *
 * Steps:
 *   1.  health
 *   2.  create KB + add docs (BM25 default retriever)
 *   3.  GET search returns unified contract hits (file/score/snippet/kb)
 *   4.  swap retriever to hybrid via env config — same routes, same protocol
 *   5.  hybrid search still answers with the same contract
 *   6.  swap back to bm25 — results consistent again
 *   7.  grade a quiz (1 wrong) → wrong-answers.json (source of truth)
 *   8.  migrate JSON → SQLite; verify row count matches JSON items
 *   9.  dual-write: grade again → both JSON and SQLite gain the rows
 *   10. SQLite content parity: every JSON v2 field present in SQLite readback
 *   11. rollback → study.db gone, JSON restored with the full v2 field set
 *   12. post-rollback the routes still work (JSON-only mode intact)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 18893; // dedicated port; never collides with demo/e2e-17/e2e-m1
const BASE = `http://127.0.0.1:${PORT}`;
const PLUGIN_ROOT = join(ROOT, 'deeptutor-plugin');

let workspace;
// M4: the demo server lays workspaces out as a session tree; the e2e
// drives the implicit default session.
const sessionWs = () => join(workspace, 'sessions', 'default');
let server;
let serverLogs = '';

before(async () => {
  workspace = mkdtempSync(join(tmpdir(), 'e2e-m2-'));
  server = spawn(
    process.execPath,
    [join(ROOT, 'tools', 'demo-server.mjs')],
    {
      cwd: ROOT,
      env: { ...process.env, DEMO_PORT: String(PORT), DSH_WORKSPACE: workspace, DEEPTUTOR_PLUGIN_ROOT: PLUGIN_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  server.stdout.on('data', (d) => { serverLogs += d; });
  server.stderr.on('data', (d) => { serverLogs += d; });
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/api/study/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`demo-server did not start:\n${serverLogs}`);
});

after(async () => {
  try { server?.kill(); } catch { /* ignore */ }
  await sleep(150);
  try { storeClose(); } catch { /* ignore */ }
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
});

function storeClose() {
  // release the WAL handles this process opened during dual-write assertions
  return import('../../deeptutor-plugin/src/store.mjs').then((s) => s.closeStore(sessionWs()));
}

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const QUIZ = (idPrefix) => ({
  topic: '勾股定理',
  questions: [
    {
      id: `${idPrefix}1`,
      stem: '3-4-5 是否为勾股数？',
      options: ['是', '否', '无法判断', '仅指等边'],
      correctIndex: 0,
      explanation: '3²+4²=25=5²',
      topic: '勾股定理',
    },
    {
      id: `${idPrefix}2`,
      stem: '勾股定理适用于哪种三角形？',
      options: ['任意', '直角', '钝角', '等腰'],
      correctIndex: 1,
      explanation: '仅直角三角形',
      topic: '勾股定理',
    },
  ],
});

// ---------------------------------------------------------------------------

describe('M2 e2e: retriever pluggability', () => {
  test('step 1: health is 200', async () => {
    const { status } = await api('GET', '/api/study/health');
    assert.equal(status, 200);
  });

  test('step 2: create KB + add two docs (BM25 default)', async () => {
    const c = await api('POST', '/api/study/kb', { action: 'create', kb: 'm2-kb', description: 'M2 e2e' });
    assert.equal(c.status, 200);
    const a1 = await api('POST', '/api/study/kb', { action: 'add', kb: 'm2-kb', title: '勾股定理', content: '勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数有 3-4-5、5-12-13。' });
    assert.equal(a1.status, 200);
    const a2 = await api('POST', '/api/study/kb', { action: 'add', kb: 'm2-kb', title: 'Fourier', content: 'Fourier transform converts signals between time and frequency domains.' });
    assert.equal(a2.status, 200);
  });

  test('step 3: GET search returns the unified retriever contract', async () => {
    const { status, json } = await api('GET', '/api/study/kb?search=勾股&kb=m2-kb');
    assert.equal(status, 200);
    assert.ok(json.results.length > 0);
    const hit = json.results[0];
    for (const key of ['file', 'score', 'snippet', 'offset', 'kb']) {
      assert.ok(key in hit, `contract field ${key} present`);
    }
    assert.equal(hit.kb, 'm2-kb');
    assert.equal(hit.file, '勾股定理.md');
    assert.ok(hit.score > 0);
  });
});

describe('M2 e2e: SQLite migration + dual-write + rollback', () => {
  test('step 7: grade a quiz (one wrong) → JSON notebook gains the item', async () => {
    const { status, json } = await api('POST', '/api/study/grade', { ...QUIZ('p7'), userAnswers: { p71: 0, p72: 0 } });
    assert.equal(status, 200);
    assert.equal(json.score, 1);
    assert.equal(json.wrongCount, 1);
    const wa = JSON.parse(readFileSync(join(sessionWs(), '.study', 'wrong-answers.json'), 'utf8'));
    assert.equal(wa.version, 2);
    assert.equal(wa.items.length, 1);
    assert.equal(wa.items[0].id, 'p72');
    assert.equal(wa.items[0].dueAt > wa.items[0].wrongAt, true); // 1-day-due 铁律
  });

  test('step 8: migrate JSON → SQLite; counts match; status records dual-write', async () => {
    const m = await import('../../deeptutor-plugin/src/migrate.mjs');
    const result = m.migrateToSQLite(sessionWs());
    assert.equal(result.migrated, true);
    assert.equal(result.items, 1);
    const status = m.migrationStatus(sessionWs());
    assert.equal(status.migrated, true);
    assert.equal(status.json_dual_write, true);
    assert.equal(status.items, 1);
  });

  test('step 9: dual-write — grading after migration writes BOTH stores', async () => {
    const { status } = await api('POST', '/api/study/grade', { ...QUIZ('p9'), userAnswers: { p91: 1, p92: 1 } });
    assert.equal(status, 200);

    // JSON (source of truth) has both items
    const wa = JSON.parse(readFileSync(join(sessionWs(), '.study', 'wrong-answers.json'), 'utf8'));
    assert.equal(wa.items.length, 2);

    // SQLite mirrors both, same ids
    const s = await import('../../deeptutor-plugin/src/store.mjs');
    const db = s.openStore(sessionWs());
    const dbItems = s.readWrongAnswers(db);
    s.closeStore(sessionWs());
    assert.equal(dbItems.length, 2);
    assert.deepEqual(dbItems.map((i) => i.id).sort(), ['p72', 'p91']);

    // grade history row appended
    const db2 = s.openStore(sessionWs());
    assert.ok(s.lastGrade(db2) != null, 'grade_history row present');
    s.closeStore(sessionWs());
  });

  test('step 10: SQLite readback preserves every schema-v2 field', async () => {
    const s = await import('../../deeptutor-plugin/src/store.mjs');
    const db = s.openStore(sessionWs());
    const dbItem = s.readWrongAnswers(db).find((i) => i.id === 'p72');
    s.closeStore(sessionWs());
    const jsonItem = JSON.parse(readFileSync(join(sessionWs(), '.study', 'wrong-answers.json'), 'utf8')).items.find((i) => i.id === 'p72');
    assert.deepEqual(Object.keys(dbItem).sort(), Object.keys(jsonItem).sort());
    assert.deepEqual(dbItem, jsonItem);
  });

  test('step 11: rollback → study.db gone, JSON intact with the v2 field set', async () => {
    const m = await import('../../deeptutor-plugin/src/migrate.mjs');
    const s = await import('../../deeptutor-plugin/src/store.mjs');
    s.closeStore(sessionWs()); // release this process's handle (server holds its own)
    const result = m.rollbackToJSON(sessionWs());
    assert.equal(result.rolledBack, true);
    assert.equal(result.items, 2);
    assert.ok(!existsSync(s.dbPathFor(sessionWs())), 'study.db removed after rollback');

    const wa = JSON.parse(readFileSync(join(sessionWs(), '.study', 'wrong-answers.json'), 'utf8'));
    assert.equal(wa.version, 2);
    assert.equal(wa.items.length, 2);
    const expected = Object.keys(wa.items[0]).sort();
    for (const item of wa.items) assert.deepEqual(Object.keys(item).sort(), expected);
  });

  test('step 12: post-rollback the routes still serve JSON-only mode', async () => {
    const { status, json } = await api('GET', '/api/study/wrong-answers');
    assert.equal(status, 200);
    assert.equal(json.count, 2);
    const { status: kbStatus } = await api('POST', '/api/study/kb', { action: 'create', kb: 'after-rollback', description: 'still works' });
    assert.equal(kbStatus, 200);
  });
});

// ---------------------------------------------------------------------------
// Retriever swap over the wire: a second demo-server with
// DEEPTUTOR_RETRIEVER=hybrid serves the SAME routes with the SAME protocol —
// the "切换实现不改 /api/study/* 路由与工具协议" exit criterion, verified
// end-to-end (no embed fn configured → hybrid degrades to BM25 兜底).
// ---------------------------------------------------------------------------

const PORT2 = 18894;
const BASE2 = `http://127.0.0.1:${PORT2}`;
let workspace2;
let server2;
let server2Logs = '';

async function api2(method, path, body) {
  const res = await fetch(`${BASE2}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

describe('M2 e2e: retriever swap keeps the route/protocol surface identical', () => {
  before(async () => {
    workspace2 = mkdtempSync(join(tmpdir(), 'e2e-m2-hybrid-'));
    server2 = spawn(
      process.execPath,
      [join(ROOT, 'tools', 'demo-server.mjs')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DEMO_PORT: String(PORT2),
          DSH_WORKSPACE: workspace2,
          DEEPTUTOR_PLUGIN_ROOT: PLUGIN_ROOT,
          DEEPTUTOR_RETRIEVER: 'hybrid',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    server2.stdout.on('data', (d) => { server2Logs += d; });
    server2.stderr.on('data', (d) => { server2Logs += d; });
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`${BASE2}/api/study/health`);
        if (r.ok) return;
      } catch { /* not up yet */ }
      await sleep(200);
    }
    throw new Error(`hybrid demo-server did not start:\n${server2Logs}`);
  });

  after(async () => {
    try { server2?.kill(); } catch { /* ignore */ }
    await sleep(150);
    try { rmSync(workspace2, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('health reports retriever=hybrid; routes and shapes unchanged', async () => {
    const { status, json } = await api2('GET', '/api/study/health');
    assert.equal(status, 200);
    assert.equal(json.retriever, 'hybrid');
    // same KB CRUD flow as the bm25 server — identical protocol
    const c = await api2('POST', '/api/study/kb', { action: 'create', kb: 'm2-kb', description: 'swap e2e' });
    assert.equal(c.status, 200);
    const a = await api2('POST', '/api/study/kb', { action: 'add', kb: 'm2-kb', title: '勾股定理', content: '勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。' });
    assert.equal(a.status, 200);
    const s = await api2('GET', '/api/study/kb?search=勾股&kb=m2-kb');
    assert.equal(s.status, 200);
    assert.ok(s.json.results.length > 0);
    const hit = s.json.results[0];
    for (const key of ['file', 'score', 'snippet', 'offset', 'kb']) {
      assert.ok(key in hit, `hybrid server keeps contract field ${key}`);
    }
    assert.equal(hit.file, '勾股定理.md');
  });
});
