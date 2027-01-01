#!/usr/bin/env node
// scripts/ci/collect-parts.mjs
//
// FAST-TESTS-BE: the proof of the collecting jobs in ci.yml (build-and-test and
// rls-live-tests) that their parts together ran every test file.
//
// Usage: node scripts/ci/collect-parts.mjs <folder>
// The folder holds test-files.txt (every file, one per line) and one
// tests-<part>.json of each part, in the shape of `jest --json`. Exits 1 unless
// every listed file ran in exactly one part, no other file ran, and every part
// was green.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const listed = readFileSync(join(dir, 'test-files.txt'), 'utf8').split('\n').filter(Boolean);
const files = readdirSync(dir)
  .filter((f) => /^tests-.*\.json$/.test(f))
  .sort();
const ran = new Map();
const total = { suites: 0, tests: 0, passed: 0, skipped: 0, failed: 0 };
const problems = [];

for (const f of files) {
  const r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  console.log(`${f}: ${r.numTotalTestSuites} suites, ${r.numTotalTests} tests`);
  total.suites += r.numTotalTestSuites;
  total.tests += r.numTotalTests;
  total.passed += r.numPassedTests;
  total.skipped += r.numPendingTests + r.numTodoTests;
  total.failed += r.numFailedTests;
  if (!r.success) problems.push(`${f} is not green`);
  for (const s of r.testResults) {
    ran.set(s.name, (ran.get(s.name) || 0) + 1);
    if (s.status === 'failed') problems.push(`failed: ${s.name}`);
  }
}

if (!listed.length) problems.push('the list names no test file');
for (const f of listed) if (!ran.has(f)) problems.push(`ran in no part: ${f}`);
for (const [f, n] of ran) {
  if (n > 1) problems.push(`ran ${n} times: ${f}`);
  if (!listed.includes(f)) problems.push(`not in the list: ${f}`);
}

console.log(
  `Together, ${files.length} parts: ${total.suites} suites, ${total.tests} tests (${total.passed} passed, ${total.skipped} skipped, ${total.failed} failed); the list has ${listed.length} files.`,
);
for (const p of problems) console.log(`::error::${p}`);
process.exit(problems.length ? 1 : 0);
