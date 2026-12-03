/**
 * Host-side tests for cross-KB topic routing (M3).
 * Run: node --test tests/host/test-topicroute.mjs
 *
 * Routing is a LOCAL rule: an explicit topic→kb map (keyword/theme mapping
 * table, stored as .study/kb/topic-map.json) wins; otherwise keyword overlap
 * between the topic and KB names/descriptions/doc titles decides, and an
 * empty KB set falls back to the default KB.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  routeTopic,
  readTopicMapping,
  setTopicMapping,
  TOPIC_MAP_FILE,
} from '../../deeptutor-plugin/src/topicroute.mjs';
import { createRegistry, addDoc, listRegistries } from '../../deeptutor-plugin/src/kb.mjs';

let workspace;

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'topicroute-test-'));
  createRegistry(workspace, 'math-kb', '初中数学知识库');
  createRegistry(workspace, 'signal-kb', '信号与系统');
  createRegistry(workspace, 'history-kb', '');
  addDoc(workspace, 'math-kb', '勾股定理', '勾股定理：直角三角形两直角边与斜边。');
  addDoc(workspace, 'math-kb', '一元二次方程', '一元二次方程 ax^2+bx+c=0 的求根公式。');
  addDoc(workspace, 'signal-kb', '傅里叶变换', '傅里叶变换把信号在时域与频域之间转换。');
  addDoc(workspace, 'signal-kb', '拉普拉斯变换', '拉普拉斯变换是傅里叶变换的推广。');
});

after(() => {
  try { rmSync(workspace, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

describe('topicroute: explicit mapping table', () => {
  test('setTopicMapping writes the map file and readTopicMapping reads it back', () => {
    setTopicMapping(workspace, { '勾股定理': 'math-kb', '傅里叶变换': 'signal-kb' });
    assert.ok(existsSync(join(workspace, '.study', 'kb', TOPIC_MAP_FILE)), 'map file at .study/kb/topic-map.json');
    assert.deepEqual(readTopicMapping(workspace), { '勾股定理': 'math-kb', '傅里叶变换': 'signal-kb' });
  });

  test('explicit map entry wins and target is validated against the registry', async () => {
    const r = await routeTopic(workspace, '勾股定理');
    assert.equal(r.kb, 'math-kb');
    assert.equal(r.routedBy, 'map');
    assert.equal(r.reason, '主题映射表指定');
  });

  test('map entry pointing at a nonexistent KB is ignored (falls through to rules)', async () => {
    setTopicMapping(workspace, { '勾股定理': 'no-such-kb' });
    const r = await routeTopic(workspace, '勾股定理');
    assert.notEqual(r.kb, 'no-such-kb', 'dead map entries never win');
    assert.equal(r.routedBy, 'keyword');
    setTopicMapping(workspace, {});
  });
});

describe('topicroute: keyword fallback', () => {
  test('topic word appears in KB name/description → routed there', async () => {
    const r = await routeTopic(workspace, '信号系统 傅里叶 级数展开');
    assert.equal(r.kb, 'signal-kb');
    assert.equal(r.routedBy, 'keyword');
    assert.ok(r.reason.includes('signal-kb'));
  });

  test('topic matching doc titles routes to the KB holding them', async () => {
    const r = await routeTopic(workspace, '一元二次方程 求根');
    assert.equal(r.kb, 'math-kb', 'doc-title hit routes to math-kb');
    assert.equal(r.routedBy, 'keyword');
  });

  test('no signal anywhere falls back to the default KB (never routes to nothing)', async () => {
    const r = await routeTopic(workspace, '完全无关的主题词表');
    assert.ok(r.kb, 'still names a KB');
    assert.equal(r.routedBy, 'fallback');
    await assert.rejects(
      () => routeTopic(mkdtempSync(join(tmpdir(), 'no-kb-')), '任意主题'),
      (err) => err.code === 'NO_KB',
      'workspaces without any KB are an explicit NO_KB error',
    );
  });

  test('routing result names match the registry exactly', async () => {
    const names = listRegistries(workspace).map((k) => k.name);
    for (const topic of ['勾股定理', '傅里叶变换', '一元二次方程']) {
      const r = await routeTopic(workspace, topic);
      assert.ok(names.includes(r.kb), `${topic} → registered KB ${r.kb}`);
    }
  });

  test('corrupted topic-map.json behaves as an empty map (defensive, like readJsonSafe elsewhere)', async () => {
    const mapPath = join(workspace, '.study', 'kb', TOPIC_MAP_FILE);
    const before = readFileSync(mapPath, 'utf8');
    writeFileSync(mapPath, '{broken', 'utf8');
    assert.deepEqual(readTopicMapping(workspace), {});
    const r = await routeTopic(workspace, '一元二次方程 求根');
    assert.equal(r.kb, 'math-kb'); // keyword route still works
    writeFileSync(mapPath, before, 'utf8');
  });
});
