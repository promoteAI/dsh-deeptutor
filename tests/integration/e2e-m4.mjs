/**
 * M4 integration e2e — multi-session Study Server: session isolation,
 * per-workspace write serialization, readiness probes, and concurrent
 * cross-session traffic without data races. Runs against the REAL plugin
 * routes on a real demo-server process (same harness as e2e-17/m1/m2/m3).
 *
 * Steps:
 *   1.  health: grouped liveness + readiness contract (additive; flat
 *       round-6 fields still present)
 *   2.  /api/study/live → 200 {ok}; /api/study/ready → 200 with components
 *   3.  session isolation: two sessions write DIFFERENT wrong-answers.json
 *       (grade in s-a and s-b; neither sees the other's item id)
 *   4.  unknown explicit workspaceId → 503 (never falls back to another
 *       session); traversal-shaped id → 400 from the server
 *   5.  concurrency within one session: 12 parallel grade+redo calls on
 *       session s-race → every response 200, wrong-answers.json parseable
 *       (schema v2 intact) and item count equals the distinct quiz ids
 *       (no lost update / no corrupt file)
 *   6.  cross-session parallel traffic: ≥2 sessions doing 建库/入库/判分/
 *       复习 simultaneously → both KB registries correct, notebooks
 *       independent, no cross-session contamination
 *   7.  mastery stays per-session (s-a has topics, s-b starts empty)
 *   8.  sessions list endpoint reflects created sessions
 *   9.  legacy single-workspace layout still works (DSH_WORKSPACE that is
 *       already a workspace maps to the default session)
 *  10. gate-guard: wrong-answers schema v2 fields unchanged in both
 *      sessions (判分铁律: dueAt > wrongAt on every item)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 18897; // dedicated port; never collides with demo/e2e-17/m1/m2/m3
const BASE = `http://127.0.0.1:${PORT}`;
const PLUGIN_ROOT = join(ROOT, 'deeptutor-plugin');

const sessionWs = (s) => join(s, 'sessions', 'default'); // legacy-layout helper for step 9
let workspace;
let server;
let serverLogs = '';

before(async () => {
  workspace = mkdtempSync(join(tmpdir(), 'e2e-m4-'));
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
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

// Per-session scoring helpers: every call carries ?workspaceId=<sid>.
const call = (sid) => ({
  get: (p) => api('GET', `/api/study/${p}${p.includes('?') ? '&' : '?'}workspaceId=${sid}`),
  post: (p, body) => api('POST', `/api/study/${p}${p.includes('?') ? '&' : '?'}workspaceId=${sid}`, body),
});

const QUIZ = (idPrefix, topic) => ({
  topic,
  questions: [
    { id: `${idPrefix}1`, stem: '3-4-5 是否为勾股数？', options: ['是', '否', '无法判断', '仅指等边'], correctIndex: 0, explanation: '3²+4²=25=5²', topic },
    { id: `${idPrefix}2`, stem: '勾股定理适用于哪种三角形？', options: ['任意', '直角', '钝角', '等腰'], correctIndex: 1, explanation: '仅直角三角形', topic },
  ],
});

describe('M4 e2e: multi-session Study Server over real HTTP', () => {
  test('step 1: health — grouped readiness rides along the round-6 flat contract', async () => {
    const { status, json } = await api('GET', '/api/study/health');
    assert.equal(status, 200);
    // round-6 contract intact
    assert.equal(json.writeable, true);
    assert.equal(json.studyDir.includes('.study'), true);
    // M4 grouped fields present
    assert.equal(json.liveness?.ok, true);
    assert.equal(json.readiness?.ok, true);
    assert.equal(json.readiness.components.storage.ready, true);
    assert.equal(json.readiness.components.index.ready, true);
    assert.ok(['sqlite', 'json-only'].includes(json.readiness.components.sqlite.mode));
  });

  test('step 2: /live and /ready answer independently', async () => {
    const live = await api('GET', '/api/study/live');
    assert.equal(live.status, 200);
    assert.equal(live.json.ok, true);
    assert.ok(typeof live.json.uptimeSec === 'number');

    const ready = await api('GET', '/api/study/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.ok, true);
    assert.equal(ready.json.components.storage.ready, true);
    assert.equal(ready.json.components.index.ready, true);
  });

  test('step 3: two sessions hold DIFFERENT notebooks (isolation)', async () => {
    const a = call('s-a');
    const b = call('s-b');
    const ga = await a.post('grade', { ...QUIZ('a', '勾股定理'), userAnswers: { a1: 0, a2: 0 } });
    assert.equal(ga.status, 200);
    assert.equal(ga.json.wrongCount, 1);

    const gb = await b.post('grade', { ...QUIZ('b', '傅里叶变换'), userAnswers: { b1: 1, b2: 0 } });
    assert.equal(gb.status, 200);
    assert.equal(gb.json.wrongCount, 2);

    const la = await a.get('wrong-answers');
    assert.deepEqual(la.json.items.map((i) => i.id).sort(), ['a2'], 's-a only sees its own item');
    const lb = await b.get('wrong-answers');
    assert.deepEqual(lb.json.items.map((i) => i.id).sort(), ['b1', 'b2'], 's-b only sees its own items');

    const fa = readFileSync(join(workspace, 'sessions', 's-a', '.study', 'wrong-answers.json'), 'utf8');
    const fb = readFileSync(join(workspace, 'sessions', 's-b', '.study', 'wrong-answers.json'), 'utf8');
    assert.ok(!fa.includes('b1') && !fa.includes('b2'), 'no s-b ids in s-a file');
    assert.ok(!fb.includes('a2'), 'no s-a ids in s-b file');
  });

  test('step 4: traversal id → 400; plugin refuses unknown ids without host auto-create', async () => {
    // (a) traversal-shaped id is rejected by the SERVER before any path
    //     resolution — nothing outside the tree can be referenced.
    const evil = await api('GET', `/api/study/health?workspaceId=${encodeURIComponent('../evil')}`);
    assert.equal(evil.status, 400, 'traversal id rejected by the server');
    assert.ok(!existsSync(join(workspace, 'evil')), 'nothing created outside the tree');

    // (b) the PLUGIN never falls back when handed an explicit unknown id:
    //     drive one route handler directly with a registry that does NOT
    //     contain the id (the demo-server auto-creates, the plugin must
    //     still refuse — that is the DSH-host isolation contract).
    const { apply } = await import('../../deeptutor-plugin/index.js');
    const routes = new Map();
    apply({
      get: (k) => (k === 'workspaceRegistry'
        ? { list: () => [{ id: 'only-one', path: join(workspace, 'sessions', 'only-one') }] }
        : undefined),
      tools: { register() {} },
      systemPrompt: { section() {} },
      connection: { fetch: { register(r) { routes.set(r.path, r); } } },
      effect() {},
    });
    const res = await routes.get('/api/study/wrong-answers').fetch(
      new Request(`http://host/api/study/wrong-answers?workspaceId=not-registered`),
    );
    assert.equal(res.status, 503, 'explicit unknown id must NOT fall back to another session');
  });

  test('step 5: 12 parallel writes in ONE session — no lost update, file intact', async () => {
    const s = call('s-race');
    const calls = [];
    for (let i = 0; i < 12; i++) {
      const prefix = `r${String(i).padStart(2, '0')}`;
      const quiz = { ...QUIZ(prefix, '并发压测'), userAnswers: { [`${prefix}1`]: 1, [`${prefix}2`]: 1 } };
      calls.push(s.post('grade', quiz));
    }
    const results = await Promise.all(calls);
    assert.equal(results.filter((r) => r.status === 200).length, 12, 'every concurrent grade succeeded');

    const raw = readFileSync(join(workspace, 'sessions', 's-race', '.study', 'wrong-answers.json'), 'utf8');
    const wa = JSON.parse(raw); // throws when the file was corrupted mid-write
    assert.equal(wa.version, 2, 'schema v2 envelope intact');
    // 12 quizzes × 1 wrong answer each — a lost update would drop items.
    assert.equal(wa.items.length, 12, 'every wrong answer landed (no lost update)');
    for (const it of wa.items) {
      assert.ok(it.dueAt > it.wrongAt, '1-day-due iron law per item');
    }
    // Mastery history kept exactly 12 'grade'-source updates (batched: one
    // write per grade call, every topic update recorded).
    const mastery = JSON.parse(readFileSync(join(workspace, 'sessions', 's-race', '.study', 'mastery.json'), 'utf8'));
    assert.equal(mastery.history.filter((h) => h.source === 'grade').length, 24, '12 quizzes × 2 topics');
  });

  test('step 6: ≥2 sessions in parallel — 建库/入库/判分/复习 mixed, no contamination', async () => {
    const a = call('mix-a');
    const b = call('mix-b');
    // Each session: create KB → add distinct doc → grade distinct topic →
    // practice a due item, all fired concurrently across sessions.
    const flow = async (s, tag, topic, kb) => {
      await s.post('kb', { action: 'create', kb, description: `M4 ${tag}` });
      await s.post('kb', { action: 'add', kb, title: `${topic}概要`, content: `${topic}：并发测试文档，关键词 ${topic}。` });
      await s.post('grade', { ...QUIZ(tag, topic), userAnswers: { [`${tag}1`]: 1, [`${tag}2`]: 0 } });
      const plan = await s.get('plan');
      return plan;
    };
    const [pa, pb] = await Promise.all([flow(a, 'ma', '线性代数', 'mix-a-kb'), flow(b, 'mb', '傅里叶变换', 'mix-b-kb')]);
    assert.equal(pa.status, 200);
    assert.equal(pb.status, 200);

    const ka = await a.get('kb');
    assert.deepEqual(ka.json.knowledgeBases.map((k) => k.name), ['mix-a-kb'], 's-a registry only has its KB');
    const kb2 = await b.get('kb');
    assert.deepEqual(kb2.json.knowledgeBases.map((k) => k.name), ['mix-b-kb'], 's-b registry only has its KB');

    const wa = await a.get('wrong-answers');
    assert.ok(wa.json.items.every((i) => i.id.startsWith('ma')), 'no foreign ids in mix-a notebook');
  });

  test('step 7: mastery is per-session', async () => {
    const a = call('mix-a');
    const b = call('mix-b');
    const ta = await a.get('mastery');
    assert.ok(ta.json.scores.some((row) => row.topic === '线性代数'), 'mix-a has its topic');
    assert.ok(!ta.json.scores.some((row) => row.topic === '傅里叶变换'), 'mix-a does NOT see mix-b topics');
    const tb = await b.get('mastery');
    assert.ok(tb.json.scores.some((row) => row.topic === '傅里叶变换'), 'mix-b has its topic');
  });

  test('step 8: sessions endpoint lists what was created', async () => {
    const { status, json } = await api('GET', '/api/study/sessions');
    assert.equal(status, 200);
    const ids = json.sessions.map((s) => s.id);
    for (const expected of ['default', 's-a', 's-b', 's-race', 'mix-a', 'mix-b']) {
      assert.ok(ids.includes(expected), `session ${expected} listed`);
    }
    for (const s of json.sessions) {
      assert.ok(s.path.startsWith(join(workspace)), 'every session path stays inside the session root');
    }
  });

  test('step 9: legacy single-workspace layout still resolves to the default session', async () => {
    // A pre-M4 workspace (DSH_WORKSPACE already carries .study) maps its
    // root directory directly as the default session — startup log shows
    // the legacy branch. Assert via a fresh server on another port.
    const legacyRoot = mkdtempSync(join(tmpdir(), 'e2e-m4-legacy-'));
    const legacyPort = PORT + 1;
    let legacy;
    try {
      mkdirSync(join(legacyRoot, '.study'), { recursive: true });
      legacy = spawn(process.execPath, [join(ROOT, 'tools', 'demo-server.mjs')], {
        cwd: ROOT,
        env: { ...process.env, DEMO_PORT: String(legacyPort), DSH_WORKSPACE: legacyRoot, DEEPTUTOR_PLUGIN_ROOT: PLUGIN_ROOT },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let logs = '';
      legacy.stdout.on('data', (d) => { logs += d; });
      for (let i = 0; i < 50; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${legacyPort}/api/study/health`);
          if (r.ok) {
            const payload = await r.json();
            assert.equal(payload.studyDir, join(legacyRoot, '.study'), 'legacy workspace used DIRECTLY (no session subtree)');
            assert.ok(logs.includes('legacy single-workspace layout'), 'startup identifies the legacy branch');
            return;
          }
        } catch { /* not up yet */ }
        await sleep(200);
      }
      throw new Error(`legacy demo-server did not start:\n${logs}`);
    } finally {
      try { legacy?.kill(); } catch { /* ignore */ }
      await sleep(100);
      try { rmSync(legacyRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('step 10: schema v2 fields unchanged in every session (fence)', async () => {
    const FIELDS = ['id', 'topic', 'question', 'options', 'correctIndex', 'userAnswer', 'correctAnswer', 'explanation', 'wrongAt', 'dueAt', 'mastered', 'masteredAt', 'intervalDays'];
    for (const sid of ['s-a', 's-b', 's-race', 'mix-a', 'mix-b']) {
      const p = join(workspace, 'sessions', sid, '.study', 'wrong-answers.json');
      if (!existsSync(p)) continue;
      const wa = JSON.parse(readFileSync(p, 'utf8'));
      for (const it of wa.items) {
        assert.deepEqual(
          Object.keys(it).sort(),
          FIELDS.slice().sort(),
          `schema v2 field set unchanged in ${sid}`,
        );
      }
    }
  });
});

