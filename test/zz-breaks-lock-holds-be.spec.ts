// Throwaway: each changed line is undone once, and the named suites must turn red. Never merged.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(600_000);
const AUTH = 'src/auth/auth.service.ts';
const CODES = 'src/invite-codes/invite-codes.service.ts';
const B = ['test/already-in-sign-in-be.spec.ts'];
const run = (specs: string[]) => {
  const r = spawnSync('npx', ['jest', '--runInBand', '--silent', ...specs], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  return { status: r.status, red: /Tests:\s+(\d+) failed/.exec(out)?.[1] ?? '0', out };
};
const nth = (s: string, find: string, put: string, n: number) => {
  const parts = s.split(find);
  if (parts.length < n + 2) throw new Error(`not found (${n}): ${find}`);
  return parts.slice(0, n + 1).join(find) + put + parts.slice(n + 1).join(find);
};
const take = '      already_attached = attach.already_attached;\n';
const give = '      ...(already_attached ? { already_attached } : {}),\n';
const helper = '...(res.already_attached ? { already_attached: true as const } : {}),';
const role = '...(attached.already_attached ? { already_attached: true } : {}),';

it('the suites are green before any break', () => {
  const r = run([...B, 'test/code-packages-pick-be.spec.ts']);
  if (r.status !== 0) throw new Error(r.out.slice(-3000));
});
it.each<[string, string, string, string, number, string[]]>([
  ['k1 helper drops the field', AUTH, helper, '', 0, B],
  ['k2 helper always says true', AUTH, helper, 'already_attached: true as const,', 0, B],
  ['k3 google does not take it', AUTH, take, '', 0, B],
  ['k4 apple does not take it', AUTH, take, '', 1, B],
  ['k5 google does not answer it', AUTH, give, '', 0, B],
  ['k6 apple does not answer it', AUTH, give, '', 1, B],
  ['k7 role step does not answer it', AUTH, role, '', 0, B],
  ['k8 role step always says true', AUTH, role, 'already_attached: true,', 0, B],
  [
    'k9 the open payment of a held plan is not looked at',
    CODES,
    'rows.find((r) => isLiveAccess(r) || waits(r));',
    'rows.find((r) => isLiveAccess({ ...r, dunning: null }) || waits(r));',
    0,
    ['test/code-packages-pick-be.spec.ts'],
  ],
])('%s', (name, file, find, put, n, specs) => {
  const was = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, nth(was, find, put, n));
    const r = run(specs);
    if (r.status === 0 || r.red === '0') throw new Error(`NOT CAUGHT ${name}: ${r.out.slice(-1500)}`);
  } finally {
    writeFileSync(file, was);
  }
});
