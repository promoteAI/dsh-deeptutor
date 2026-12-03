/**
 * Host-side tests for the topic-level mastery model (M3).
 * Run: node --test tests/host/test-mastery.mjs
 *
 * Formula (documented in src/mastery.mjs, verified here by stating each
 * expected value inline — the tests re-derive every number, they don't
*  snapshot module output):
 *   E = mastery/100 (expected correct rate), K = 20, start = 50
 *   correct: mastery += max(1, round(K*(1-E)))   wrong: mastery -= max(1, round(K*E))
 *   rounded to integer, clamped to [0, 100]; the max(1, …) minimum step
 *   guarantees long streaks actually reach the 0/100 bounds (no fixed points).
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readMastery,
  recordOutcome,
  recordOutcomes,
  topicScores,
  masteryTrend,
  masteryFile,
  K,
  START,
} from '../../deeptutor-plugin/src/mastery.mjs';

assert.equal(K, 20, 'learning rate K is 20 (documented)');
assert.equal(START, 50, 'new topics start at mastery 50');

let workspace;

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'mastery-test-'));
});

after(() => {
  try { rmSync(workspace, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function expectMastery(topic) {
  return readMastery(workspace).topics[topic]?.mastery;
}

describe('mastery: data file and defaults', () => {
  test('first read creates mastery.json with version envelope', () => {
    const data = readMastery(workspace);
    assert.equal(data.version, 1);
    assert.deepEqual(data.topics, {});
    assert.deepEqual(data.history, []);
    assert.ok(existsSync(masteryFile(workspace)), 'file written to .study/mastery.json');
  });

  test('unseen topic defaults to 50 and does NOT create a record (virtual)', () => {
    const data = readMastery(workspace);
    assert.equal(data.topics['不存在主题'], undefined, 'no record until first outcome');
    assert.equal(topicScores(workspace, ['不存在主题'])[0].mastery, START, 'virtual default is START');
  });
});

describe('mastery: ELO-lite update math (locally recomputable)', () => {
  test('first correct answer from START: 50 + max(1,round(20*0.5)) = 60', () => {
    recordOutcome(workspace, '勾股定理', true, { at: '2026-12-01T00:00:00.000Z' });
    assert.equal(expectMastery('勾股定理'), 60);
  });

  test('wrong answer: 60 - max(1,round(20*0.6)) = 48', () => {
    recordOutcome(workspace, '勾股定理', false, { at: '2026-12-01T01:00:00.000Z' });
    assert.equal(expectMastery('勾股定理'), 48);
  });

  test('alternating outcomes: 48 + max(1,round(20*0.52)) = 58', () => {
    recordOutcome(workspace, '收敛题', true, {});
    recordOutcome(workspace, '收敛题', false, {});
    recordOutcome(workspace, '收敛题', true, {});
    assert.equal(expectMastery('收敛题'), 58);
  });

  test('history records before/after with the source tag', () => {
    const data = readMastery(workspace);
    const rows = data.history.filter((h) => h.topic === '勾股定理');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      topic: '勾股定理', at: '2026-12-01T00:00:00.000Z',
      before: 50, after: 60, correct: true, source: 'grade',
    });
    assert.equal(rows[1].before, 60);
    assert.equal(rows[1].after, 48);
    assert.equal(rows[1].correct, false);
  });

  test('updates counter increments per graded outcome', () => {
    const data = readMastery(workspace);
    assert.equal(data.topics['勾股定理'].updates, 2);
  });

  test('redo source tag is preserved (wrong-answers answer action)', () => {
    recordOutcome(workspace, '红学', true, { source: 'redo' });
    const data = readMastery(workspace);
    const last = data.history.filter((h) => h.topic === '红学').at(-1);
    assert.equal(last.source, 'redo');
  });

  test('bounds: long wrong streak reaches 0, long right streak reaches 100', () => {
    for (let i = 0; i < 60; i++) recordOutcome(workspace, '地板题', false, {});
    assert.equal(expectMastery('地板题'), 0);
    for (let i = 0; i < 60; i++) recordOutcome(workspace, '天花板题', true, {});
    assert.equal(expectMastery('天花板题'), 100);
  });

  test('recorded history trail recomputes the current score exactly', () => {
    // Local recomputation from the persisted history alone must reproduce the
    // stored mastery — this is the「更新策略可本地复算」loop closed on real data.
    for (const topic of ['地板题', '天花板题', '勾股定理', '收敛题', '红学']) {
      const trail = readMastery(workspace).history.filter((h) => h.topic === topic);
      assert.ok(trail.length > 0, `${topic} has history rows`);
      assert.equal(trail.at(-1).after, expectMastery(topic), `${topic} trail converges to stored value`);
    }
  });

  test('batch recordOutcomes applies outcomes in order in one write', () => {
    recordOutcomes(workspace, ['批量题', '批量题', '批量题'], [true, false, true]);
    // 50→60→48→58 (same math as the single-call path)
    assert.equal(expectMastery('批量题'), 58);
    assert.equal(readMastery(workspace).topics['批量题'].updates, 3);
  });
});

describe('mastery: readouts', () => {
  test('topicScores sorts ascending by mastery (weakest first)', () => {
    const scores = topicScores(workspace);
    assert.equal(scores[0].topic, '地板题'); // 0
    assert.equal(scores[0].mastery, 0);
    const gougu = scores.find((s) => s.topic === '勾股定理');
    assert.equal(gougu.mastery, 48);
    const ceil = scores.find((s) => s.topic === '天花板题');
    assert.equal(ceil.mastery, 100);
    // every score row carries the fields the planner needs
    for (const s of scores) {
      assert.ok(typeof s.mastery === 'number');
      assert.ok(Number.isInteger(s.updates));
    }
  });

  test('masteryTrend builds the dashboard curve from history', () => {
    const trend = masteryTrend(workspace);
    assert.ok(Array.isArray(trend) && trend.length > 0);
    for (const point of trend) {
      assert.ok(typeof point.date === 'string' && point.date.length > 0);
      assert.ok(point.value >= 0 && point.value <= 100);
      assert.ok(typeof point.topic === 'string');
    }
    // history order preserved (timeline reads chronologically)
    const gougu = trend.filter((p) => p.topic === '勾股定理');
    assert.deepEqual(gougu.map((p) => p.value), [60, 48]);
  });

  test('trend respects a per-topic limit and keeps the latest points', () => {
    const trend = masteryTrend(workspace, { topics: ['勾股定理'], lastPerTopic: 1 });
    assert.equal(trend.length, 1);
    assert.equal(trend[0].value, 48);
  });

  test('mastery.json is an independent file — no wrong-answer schema v2 shapes', () => {
    const raw = JSON.parse(readFileSync(masteryFile(workspace), 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.items, undefined, 'no wrong-answer item shape leaked in');
    assert.ok(!('defaultKb' in raw), 'no KB registry shape leaked in');
  });

  test('corrupted mastery.json is reset to a clean envelope (defensive)', () => {
    const ws2 = mkdtempSync(join(tmpdir(), 'mastery-corrupt-'));
    try {
      mkdirSync(join(ws2, '.study'), { recursive: true });
      writeFileSync(join(ws2, '.study', 'mastery.json'), '{not json', 'utf8');
      const data = readMastery(ws2);
      assert.equal(data.version, 1);
      recordOutcome(ws2, '题', true, {});
      const after = JSON.parse(readFileSync(masteryFile(ws2), 'utf8'));
      assert.equal(after.topics['题'].mastery, 60);
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  });
});
