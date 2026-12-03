/**
 * Host-side tests for M4 session isolation (src/sessions.mjs).
 * Run: node --test tests/host/test-sessions.mjs
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  sanitizeSessionId,
  resolveWithin,
  SessionRegistry,
} from '../../deeptutor-plugin/src/sessions.mjs';

let root;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'sessions-test-'));
});

after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

describe('sanitizeSessionId', () => {
  test('accepts plain ids over the [A-Za-z0-9_-] alphabet', () => {
    assert.equal(sanitizeSessionId('user_1'), 'user_1');
    assert.equal(sanitizeSessionId('A-b_9'), 'A-b_9');
    assert.equal(sanitizeSessionId('default'), 'default');
  });

  test('rejects every traversal shape', () => {
    assert.equal(sanitizeSessionId('../other'), null, 'dot-dot slash');
    assert.equal(sanitizeSessionId('..\\windows'), null, 'dot-dot backslash');
    assert.equal(sanitizeSessionId('..'), null, 'bare dot-dot');
    assert.equal(sanitizeSessionId('a/b'), null, 'nested path');
    assert.equal(sanitizeSessionId('a\\b'), null, 'nested backslash path');
    assert.equal(sanitizeSessionId('C:evil'), null, 'drive-ish colon');
    assert.equal(sanitizeSessionId('.'), null, 'single dot');
    assert.equal(sanitizeSessionId('.hidden'), null, 'leading dot');
    assert.equal(sanitizeSessionId('trailing.'), null, 'trailing dot');
  });

  test('rejects non-strings, empties and oversized ids', () => {
    assert.equal(sanitizeSessionId(undefined), null);
    assert.equal(sanitizeSessionId(null), null);
    assert.equal(sanitizeSessionId(42), null);
    assert.equal(sanitizeSessionId(''), null);
    assert.equal(sanitizeSessionId('x'.repeat(129)), null);
    assert.equal(sanitizeSessionId('x'.repeat(128)), 'x'.repeat(128), 'exact limit ok');
  });
});

describe('resolveWithin', () => {
  test('resolves a direct child', () => {
    const abs = resolveWithin(root, join('sessions', 's1'));
    assert.equal(abs, resolve(root, 'sessions', 's1'));
  });

  test('rejects climbing out via traversal payload', () => {
    assert.equal(resolveWithin(root, join('sessions', '..', '..', 'etc')), null);
    assert.equal(resolveWithin(root, 'C:\\elsewhere'), null, 'absolute escape');
  });

  test('allows the root itself and rejects garbage', () => {
    assert.equal(resolveWithin(root, '.'), resolve(root));
    assert.equal(resolveWithin(root, ''), null);
  });
});

describe('SessionRegistry', () => {
  // This block creates sessions with shared names across tests — give it
  // its own root so tests stay independent of each other's registry state.
  let subRoot;
  before(() => { subRoot = mkdtempSync(join(tmpdir(), 'sessions-registry-')); });
  after(() => { try { rmSync(subRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ } });

  test('createSession makes the workspace dir once and is idempotent', () => {
    const reg = new SessionRegistry(subRoot);
    const first = reg.createSession('alice');
    assert.equal(first.created, true);
    assert.equal(first.path, resolve(subRoot, 'sessions', 'alice'));
    assert.ok(existsSync(first.path), 'workspace dir created');
    const again = reg.createSession('alice');
    assert.equal(again.created, false);
    assert.equal(again.path, first.path);
  });

  test('createSession refuses traversal ids by returning null', () => {
    const reg = new SessionRegistry(subRoot);
    assert.equal(reg.createSession('../evil'), null);
    assert.equal(reg.createSession('a/b'), null);
    assert.equal(existsSync(resolve(subRoot, 'evil')), false, 'nothing created outside');
    assert.equal(existsSync(resolve(subRoot, 'sessions', 'a')), false, 'no nested dir either');
  });

  test('list keeps creation order and the {id, path} plugin contract', () => {
    const regRoot = mkdtempSync(join(tmpdir(), 'sess-list-'));
    try {
      const reg = new SessionRegistry(regRoot);
      reg.createSession('alice');
      reg.createSession('bob');
      reg.createSession('carol');
      const list = reg.list();
      assert.deepEqual(list.map((s) => s.id), ['alice', 'bob', 'carol']);
      for (const s of list) {
        assert.equal(typeof s.id, 'string');
        assert.equal(typeof s.path, 'string');
        assert.ok(resolve(s.path).startsWith(resolve(regRoot)), 'each path stays inside root');
      }
    } finally {
      try { rmSync(regRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('resolve creates on first touch and resolves the same dir afterwards', () => {
    const reg = new SessionRegistry(subRoot);
    const p1 = reg.resolve('dave');
    assert.equal(p1, resolve(subRoot, 'sessions', 'dave'));
    assert.equal(reg.resolve('dave'), p1);
  });

  test('resolve with an unsafe id yields null (caller answers 4xx/5xx)', () => {
    const reg = new SessionRegistry(subRoot);
    assert.equal(reg.resolve('../../outside'), null);
  });

  test('resolve without id falls back to the first session, else "default"', () => {
    const regEmpty = new SessionRegistry(mkdtempSync(join(tmpdir(), 'sess-empty-')));
    const def = regEmpty.resolve();
    assert.equal(def, resolve(def));
    assert.ok(def.includes(join('sessions')), 'lands under the session tree');
    assert.equal(existsSync(def), true);
    try { rmSync(resolve(def, '..', '..'), { recursive: true, force: true }); } catch (_) { /* test temp */ }

    const regRoot = mkdtempSync(join(tmpdir(), 'sess-fallback-'));
    try {
      const reg = new SessionRegistry(regRoot);
      reg.resolve('alice');
      assert.equal(reg.resolve(), reg.resolve('alice'), 'first created session wins');
    } finally {
      try { rmSync(regRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('loadFromDisk adopts prior session dirs and ignores hostile names', () => {
    const otherRoot = mkdtempSync(join(tmpdir(), 'sess-adopt-'));
    try {
      mkdirSync(join(otherRoot, 'sessions', 'kept-1'), { recursive: true });
      mkdirSync(join(otherRoot, 'sessions', 'kept-2'), { recursive: true });
      mkdirSync(join(otherRoot, 'sessions', '..lead-dot'), { recursive: true });
      mkdirSync(join(otherRoot, 'sessions', 'we ird'), { recursive: true });
      writeFileSync(join(otherRoot, 'sessions', 'kept-1', '.keep'), '');

      const reg = new SessionRegistry(otherRoot);
      assert.equal(reg.loadFromDisk(), 2, 'only allowlisted names adopted');
      assert.deepEqual(reg.list().map((s) => s.id), ['kept-1', 'kept-2']);
      // Adoption is idempotent
      assert.equal(reg.loadFromDisk(), 0);
    } finally {
      try { rmSync(otherRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('two sessions map to two distinct directories (isolation)', () => {
    const reg = new SessionRegistry(subRoot);
    const a = reg.resolve('iso-a');
    const b = reg.resolve('iso-b');
    assert.notEqual(a, b);
    assert.ok(existsSync(join(a, 'sessions') === a ? a : a));
  });
});
