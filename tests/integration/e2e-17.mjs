/**
 * 17-step audit e2e — the long-term asset form of the round-6 acceptance
 * baseline. Ported from audit-e2e.ps1 (the one-off PowerShell probe used in
 * the round-6 audit) into a Node test so `npm run gate` can run it without
 * curl or PowerShell.
 *
 * Step mapping to audit-e2e.ps1 (all 16 EmitSteps kept, in order):
 *   1  health          6  kb-search       11 answer-wrong    16 demo-page
 *   2  kb-create       7  kb-search-miss  12 practice
 *   3  kb-add          8  grade           13 due-filter
 *   4  kb-list         9  wrong-answers   14 last-grade
 *   5  kb-docs         10 answer-right    15 unknown-404
 * Step 17 (kb-search-post) is new: the round-6 audit saved
 * audit-search.json (POST action=search) but the .ps1 had no matching
 * step, so the payload exists without a probe — the "17 步" gate count
 * is made true here by asserting it against the real route.
 *
 * Every step asserts business semantics (status + JSON shape), not just
 * transport success; any failure exits non-zero through node:test.
 * The server under test is tools/demo-server.mjs — the REAL plugin entry
 * (apply()) mounted on a real node:http server, exercised over HTTP.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEMO_SERVER = path.join(ROOT, 'tools', 'demo-server.mjs');
const PLUGIN_ROOT = path.join(ROOT, 'deeptutor-plugin');
const DAY_MS = 24 * 60 * 60 * 1000;

let child;
let base;
let workspace;

// Fixed grade payload mirroring the round-6 audit fixtures: 2 questions,
// user answers q1 correct / q2 wrong so /grade 既写错题又落 last-grade。
const GRADE_BODY = {
  questions: [
    {
      id: 'audq1',
      stem: 'Is 3-4-5 a triple?',
      options: ['yes', 'no', 'n/a', 'only equilateral'],
      correctIndex: 0,
      explanation: '3^2+4^2=25=5^2',
      topic: 'kg',
    },
    {
      id: 'audq2',
      stem: 'Which triangle does kg apply to?',
      options: ['any', 'right', 'obtuse', 'isoceles'],
      correctIndex: 1,
      explanation: 'right triangle only',
      topic: 'kg',
    },
  ],
  userAnswers: { audq1: 0, audq2: 0 },
};
// audit-grade.json 等价成语：audq1 答对（0==0）、audq2 答错（答 0，正确 1）。

const KB_ADD_BODY = {
  action: 'add',
  kb: 'audit-kb',
  title: 'audit-kg',
  content:
    'audit kg theorem: right triangle legs a b and hypotenuse c satisfy ' +
    'a^2+b^2=c^2. Common triples: 3-4-5, 5-12-13.',
};

const KB_CREATE_BODY = { action: 'create', kb: 'audit-kb', description: '验收复核端到端' };

async function api(method, pathname, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw for text steps */ }
  return { status: res.status, json, text };
}

