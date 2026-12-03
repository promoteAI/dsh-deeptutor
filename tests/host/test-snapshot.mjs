/**
 * Host-side tests for the M4 snapshot export/restore tool (tools/snapshot.mjs).
 * Run: node --test tests/host/test-snapshot.mjs
 *
 * Covers the deployment-manual restore drill programmatically: export a
 * two-session tree, mutate the live tree (simulating data loss / corruption),
 * restore, and byte-compare the key files.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { exportSnapshot, restoreSnapshot, listSnapshots } from '../../tools/snapshot.mjs';

const TOOL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools');
let root;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'snap-test-'));
});

after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function seedSession(sid, waTopic, kbName) {
  const study = join(root, 'sessions', sid, '.study');
  mkdirSync(join(study, 'kb', kbName, 'raw'), { recursive: true });
  writeFileSync(join(study, 'wrong-answers.json'), JSON.stringify({ version: 2, items: [{ id: 'w1', topic: waTopic }] }));
  writeFileSync(join(study, 'mastery.json'), JSON.stringify({ version: 1, topics: { [waTopic]: { mastery: 71 } }, history: [] }));
  writeFileSync(join(study, 'kb', 'kb_registry.json'), JSON.stringify({ knowledgeBases: [{ name: kbName }], defaultKb: kbName }));
  writeFileSync(join(study, 'kb', kbName, 'raw', 'doc.md'), `# ${kbName} doc`);
  return study;
}

describe('snapshot tool', () => {
  test('export copies both sessions and writes a manifest', () => {
    seedSession('alpha', '勾股定理', 'kb-a');
    seedSession('beta', '傅里叶', 'kb-b');

    const r = exportSnapshot(root);
    assert.equal(r.sessions.length, 2, 'both sessions exported');
    assert.ok(r.files > 4, 'kb trees included');
    const m = JSON.parse(readFileSync(join(r.snapshotDir, 'manifest.json'), 'utf8'));
    assert.equal(m.kind, 'dsh-deeptutor-snapshot');
    assert.equal(m.sessionLayout, 'v1 (<root>/sessions/<sessionId>/.study/*)');
  });

  test('restore round-trip recovers from live-tree corruption', () => {
    const r = exportSnapshot(root);
    const alphaWa = join(root, 'sessions', 'alpha', '.study', 'wrong-answers.json');
    const original = readFileSync(alphaWa, 'utf8');

    // Simulate loss: corrupt alpha, delete beta wholesale.
    writeFileSync(alphaWa, '{"version":2,"items":[{"id":"GARBAGE"', 'utf8');
    rmSync(join(root, 'sessions', 'beta'), { recursive: true, force: true });

    const back = restoreSnapshot(r.snapshotDir, root);
    assert.deepEqual(back.restored.sort(), ['alpha', 'beta']);
    assert.equal(readFileSync(alphaWa, 'utf8'), original, 'alpha restored byte-identical');
    assert.ok(existsSync(join(root, 'sessions', 'beta', '.study', 'mastery.json')), 'beta tree back');
    assert.ok(existsSync(back.keptBackup), 'pre-restore backup kept');
    // The corrupted alpha is preserved in the backup, not silently discarded.
    const backupAlpha = join(back.keptBackup, 'sessions', 'alpha', '.study', 'wrong-answers.json');
    assert.ok(readFileSync(backupAlpha, 'utf8').includes('GARBAGE'), 'corrupted live copy kept in backup');
  });

  test('list enumerates snapshots under <root>/backups with manifest data', () => {
    const snaps = listSnapshots(root);
    assert.equal(snaps.length, 2, 'two snapshots from the previous tests');
    for (const s of snaps) {
      assert.ok(s.createdAt, 'manifest createdAt surfaced');
      assert.equal(s.sessions.length, 2);
    }
  });

  test('restore refuses a directory without a manifest', () => {
    const bogus = mkdtempSync(join(tmpdir(), 'snap-bogus-'));
    try {
      assert.throws(() => restoreSnapshot(bogus, root), /missing manifest.json/);
    } finally {
      try { rmSync(bogus, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('hostile directory names inside the snapshot are skipped on restore', () => {
    const r = exportSnapshot(root);
    mkdirSync(join(r.snapshotDir, 'sessions', '..evil'), { recursive: true });
    const back = restoreSnapshot(r.snapshotDir, root);
    assert.ok(!back.restored.includes('..evil'), 'hostile name never restored');
    assert.ok(!existsSync(join(root, 'evil')), 'nothing created outside the tree');
  });
});
