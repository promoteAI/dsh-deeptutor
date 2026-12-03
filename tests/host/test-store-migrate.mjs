/**
 * Unit tests for the SQLite store + JSON→SQLite migration (M2).
 * Run: node --test tests/host/test-store-migrate.mjs
 *
 * These tests are the "迁移/检索幂等测试" the exit criteria require:
 * migration runs twice converge; rollback restores the exact schema-v2
 * field set; re-migration after rollback works.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as store from '../../deeptutor-plugin/src/store.mjs';
import {
  migrateToSQLite,
  rollbackToJSON,
  migrationStatus,
} from '../../deeptutor-plugin/src/migrate.mjs';
import { tokenizeQuery } from '../../deeptutor-plugin/src/retriever.mjs';

let workspace;

const V2_ITEM = (id, topic = '勾股') => ({
  id,
  topic,
  question: `${topic}是一项定理吗？`,
  options: ['是', '否', '无法判断', '仅指等边'],
  correctIndex: 0,
  userAnswer: 1,
  correctAnswer: '是',
  explanation: '直角三角形均满足。',
  wrongAt: '2026-12-01T00:00:00.000Z',
  dueAt: '2026-12-02T00:00:00.000Z',
  mastered: false,
  masteredAt: null,
  intervalDays: 1,
});

function seedJSON() {
  const studyDir = join(workspace, '.study');
  const kbDir = join(studyDir, 'kb');
  mkdirSync(kbDir, { recursive: true });
  writeFileSync(
    join(studyDir, 'wrong-answers.json'),
    JSON.stringify({ version: 2, items: [V2_ITEM('wa-000001'), V2_ITEM('wa-000002', 'fourier')] }),
  );
  writeFileSync(
    join(studyDir, 'kb', 'kb_registry.json'),
    JSON.stringify({
      knowledgeBases: [
        { name: 'math', description: '数学', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', isDefault: true },
      ],
      defaultKb: 'math',
    }),
  );
}

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'test-store-'));
  mkdirSync(join(workspace, '.study', 'kb'), { recursive: true });
});

after(() => {
  try {
    store.closeStore(workspace);
    rmSync(workspace, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// store: wrong answers — schema v2 field-set parity
// ---------------------------------------------------------------------------

describe('store.upsertWrongAnswer / readWrongAnswers', () => {
  test('round-trips every schema-v2 field without loss', () => {
    seedJSON();
    const db = store.openStore(workspace);
    const item = V2_ITEM('wa-000001');
    store.upsertWrongAnswer(db, item);
    const items = store.readWrongAnswers(db);
    assert.equal(items.length, 1);
    const got = items[0];
    // exact v2 field set — 13 fields, none dropped
    assert.deepEqual(Object.keys(got).sort(), Object.keys(item).sort());
    assert.deepEqual(got.options, item.options);
    assert.equal(got.correctIndex, 0);
    assert.equal(got.userAnswer, 1);
    assert.equal(got.mastered, false);
    assert.equal(got.intervalDays, 1);
    store.closeStore(workspace);
  });

  test('upsert on the same id is idempotent (no duplicate rows)', () => {
    const db = store.openStore(workspace);
    store.upsertWrongAnswer(db, V2_ITEM('wa-000001'));
    store.upsertWrongAnswer(db, V2_ITEM('wa-000001'));
    assert.equal(store.readWrongAnswers(db).length, 1);
    store.closeStore(workspace);
  });

  test('syncWrongAnswers replaces the table in one transaction (re-sync converges)', () => {
    const db = store.openStore(workspace);
    store.syncWrongAnswers(db, [V2_ITEM('wa-000001'), V2_ITEM('wa-000002')]);
    store.syncWrongAnswers(db, [V2_ITEM('wa-000001'), V2_ITEM('wa-000002')]);
    const items = store.readWrongAnswers(db);
    assert.equal(items.length, 2);
    assert.deepEqual(items.map((i) => i.id).sort(), ['wa-000001', 'wa-000002']);
    store.closeStore(workspace);
  });
});

// ---------------------------------------------------------------------------
// store: grade history
// ---------------------------------------------------------------------------

describe('store grade history', () => {
  test('appendGrade + lastGrade round-trips the full payload', () => {
    const db = store.openStore(workspace);
    const grade = { score: 1, total: 2, wrongCount: 1, perQuestion: [{ id: 'q1', correct: false }], wrongItems: [] };
    store.appendGrade(db, grade, '2026-12-02T00:00:00.000Z');
    assert.deepEqual(store.lastGrade(db), grade);
  });

  test('lastGrade is null on an empty table', () => {
    const ws2 = mkdtempSync(join(tmpdir(), 'test-store-empty-'));
    try {
      const db = store.openStore(ws2);
      assert.equal(store.lastGrade(db), null);
      store.closeStore(ws2);
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// store: KB metadata
// ---------------------------------------------------------------------------

describe('store KB metadata', () => {
  test('syncKbRegistry + readKbRegistry round-trips registry entries', () => {
    const db = store.openStore(workspace);
    const kbs = [{ name: 'math', description: '数学', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', isDefault: true }];
    store.syncKbRegistry(db, kbs);
    const got = store.readKbRegistry(db);
    assert.deepEqual(got, kbs);
  });

  test('upsertKbDoc / deleteKbDoc / deleteKb manage the doc catalog', () => {
    const db = store.openStore(workspace);
    store.upsertKbDoc(db, 'math', 'gougu', '勾股定理', '2026-12-02T00:00:00Z');
    store.upsertKbDoc(db, 'math', 'gougu', '勾股定理', '2026-12-03T00:00:00Z'); // idempotent
    store.deleteKbDoc(db, 'math', 'gougu');
    store.deleteKb(db, 'math');
    assert.deepEqual(store.readKbRegistry(db), []);
    store.closeStore(workspace);
  });
});

// ---------------------------------------------------------------------------
// migration: forward, idempotence, rollback — the exit-criteria core
// ---------------------------------------------------------------------------

describe('migrateToSQLite', () => {
  test('migrates JSON v2 into SQLite and reports the counts', () => {
    const result = migrateToSQLite(workspace);
    assert.equal(result.migrated, true);
    assert.equal(result.items, 2);
    assert.equal(result.kbs, 1);
    assert.ok(result.backedUpTo, 'backup dir recorded');
    assert.ok(existsSync(result.backedUpTo), 'backup dir created');
    const status = migrationStatus(workspace);
    assert.equal(status.migrated, true);
    assert.equal(status.json_dual_write, true);
    assert.equal(status.schema_version, store.SCHEMA_VERSION);
    assert.equal(status.items, 2);
  });

  test('re-running migration converges (idempotent, migrated:false)', () => {
    const again = migrateToSQLite(workspace);
    assert.equal(again.migrated, false);
    assert.equal(again.items, 2);
    assert.equal(store.readWrongAnswers(store.openStore(workspace)).length, 2);
    store.closeStore(workspace);
  });
});

describe('rollbackToJSON', () => {
  test('restores the exact schema-v2 field set from SQLite and drops the db', () => {
    const result = rollbackToJSON(workspace);
    assert.equal(result.rolledBack, true);
    assert.equal(result.items, 2);
    assert.ok(!existsSync(store.dbPathFor(workspace)), 'study.db removed');

    const waPath = join(workspace, '.study', 'wrong-answers.json');
    const data = JSON.parse(readFileSync(waPath, 'utf8'));
    assert.equal(data.version, 2, 'JSON stays schema v2 compatible');
    assert.equal(data.items.length, 2);
    const expected = Object.keys(V2_ITEM('x')).sort();
    for (const item of data.items) {
      assert.deepEqual(Object.keys(item).sort(), expected, 'all 13 v2 fields present');
    }
    // registry round-trips too
    const reg = JSON.parse(readFileSync(join(workspace, '.study', 'kb', 'kb_registry.json'), 'utf8'));
    assert.equal(reg.knowledgeBases[0].name, 'math');
    assert.equal(reg.knowledgeBases[0].isDefault, true);
  });

  test('rollback is idempotent (no db → no-op with reason)', () => {
    const again = rollbackToJSON(workspace);
    assert.equal(again.rolledBack, false);
  });

  test('migration can run again after rollback (cycle: migrate → rollback → migrate)', () => {
    seedJSON();
    const r1 = migrateToSQLite(workspace);
    assert.equal(r1.migrated, true);
    const back = rollbackToJSON(workspace);
    assert.equal(back.rolledBack, true);
    seedJSON();
    const r2 = migrateToSQLite(workspace);
    assert.equal(r2.migrated, true);
    assert.equal(r2.items, 2);
    rollbackToJSON(workspace); // leave the temp workspace JSON-only
  });
});
