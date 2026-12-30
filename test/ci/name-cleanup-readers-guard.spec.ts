// NAME-CLEANUP-BE, fix round 1: `apply` must refuse an image without PR 1325's readers. PR 1337 put the
// same src/common/person-name.ts on main before PR 1325 (DECISION 7939781431), so that file alone proves
// nothing: two readers PR 1325 changes must use it. Joined from both seats' tests of round 1.
//
// The step runs as it is in the workflow. The stand-in flyctl runs the step's own command on a small copy
// of an image, without a shell in between, as `flyctl ssh console -C` does.

import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const FILE = join(__dirname, '..', '..', '.github', 'workflows', 'name-cleanup.yml');
const STEP = 'Check the running image';
const SCRIPT = 'dist/name-cleanup/scripts/clear-address-names.js';
const RULE = 'dist/common/person-name.js';
const COACH = 'dist/coach/coach.service.js';
const MEMBER = 'dist/community/member-display-name.js';

// Compiled files that import src/common/person-name.ts, read with git grep at each head.
const PR_1337 = ['dist/users/users.service.js'];
const PR_1325 = [
  'dist/auth/auth.service.js',
  COACH,
  MEMBER,
  'dist/messaging/messaging.service.js',
  'dist/packages/purchase-fanout.service.js',
  'dist/ptm/ptm-recompute.service.js',
  'dist/scheduling/scheduling-session.view.js',
];
/** Stand-ins for `grep` on the machine: none there, one that fails though it prints, one that says nothing. */
const BROKEN_GREP = {
  'is not there': 'echo "grep: not found"; exit 127',
  'prints both files but fails': `printf '%s\\n' /app/${COACH} /app/${MEMBER}; exit 2`,
  'says nothing': 'exit 0',
};

/** Runs the step against an image where only `importers` use the name rule. */
function check(MODE: string, importers: string[], { rule = true, grep = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'name-cleanup-image-'));
  try {
    const put = (file: string, text: string) => {
      const path = join(dir, 'app', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    put(SCRIPT, '"use strict";\n');
    if (rule) put(RULE, 'exports.personName = (name, none) => name?.trim() || none;\n');
    for (const file of [...PR_1337, ...PR_1325]) {
      const uses = 'const person_name_1 = require("../common/person-name");\n';
      put(file, `"use strict";\n${importers.includes(file) ? uses : ''}`);
    }
    writeFileSync(
      join(dir, 'flyctl'),
      [
        '#!/usr/bin/env bash',
        `root='${dir}'`,
        'read -ra cmd <<<"${@: -1}"',
        grep && `if [ "\${cmd[0]}" = grep ]; then ${grep}; fi`,
        'out=$("${cmd[@]/#"/app/"/"$root/app/"}"); rc=$?',
        'printf "%s\\n" "${out//"$root"/}"',
        'exit $rc',
        '',
      ].join('\n'),
    );
    chmodSync(join(dir, 'flyctl'), 0o755);
    const workflow = parseYaml(readFileSync(FILE, 'utf8')) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const run = workflow.jobs['name-cleanup'].steps.find((s) => s.name === STEP)?.run ?? 'exit 99';
    const r = spawnSync('bash', ['-c', run], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH ?? ''}`, APP: 'app', MODE },
    });
    return { status: r.status, log: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const GOES_ON = 'The running image carries what this run needs.';

describe('name-cleanup.yml: apply needs the readers of PR 1325, not only the file with the rule', () => {
  it('lets the image with PR 1325 through', () => {
    expect(check('apply', [...PR_1337, ...PR_1325])).toEqual({ status: 0, log: `${GOES_ON}\n` });
  });

  it.each([
    ['main with PR 1337 and without PR 1325', PR_1337, [COACH, MEMBER]],
    ['PR 1325 without its coach reader', PR_1325.filter((f) => f !== COACH), [COACH]],
    ['PR 1325 without its member name reader', PR_1325.filter((f) => f !== MEMBER), [MEMBER]],
  ])('refuses %s, and names what is missing', (_label, importers, missing) => {
    const r = check('apply', importers);
    expect(r.status).toBe(1);
    expect(r.log).not.toContain(GOES_ON);
    expect(r.log.trim().split('\n')).toHaveLength(1);
    for (const f of [COACH, MEMBER]) expect(r.log.includes(`/app/${f}`)).toBe(missing.includes(f));
  });

  it('refuses an image that has neither PR', () => {
    expect(check('apply', [], { rule: false }).status).toBe(1);
  });

  it.each(Object.entries(BROKEN_GREP))('refuses when grep on the machine %s', (_label, grep) => {
    const r = check('apply', [...PR_1337, ...PR_1325], { grep });
    expect(r.status).toBe(1);
    expect(r.log).not.toContain(GOES_ON);
  });

  it.each(['dry-run', 'undo-dry-run', 'undo'])('mode %s does not need PR 1325', (mode) => {
    expect(check(mode, PR_1337).status).toBe(0);
  });
});
