#!/usr/bin/env node
/**
 * One-shot quality gate — freezes the round-6 acceptance baseline as a
 * long-term asset. Runs the three suites in order and exits non-zero on
 * the first failure:
 *
 *   1. node --test tests/host/*.mjs          (baseline: 89 pass)
 *   2. node --test tests/integration/smoke.mjs (baseline: 1 pass)
 *   3. node --test tests/integration/e2e-17.mjs (17-step audit e2e, all green)
 *
 * Usage:  npm run gate   (or:  node tools/gate.mjs)
 * Exit:   0 = all green, 1 = a suite failed or its count regressed.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Baseline counts each suite must report; a drop means a regression even if
// the suite itself is green (e.g. a silently skipped file).
const SUITES = [
  {
    name: 'tests/host',
    args: ['--test', 'tests/host/test-idx.mjs', 'tests/host/test-kb.mjs', 'tests/host/test-wa.mjs', 'tests/host/study-tools.test.mjs', 'tests/host/test-quiz-schema.mjs', 'tests/host/test-retriever.mjs', 'tests/host/test-store-migrate.mjs', 'tests/host/test-mastery.mjs', 'tests/host/test-planner.mjs', 'tests/host/test-topicroute.mjs', 'tests/host/test-sessions.mjs', 'tests/host/test-queue.mjs', 'tests/host/test-snapshot.mjs'],
    expectPass: 208,
  },
  {
    name: 'tests/integration/smoke',
    args: ['--test', 'tests/integration/smoke.mjs'],
    expectPass: 1,
  },
  {
    name: 'tests/integration/e2e-17 (audit 17-step)',
    args: ['--test', 'tests/integration/e2e-17.mjs'],
    expectPass: 17,
  },
  {
    name: 'tests/integration/e2e-m1 (M1 citation/quiz-schema/topic-filter)',
    args: ['--test', 'tests/integration/e2e-m1.mjs'],
    expectPass: 11,
  },
  {
    name: 'tests/integration/e2e-m2 (M2 retriever/dual-write/migration-rollback)',
    args: ['--test', 'tests/integration/e2e-m2.mjs'],
    expectPass: 10,
  },
  {
    name: 'tests/integration/e2e-m3 (M3 plan/mastery/topic-routing)',
    args: ['--test', 'tests/integration/e2e-m3.mjs'],
    expectPass: 13,
  },
  {
    name: 'tests/integration/e2e-m4 (M4 multi-session isolation/lock/readiness)',
    args: ['--test', 'tests/integration/e2e-m4.mjs'],
    expectPass: 10,
  },
];

let failed = false;

for (const suite of SUITES) {
  console.log(`\n=== [gate] ${suite.name} (expect ${suite.expectPass} pass) ===`);
  const res = spawnSync(process.execPath, suite.args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
  });
  // Print the tail of the output so failures stay visible in the gate log.
  const out = (res.stdout || '') + (res.stderr || '');
  const lines = out.trimEnd().split('\n');
  console.log(lines.slice(-12).join('\n'));

  const passMatch = out.match(/^ℹ pass (\d+)$/m) || out.match(/^# pass (\d+)$/m);
  const failMatch = out.match(/^ℹ fail (\d+)$/m) || out.match(/^# fail (\d+)$/m);
  const pass = passMatch ? Number(passMatch[1]) : -1;
  const fail = failMatch ? Number(failMatch[1]) : -1;

  if (res.status !== 0) {
    console.error(`[gate] FAIL ${suite.name}: exit code ${res.status}`);
    failed = true;
    break;
  }
  if (fail !== 0) {
    console.error(`[gate] FAIL ${suite.name}: ${fail} failing test(s)`);
    failed = true;
    break;
  }
  if (pass !== suite.expectPass) {
    console.error(`[gate] FAIL ${suite.name}: pass count ${pass} != baseline ${suite.expectPass}`);
    failed = true;
    break;
  }
  console.log(`[gate] ok ${suite.name}: ${pass} pass`);
}

if (failed) {
  console.error('\n[gate] ❌ gate FAILED — fix the failing suite before delivering.');
  process.exit(1);
}

console.log('\n[gate] ✅ all suites green: host 208 pass, smoke 1 pass, e2e-17 17 steps, e2e-m1 11 steps, e2e-m2 10 steps, e2e-m3 13 steps, e2e-m4 10 steps.');
