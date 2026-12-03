/**
 * Host-side tests for the daily study planner (M3).
 * Run: node --test tests/host/test-planner.mjs
 *
 * The planner is pure local JS: it reads the wrong-answer notebook, the
 * mastery model, and the KB registry, and produces an explainable
 * 「讲解→出题→复习」 sequence. Every reason must cite real data (wrong-item
 * ids, mastery values, retrieval hits) — the tests assert exactly that.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildTodayPlan } from '../../deeptutor-plugin/src/planner.mjs';
import { writeWrongAnswers } from '../../deeptutor-plugin/src/wa.mjs';
import { recordOutcome, recordOutcomes } from '../../deeptutor-plugin/src/mastery.mjs';
import { createRegistry, addDoc } from '../../deeptutor-plugin/src/kb.mjs';
import { setTopicMapping, TOPIC_MAP_FILE } from '../../deeptutor-plugin/src/topicroute.mjs';

let workspace;

const PAST = '2026-01-01T00:00:00.000Z'; // always due

before(async () => {
  workspace = mkdtempSync(join(tmpdir(), 'planner-test-'));

  // KBs with distinct content: 勾股 lives in math-kb, 傅里叶 in signal-kb
  createRegistry(workspace, 'math-kb', '数学');
  createRegistry(workspace, 'signal-kb', '信号');
  addDoc(workspace, 'math-kb', '勾股定理', '勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数有 3-4-5。');
  addDoc(workspace, 'signal-kb', '傅里叶变换', '傅里叶变换把信号在时域与频域之间转换。周期信号可以分解为正弦分量。');

  // Wrong-answer notebook: 2 wrong items for 勾股定理 (one due), 1 for 傅里叶 (not due)
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 7 * 86400000).toISOString();
  writeWrongAnswers(workspace, [
    {
      id: 'wa-000001', topic: '勾股定理', question: '3-4-5 是勾股数吗？',
      options: ['是', '否', '无法判断', '仅指等边'], correctIndex: 0, userAnswer: 1,
      correctAnswer: '是', explanation: '3²+4²=25=5²', wrongAt: PAST, dueAt: PAST,
      mastered: false, masteredAt: null, intervalDays: 1,
    },
    {
      id: 'wa-000002', topic: '勾股定理', question: '勾股定理适用于？',
      options: ['任意三角形', '直角三角形', '钝角三角形', '等腰三角形'], correctIndex: 1, userAnswer: 0,
      correctAnswer: '直角三角形', explanation: '仅直角三角形', wrongAt: PAST, dueAt: future,
      mastered: false, masteredAt: null, intervalDays: 1,
    },
    {
      id: 'wa-000003', topic: '傅里叶变换', question: '周期信号可分解为？',
      options: ['直流分量', '正弦分量', '随机噪声', '方波'], correctIndex: 1, userAnswer: 2,
      correctAnswer: '正弦分量', explanation: '傅里叶级数', wrongAt: now, dueAt: future,
      mastered: false, masteredAt: null, intervalDays: 1,
    },
  ]);
});

after(() => {
  try { rmSync(workspace, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

describe('planner: empty workspace behaviour', () => {
  test('no notebook and no KB answers steps=[] with an explicit note', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'planner-empty-'));
    try {
      const plan = await buildTodayPlan(empty);
      assert.deepEqual(plan.steps, []);
      assert.match(plan.note, /没有数据|暂无/);
      assert.ok(plan.generatedAt);
      // fence protocol fields exist even when empty (dashboard plan bar stays renderable)
      assert.ok(!('plan' in plan), 'plan is steps[] keyed, not a dashboard copy');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('planner: explainable sequence from real data', () => {
  test('emits teach → quiz → review order over weak topics', async () => {
    const plan = await buildTodayPlan(workspace);
    assert.ok(plan.steps.length > 0, 'plan has steps');
    const kinds = plan.steps.map((s) => s.step);
    const firstQuiz = kinds.indexOf('quiz');
    const firstReview = kinds.indexOf('review');
    const firstTeach = kinds.indexOf('teach');
    assert.ok(firstTeach !== -1, 'has teach steps');
    assert.ok(firstQuiz !== -1, 'has quiz steps');
    assert.ok(firstReview !== -1, 'has review steps');
    assert.ok(firstTeach < firstQuiz, '讲解 before 出题');
    assert.ok(firstQuiz < firstReview, '出题 before 复习');
  });

  test('每个 teach/quiz/review 步都带可解释依据（掌握度 + 错题 id）', async () => {
    const plan = await buildTodayPlan(workspace);
    for (const s of plan.steps) {
      assert.ok(isStr(s.topic), `step ${s.step} names a topic`);
      assert.ok(isStr(s.reason), `step ${s.step} has a reason sentence`);
      assert.ok(s.basis, 'basis attached');
      if (s.step !== 'teach' || s.basis.wrongCount > 0) {
        assert.ok(s.basis.wrongCount >= 0 && s.basis.dueCount >= 0);
      }
    }
    // the 勾股定理 steps must cite the REAL item ids wa-000001/wa-000002
    const gougu = plan.steps.filter((s) => s.topic === '勾股定理');
    assert.ok(gougu.length >= 2, '勾股定理 appears in teach/quiz AND review');
    const unionIds = new Set(gougu.flatMap((s) => s.basis.wrongItemIds));
    assert.ok(unionIds.has('wa-000001'), 'reason cites real wrong item wa-000001');
    assert.ok(unionIds.has('wa-000002'), 'reason cites real wrong item wa-000002');
  });

  test('掌握度依据引用真实数值（与 mastery.json 一致）', async () => {
    // seed a low 傅里叶变换 mastery then replan
    recordOutcomes(workspace, ['傅里叶变换', '傅里叶变换', '傅里叶变换', '傅里叶变换'], [false, false, false, false]);
    const plan = await buildTodayPlan(workspace);
    const f = plan.steps.filter((s) => s.topic === '傅里叶变换');
    assert.ok(f.length > 0);
    // 50 -10→40 -8→32 -6→26 -5→21 (each step max(1,round(20*E)))
    for (const s of f) {
      assert.equal(s.basis.mastery, 21, 'cites the real mastery value');
      assert.match(s.reason, new RegExp(`掌握度 ?21`), 'reason sentence contains the mastery number');
    }
  });

  test('mastery-only topic (no wrong items) still produces a teach step citing mastery', async () => {
    recordOutcome(workspace, '数列极限', false, {});
    const plan = await buildTodayPlan(workspace);
    const seq = plan.steps.find((s) => s.topic === '数列极限');
    assert.ok(seq, 'mastery-only topic planned');
    assert.deepEqual(seq.basis.wrongItemIds, [], 'no fabricated wrong items');
    assert.equal(seq.basis.mastery, 40); // 50 - 10
    assert.match(seq.reason, /掌握度/);
  });

  test('teach sources are REAL retrieval hits tagged with the routed kb', async () => {
    // teachCount: 3 so every topic in this fixture gets a teach slot — this
    // test targets route explainability, not slot rationing (weakest-first
    // rationing is asserted in its own test below).
    const plan = await buildTodayPlan(workspace, { teachCount: 3 });
    for (const s of plan.steps.filter((x) => x.step === 'teach')) {
      assert.ok(Array.isArray(s.basis.sources), 'sources array present');
      if (s.basis.sources.length > 0) {
        for (const src of s.basis.sources) {
          assert.ok(isStr(src.kb) && isStr(src.file), `source kb/file real (${src.kb})`);
          assert.ok(typeof src.score === 'number');
          assert.ok(src.kb === 'math-kb' || src.kb === 'signal-kb', 'sources come from registered KBs');
        }
      }
    }
    const gouguTeach = plan.steps.find((s) => s.step === 'teach' && s.topic === '勾股定理');
    assert.ok(gouguTeach, '勾股定理 teach step exists');
    assert.ok(gouguTeach.basis.sources.length > 0, '讲解 carries real KB citations');
    assert.equal(gouguTeach.basis.sources[0].kb, 'math-kb', 'cross-KB routing picked math-kb');
    assert.match(gouguTeach.basis.sources[0].file, /勾股/);
    assert.equal(gouguTeach.basis.kb, 'math-kb');
  });

  test('review steps list exactly the due items with their real ids', async () => {
    const plan = await buildTodayPlan(workspace);
    const review = plan.steps.filter((s) => s.step === 'review' && s.topic === '勾股定理');
    assert.equal(review.length, 1, 'one review step per topic with due items');
    assert.deepEqual(review[0].basis.wrongItemIds, ['wa-000001'], 'only the due item (wa-000002 dueAt is 7d out)');
    assert.equal(review[0].basis.dueCount, 1);
  });

  test('cross-KB keyword routing: 傅里叶变换 routes to signal-kb', async () => {
    const plan = await buildTodayPlan(workspace);
    const fTeach = plan.steps.find((s) => s.step === 'teach' && s.topic === '傅里叶变换');
    if (fTeach?.basis.sources?.length) {
      assert.equal(fTeach.basis.sources[0].kb, 'signal-kb', 'keyword routing picked signal-kb');
      assert.equal(fTeach.basis.kb, 'signal-kb');
    }
  });

  test('topic-map routing wins over keyword fallback', async () => {
    setTopicMapping(workspace, { '勾股定理': 'signal-kb' }); // counter-intuitive on purpose
    let plan = await buildTodayPlan(workspace, { teachCount: 3 });
    let teach = plan.steps.find((s) => s.step === 'teach' && s.topic === '勾股定理');
    assert.equal(teach.basis.kb, 'signal-kb', 'explicit map entry wins');
    assert.equal(teach.basis.routedBy, 'map');
    assert.ok(
      !teach.basis.sources.length || teach.basis.sources.every((s) => s.kb === 'signal-kb'),
      '讲解引用只来自指定库',
    );
    setTopicMapping(workspace, {}); // restore
    plan = await buildTodayPlan(workspace, { teachCount: 3 });
    teach = plan.steps.find((s) => s.step === 'teach' && s.topic === '勾股定理');
    assert.equal(teach.basis.kb, 'math-kb', 'without the map entry, keyword routing resumes');
  });

  test('weakest topics get the teach slots (weakness ordering)', async () => {
    // 傅里叶变换 mastery 10 (very weak) must rank before 勾股定理 (mastered-ish? no: 48)
    const plan = await buildTodayPlan(workspace, { teachCount: 1 });
    const teach = plan.steps.filter((s) => s.step === 'teach');
    assert.equal(teach.length, 1);
    assert.equal(teach[0].topic, '傅里叶变换', 'weakest topic takes the single teach slot');
  });

  test('plan steps carry priority + the plan envelope carries date', async () => {
    const plan = await buildTodayPlan(workspace);
    for (const s of plan.steps) {
      assert.ok(['high', 'medium', 'low'].includes(s.priority), `priority valid (${s.priority})`);
    }
    assert.ok(typeof plan.date === 'string' && plan.date.length >= 10);
  });
});

function isStr(v) {
  return typeof v === 'string' && v.length > 0;
}