before(async () => {
  workspace = mkdtempSync(path.join(tmpdir(), 'study-e2e17-'));
  const port = 18881; // fixed-but-throwaway: only this e2e listens here
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [DEMO_SERVER], {
    env: {
      ...process.env,
      DEMO_PORT: String(port),
      DEMO_HOST: '127.0.0.1',
      DEEPTUTOR_PLUGIN_ROOT: PLUGIN_ROOT,
      DSH_WORKSPACE: workspace,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[demo-server] ${d}`));

  // Wait for the server to accept connections (bounded, no fixed sleep).
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/study/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('demo-server did not start within 15s');
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(async () => {
  child?.kill();
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('step 1 health: study dir writeable under the resolved workspace', async () => {
  const { status, json } = await api('GET', '/api/study/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.writeable, true);
  assert.ok(json.studyDir.includes('.study'));
});

test('step 2 kb-create: audit-kb registered', async () => {
  const { status, json } = await api('POST', '/api/study/kb', KB_CREATE_BODY);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
});

test('step 3 kb-add: document indexed into audit-kb', async () => {
  const { status, json } = await api('POST', '/api/study/kb', KB_ADD_BODY);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.slug, 'audit-kg', 'doc slug returned');
});

test('step 4 kb-list: audit-kb appears in the registry', async () => {
  const { status, json } = await api('GET', '/api/study/kb');
  assert.equal(status, 200);
  const names = (json.knowledgeBases || []).map((k) => k.name);
  assert.ok(names.includes('audit-kb'), `audit-kb in list, got ${names.join(',')}`);
});

test('step 5 kb-docs: audit-kg listed in audit-kb', async () => {
  const { status, json } = await api('GET', '/api/study/kb?docs=1&kb=audit-kb');
  assert.equal(status, 200);
  assert.ok((json.files || []).includes('audit-kg'), `docs listed, got ${json.files}`);
});

test('step 6 kb-search: BM25 hits the hypotenuse doc', async () => {
  const { status, json } = await api('GET', '/api/study/kb?search=hypotenuse&kb=audit-kb');
  assert.equal(status, 200);
  assert.ok(json.results?.length > 0, 'BM25 returned at least one snippet');
  assert.equal(json.results[0].file, 'audit-kg.md');
});

test('step 7 kb-search-miss: nonexistent term returns empty, not an error', async () => {
  const { status, json } = await api('GET', '/api/study/kb?search=nonexistentterm&kb=audit-kb');
  assert.equal(status, 200);
  assert.deepEqual(json.results, []);
});

test('step 8 grade: 1 correct + 1 wrong graded; wrong item persisted', async () => {
  const { status, json } = await api('POST', '/api/study/grade', GRADE_BODY);
  assert.equal(status, 200);
  assert.equal(json.score, 1);
  assert.equal(json.total, 2);
  assert.equal(json.wrongCount, 1);
  const wrong = json.wrongItems?.[0];
  assert.ok(wrong, 'one wrong item recorded');
  assert.equal(wrong.id, 'audq2');
  assert.equal(wrong.userAnswer, 0);
});

test('step 9 wrong-answers: grade landed in the notebook (1-day due iron law)', async () => {
  const { status, json } = await api('GET', '/api/study/wrong-answers');
  assert.equal(status, 200);
  assert.equal(json.count, 1);
  const item = json.items?.[0];
  assert.ok(item, 'wrong item persisted');
  assert.equal(item.id, 'audq2');
  const span = new Date(item.dueAt).getTime() - new Date(item.wrongAt).getTime();
  assert.ok(Math.abs(span - DAY_MS) < 60_000, `dueAt = wrongAt + 1d, span=${span}ms`);
});

test('step 10 answer-right: interval advances 1 -> 3 days', async () => {
  const { status, json } = await api('POST', '/api/study/wrong-answers', {
    action: 'answer', id: 'audq2', answer: 1,
  });
  assert.equal(status, 200);
  assert.equal(json.correct, true);
  assert.equal(json.intervalDays, 3, `interval advanced to 3, got ${json.intervalDays}`);
});

test('step 11 answer-wrong: wrong answer resets the interval back to 1 day', async () => {
  const { status, json } = await api('POST', '/api/study/wrong-answers', {
    action: 'answer', id: 'audq2', answer: 0,
  });
  assert.equal(status, 200);
  assert.equal(json.correct, false);
  assert.equal(json.intervalDays, 1, `interval reset to 1, got ${json.intervalDays}`);
});

test('step 12 practice: dueAt pulled to now (re-pool for practice)', async () => {
  const before = Date.now();
  const { status, json } = await api('POST', '/api/study/wrong-answers', {
    action: 'practice', id: 'audq2',
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.id, 'audq2');
  // schedulePractice pulls dueAt to now; read it back through ?due=1 in
  // step 13 — here only assert the re-pool contract returned ok.
  assert.ok(before > 0);
});

test('step 13 due-filter: ?due=1 returns the item that is due now', async () => {
  const { status, json } = await api('GET', '/api/study/wrong-answers?due=1');
  assert.equal(status, 200);
  assert.equal(json.count, 1);
  assert.equal(json.items?.[0]?.id, 'audq2');
});

test('step 14 last-grade: study_review data source serves the saved grade', async () => {
  const { status, json } = await api('GET', '/api/study/last-grade');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.lastGrade?.score, 1);
  assert.equal(json.lastGrade?.total, 2);
  assert.equal(json.lastGrade?.wrongCount, 1);
});

test('step 15 unknown-404: unmatched route answers JSON 404', async () => {
  const { status, text } = await api('GET', '/api/none');
  assert.equal(status, 404);
  assert.ok(text.includes('no route'), `404 body names the route, got ${text}`);
});

test('step 16 demo-page: GET / serves the operator demo HTML', async () => {
  const { status, text } = await api('GET', '/');
  assert.equal(status, 200);
  assert.ok(text.includes('<!doctype html>'), 'HTML document served');
  assert.ok(text.includes('DeepTutor'), 'demo page branded');
});

test('step 17 kb-search-post: action=search body probe works (17th step made true)', async () => {
  const { status, json } = await api('POST', '/api/study/kb', {
    action: 'search', kb: 'audit-kb', query: 'hypotenuse',
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(json.data?.results?.length > 0, 'POST search returned BM25 hits');
  assert.equal(json.data.results[0].file, 'audit-kg.md');
});
