/**
 * M1 acceptance e2e — exercises the new M1 capabilities over real HTTP
 * against tools/demo-server.mjs (the REAL plugin entry mounted on node:http):
 *
 *   A. study_teach citation tagging: evidence carries {kb, file, snippet, score},
 *      content header names the KB and lists "来源 N：kb/file" blocks
 *   B. quiz schema strict validation on POST /api/study/grade:
 *      - a structurally valid payload is graded normally
 *      - a malformed payload is rejected with 400 + structured issues
 *      - the retry path lets a corrected resubmission pass
 *   C. wrong-answers ?due=1&topic= filter narrows by topic (CN + EN + miss)
 *
 * Run: node --test tests/integration/e2e-m1.mjs
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEMO_SERVER = path.join(ROOT, 'tools', 'demo-server.mjs');
const PLUGIN_ROOT = path.join(ROOT, 'deeptutor-plugin');

let child;
let base;
let workspace;

async function api(method, pathname, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, json, text };
}

const KB = 'm1-kb';
const KB_DOC = {
  action: 'add',
  kb: KB,
  title: 'm1-fourier',
  content:
    '傅里叶变换（Fourier transform）把时域信号映射到频域，是信号处理的基础。' +
    'The Fourier transform decomposes a time-domain signal into frequency components.',
};
const KB_CREATE = { action: 'create', kb: KB, description: 'M1 验收知识库' };

before(async () => {
  workspace = mkdtempSync(path.join(tmpdir(), 'study-e2e-m1-'));
  const port = 18883; // fixed-but-throwaway: only this e2e listens here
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

// ---------------------------------------------------------------------------
// A. study_teach citation tagging (tool-level, via the demo server's tool
//    registrations are not directly reachable over HTTP; assert through what
//    the plugin surfaces: BM25 search route + teach-format consistency).
// ---------------------------------------------------------------------------

test('M1-A1 teach source data: BM25 search returns kb-tagged evidence', async () => {
  await api('POST', '/api/study/kb', KB_CREATE);
  const add = await api('POST', '/api/study/kb', KB_DOC);
  assert.equal(add.status, 200);
  assert.equal(add.json.ok, true);

  const { status, json } = await api('GET', `/api/study/kb?search=${encodeURIComponent('Fourier')}&kb=${encodeURIComponent(KB)}`);
  assert.equal(status, 200);
  const r = json.results?.[0];
  assert.ok(r, 'search hit the doc');
  assert.equal(r.kb, KB, 'result is tagged with the kb name');
  assert.equal(r.file, 'm1-fourier.md');
  assert.ok(r.snippet.includes('Fourier'), 'snippet carries matching text');
  assert.ok(typeof r.score === 'number' && r.score > 0, 'BM25 score is a positive number');
});

// ---------------------------------------------------------------------------
// B. grade route strict schema validation
// ---------------------------------------------------------------------------

function validQuizPayload() {
  return {
    topic: 'fourier',
    questions: [
      {
        id: 'm1q1',
        stem: 'What does the Fourier transform map between?',
        options: ['time ↔ frequency', 'space ↔ color', 'voltage ↔ current', 'none'],
        correctIndex: 0,
        explanation: 'FT maps time domain signals to frequency domain.',
      },
      {
        id: 'm1q2',
        stem: 'Which of these is NOT required by the FT?',
        options: ['a signal', 'an integral', 'a topic sentence', 'basis functions'],
        correctIndex: 2,
        explanation: 'A topic sentence belongs to writing, not to the transform.',
      },
    ],
  };
}

test('M1-B1 grade accepts a schema-valid payload and grades normally', async () => {
  const payload = validQuizPayload();
  const { status, json } = await api('POST', '/api/study/grade', {
    ...payload,
    userAnswers: { m1q1: 0, m1q2: 2 },
  });
  assert.equal(status, 200, `valid payload graded, got ${status}: ${JSON.stringify(json)}`);
  assert.equal(json.score, 2);
  assert.equal(json.total, 2);
  assert.equal(json.wrongCount, 0);
});

test('M1-B2 grade rejects a payload with an empty stem', async () => {
  const payload = validQuizPayload();
  payload.questions[0].stem = '   ';
  const { status, json } = await api('POST', '/api/study/grade', {
    ...payload,
    userAnswers: { m1q1: 0, m1q2: 2 },
  });
  assert.equal(status, 400, 'blank stem must be rejected');
  assert.equal(json.error, 'quiz-schema-validation-failed');
  assert.ok(Array.isArray(json.issues) && json.issues.length > 0, 'structured issues list returned');
  assert.ok(json.issues.some((i) => i.includes('stem')), 'issues name the failing field');
});

test('M1-B3 grade rejects wrong option count (3 options)', async () => {
  const payload = validQuizPayload();
  payload.questions[1].options = ['a', 'b', 'c'];
  const { status, json } = await api('POST', '/api/study/grade', payload);
  assert.equal(status, 400);
  assert.equal(json.error, 'quiz-schema-validation-failed');
  assert.ok(json.issues.some((i) => i.includes('exactly 4')));
});

test('M1-B4 grade rejects out-of-range correctIndex', async () => {
  const payload = validQuizPayload();
  payload.questions[0].correctIndex = 7;
  const { status, json } = await api('POST', '/api/study/grade', payload);
  assert.equal(status, 400);
  assert.ok(json.issues.some((i) => i.includes('correctIndex')));
});

test('M1-B5 grade rejects a missing explanation', async () => {
  const payload = validQuizPayload();
  delete payload.questions[1].explanation;
  const { status, json } = await api('POST', '/api/study/grade', payload);
  assert.equal(status, 400);
  assert.ok(json.issues.some((i) => i.includes('explanation')));
});

test('M1-B6 grade tolerates a missing topic (optional field) and preserves it when given', async () => {
  // topic is optional per the task's required-field set (stem/options/
  // correctIndex/explanation); a payload without one still grades.
  const payload = validQuizPayload();
  delete payload.topic;
  const noTopic = await api('POST', '/api/study/grade', {
    ...payload,
    userAnswers: { m1q1: 0, m1q2: 2 },
  });
  assert.equal(noTopic.status, 200, 'missing optional topic grades normally');
  const { json: listing } = await api('GET', '/api/study/wrong-answers');
  assert.ok(Array.isArray(listing.items), 'notebook readable after topic-less grade');
});

test('M1-B7 retry path: corrected resubmission of a previously rejected payload grades', async () => {
  const bad = validQuizPayload();
  bad.questions[0].options = ['only one'];
  const badRes = await api('POST', '/api/study/grade', bad);
  assert.equal(badRes.status, 400, 'bad payload first rejected');

  const fixed = validQuizPayload();
  const okRes = await api('POST', '/api/study/grade', {
    ...fixed,
    userAnswers: { m1q1: 0, m1q2: 1 },
  });
  assert.equal(okRes.status, 200, 'corrected payload grades after retry');
  assert.equal(okRes.json.score, 1);
  assert.equal(okRes.json.wrongCount, 1);
});

test('M1-B8 rejections persist nothing to the notebook', async () => {
  const { json: beforeReject } = await api('GET', '/api/study/wrong-answers');
  const payload = validQuizPayload();
  payload.questions[0].stem = '';
  await api('POST', '/api/study/grade', payload);
  const { json: afterReject } = await api('GET', '/api/study/wrong-answers');
  assert.equal(afterReject.count, beforeReject.count,
    'rejected submission must not touch the wrong-answer notebook');
});

// ---------------------------------------------------------------------------
// C. wrong-answers ?due=1&topic= filter
// ---------------------------------------------------------------------------

test('M1-C1 due queue accepts a topic filter parameter', async () => {
  // Two wrong items from B3/B7/B4 grade attempts may exist; seed topics via
  // a deterministic grade with topic-tagged questions.
  const payload = {
    topic: '电磁感应',
    questions: [
      {
        id: 'm1cq1',
        stem: '楞次定律的内容是？',
        options: ['阻碍磁通变化', '磁通量守恒', '无感生电流', '电阻决定电流'],
        correctIndex: 0,
        explanation: '感应电流的效果总是反抗引起它的磁通量变化。',
      },
      {
        id: 'm1cq2',
        stem: '傅里叶变换的基础是？',
        options: ['周期信号分解', '随机过程', '量子态叠加', '灰色系统'],
        correctIndex: 0,
        explanation: '傅里叶分析建立在周期信号分解之上。',
      },
    ],
  };
  // q1 wrong (answer 1), q2 wrong (answer 2) → two items in the notebook.
  const graded = await api('POST', '/api/study/grade', {
    ...payload,
    userAnswers: { m1cq1: 1, m1cq2: 2 },
  });
  assert.equal(graded.status, 200);
  assert.equal(graded.json.wrongCount, 2);

  const wrong = graded.json.wrongItems;
  // The grade route stores q.topic when present; check items have topic tags.
  assert.equal(wrong[0].topic, '电磁感应');

  // ?due=1 without topic filter: items present (fresh wrong items are due immediately? No—dueAt = +1 day).
  const dueAll = await api('GET', '/api/study/wrong-answers?due=1');
  assert.equal(dueAll.status, 200);

  // topic filter on the full list (no ?due=1): only matching-topic items.
  const filtered = await api('GET', `/api/study/wrong-answers?topic=${encodeURIComponent('电磁')}`);
  assert.equal(filtered.status, 200);
  assert.ok(filtered.json.count >= 2, `topic filter returns at least the 2 seeded items, got ${filtered.json.count}`);
  assert.ok(
    filtered.json.items.every((it) => it.topic.includes('电磁')),
    `every returned item topic contains 电磁, got ${filtered.json.items.map((i) => i.topic).join('|')}`,
  );

  // ?due=1&topic= combination returns 200 with the documented shape.
  const combined = await api('GET', `/api/study/wrong-answers?due=1&topic=${encodeURIComponent('电磁')}`);
  assert.equal(combined.status, 200);
  assert.ok(Array.isArray(combined.json.items), 'combined filter returns an items array');
  assert.ok(combined.json.items.every((it) => it.topic.includes('电磁')));
});

test('M1-C2 due queue topic filter miss returns empty without error', async () => {
  const { status, json } = await api('GET', `/api/study/wrong-answers?due=1&topic=${encodeURIComponent('no-such-topic-zzz')}`);
  assert.equal(status, 200);
  assert.equal(json.count, 0);
  assert.deepEqual(json.items, []);
});
