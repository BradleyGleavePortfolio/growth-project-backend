// Throwaway: each line is undone once, and the named suite must turn red. Never merged.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(600_000);
const AUTH = 'src/auth/auth.service.ts';
const CODES = 'src/invite-codes/invite-codes.service.ts';
const FILTER = 'src/filters/error-details.ts';
const B = 'test/already-in-sign-in-be.spec.ts';
const nth = (s: string, find: string, put: string, n: number) => {
  const parts = s.split(find);
  if (parts.length < n + 2) throw new Error(`not found (${n}): ${find}`);
  return parts.slice(0, n + 1).join(find) + put + parts.slice(n + 1).join(find);
};
const take = 'already_attached = attach.already_attached;';
const byAttached = 'already_attached = attach.invite_attached || undefined;';
const give = '...(already_attached ? { already_attached } : {}),';
const live = 'rows.find((r) => isLiveAccess(r) || waits(r));';
const detail = 'PLAN_PAYMENT_OPEN: { purchase_id: uuid },';
it.each<[string, string, string, string, number, string]>([
  ['helper by the join', AUTH, '...(res.already_attached ? {', '...(res.join ? {', 0, B],
  ['google by invite_attached', AUTH, take, byAttached, 0, B],
  ['apple by invite_attached', AUTH, take, byAttached, 1, B],
  ['google always sends the field', AUTH, give, 'already_attached,', 0, B],
  ['apple leaves the field out', AUTH, give, '', 1, B],
  [
    'role step by the coach',
    AUTH,
    '...(attached.already_attached ? {',
    '...(attached.coach_id ? {',
    0,
    B,
  ],
  ['any plan counts as held', CODES, live, 'rows[0];', 0, 'test/code-packages-pick-be.spec.ts'],
  [
    'the id is dropped on the way out',
    FILTER,
    detail,
    'PLAN_PAYMENT_OPEN: {},',
    0,
    'test/lock-holds-be.spec.ts',
  ],
])('%s', (name, file, find, put, n, spec) => {
  const was = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, nth(was, find, put, n));
    const r = spawnSync('npx', ['jest', '--runInBand', '--silent', spec], { encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    const red = /Tests:\s+(\d+) failed/.exec(out)?.[1] ?? '0';
    if (r.status === 0 || red === '0') throw new Error(`NOT CAUGHT ${name}: ${out.slice(-1500)}`);
  } finally {
    writeFileSync(file, was);
  }
});
