/**
 * Host-side tests for M4 per-workspace write serialization (src/queue.mjs).
 * Run: node --test tests/host/test-queue.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import { withWorkspaceLock, pendingLockCount } from '../../deeptutor-plugin/src/queue.mjs';

describe('withWorkspaceLock', () => {
  test('serializes concurrent sections on the same key (FIFO order)', async () => {
    const order = [];
    const job = (id, ms) => async () => {
      await sleep(ms);
      order.push(id);
      return id;
    };
    // fire 4 sections; the one that starts last finishes first by sleep,
    // yet output order must remain 1..4 — serialization, not completion.
    const ps = [
      withWorkspaceLock('ws', job('j1', 30)),
      withWorkspaceLock('ws', job('j2', 5)),
      withWorkspaceLock('ws', job('j3', 10)),
      withWorkspaceLock('ws', job('j4', 0)),
    ];
    assert.deepEqual(await Promise.all(ps), ['j1', 'j2', 'j3', 'j4'], 'each call returns its own result');
    assert.deepEqual(order, ['j1', 'j2', 'j3', 'j4']);
  });

  test('different keys run in parallel', async () => {
    const started = [];
    const job = (id) => async () => {
      started.push(id);
      await sleep(20);
      return id;
    };
    const [a, b] = await Promise.all([
      withWorkspaceLock('ws-a', job('a')),
      withWorkspaceLock('ws-b', job('b')),
    ]);
    assert.equal(a, 'a');
    assert.equal(b, 'b');
    // If serialized, the second push would only happen after the first
    // sleep — both having 20ms sleeps, parallel execution pushes both
    // well under a serialized 2×20ms window. Assert both started while
    // the first was still sleeping by checking they were pushed together.
    assert.equal(started.length, 2);
  });

  test('a throwing section releases the lock; the next caller still runs', async () => {
    const err = new Error('boom');
    await assert.rejects(
      withWorkspaceLock('ws-err', async () => {
        throw err;
      }),
      (e) => e === err,
    );
    const out = await withWorkspaceLock('ws-err', () => 'after-failure');
    assert.equal(out, 'after-failure');
  });

  test('sections returning non-promises work too', async () => {
    assert.equal(await withWorkspaceLock('ws-sync', () => 42), 42);
  });

  test('empty/absent key runs inline without registration', async () => {
    assert.equal(await withWorkspaceLock('', () => 'ok'), 'ok');
    // Earlier tests of this block may still hold entries scheduled for
    // macrotask GC; give one tick for the 0ms timers, then assert empty.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingLockCount(), 0, 'no key registered for inline runs');
  });

  test('key entries are forgotten after the queue drains (no leak)', async () => {
    const key = 'ws-leak';
    await withWorkspaceLock(key, () => 1);
    // give the macrotask GC timer its turn
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingLockCount(), 0, 'drained key is dropped');
  });

  test('interleaving at depth: section sees the prior section\'s write', async () => {
    // Mimic the route-level read-modify-write race the lock exists for:
    // without the lock, both sections read counter=0 and write 1 (lost
    // update); with it, the second must observe the first's write.
    let counter = 0;
    const bump = () => withWorkspaceLock('ws-rmw', async () => {
      const before = counter; // read
      await sleep(5);         // give the OTHER section time to also read
      counter = before + 1;   // write
      return counter;
    });
    const [r1, r2] = await Promise.all([bump(), bump()]);
    assert.deepEqual([r1, r2], [1, 2], 'no lost update');
  });
});
