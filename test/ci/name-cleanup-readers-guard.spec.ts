// B-TEST (LS lens, round 1, NAME-CLEANUP-BE): `apply` must refuse an image without PR 1325's readers.
//
// The step "Check the running image" takes dist/common/person-name.js as the sign that PR 1325 is live. That
// file is not PR 1325's alone: PR 1337 (the "add your name once" route, DECISION 7939781431) brings the same
// blob to main before PR 1325 and changes no reader. After that deploy the step says "carries what this run
// needs" on an image whose readers still have no words for an empty name.
//
// The stand-in flyctl here really runs the command it is given, on a small copy of each image.

import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const FILE = join(__dirname, '..', '..', '.github', 'workflows', 'name-cleanup.yml');
const STEP = 'Check the running image';
const SCRIPT = 'dist/name-cleanup/scripts/clear-address-names.js';
const RULE = 'dist/common/person-name.js';

// Compiled files that import src/common/person-name.ts, read with git grep at each head.
const PR_1337 = ['dist/users/users.service.js']; // 0ab9e871
const PR_1325 = [
  'dist/auth/auth.service.js',
  'dist/checkout/dunning-v2/dunning-v2.service.js',
  'dist/coach/coach.service.js',
  'dist/coach/command-center/coach-home-day.js',
  'dist/coach/command-center/command-center.service.js',
  'dist/community/member-display-name.js',
  'dist/invite-landing/invite-landing.service.js',
  'dist/messaging/messaging.service.js',
  'dist/packages/purchase-fanout.service.js',
  'dist/ptm/ptm-recompute.service.js',
  'dist/scheduling/scheduling-session.view.js',
]; // 708829c7

/** Runs the workflow's own step for `apply` against an image where only `importers` use the name rule. */
function checkImage(importers: string[], rule = true) {
  const dir = mkdtempSync(join(tmpdir(), 'name-cleanup-image-'));
  try {
    const put = (file: string, text: string) => {
      const path = join(dir, 'app', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    put(SCRIPT, '"use strict";\n');
    if (rule)
      put(RULE, '"use strict";\nexports.personName = (name, none) => name?.trim() || none;\n');
    for (const file of [...PR_1337, ...PR_1325]) {
      const up = '../'.repeat(file.split('/').length - 2);
      const uses = importers.includes(file);
      put(
        file,
        `"use strict";\n${uses ? `const person_name_1 = require("${up}common/person-name");\n` : ''}`,
      );
    }
    writeFileSync(
      join(dir, 'flyctl'),
      `#!/usr/bin/env bash\ncmd="\${@: -1}"\nbash -c "\${cmd//\\/app\\//${dir}/app/}" | sed "s#${dir}/app/#/app/#g"\nexit "\${PIPESTATUS[0]}"\n`,
    );
    chmodSync(join(dir, 'flyctl'), 0o755);
    const workflow = parseYaml(readFileSync(FILE, 'utf8')) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const run = workflow.jobs['name-cleanup'].steps.find((s) => s.name === STEP)?.run ?? 'exit 99';
    const r = spawnSync('bash', ['-c', run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        APP: 'app',
        MODE: 'apply',
        MAX: '4',
        BEFORE: '',
      },
    });
    return { status: r.status, log: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('name-cleanup.yml: apply needs the readers of PR 1325, not only the file with the rule', () => {
  it('refuses the image of main with PR 1337 and without PR 1325', () => {
    const r = checkImage(PR_1337);
    expect(r.log).not.toContain('carries what this run needs');
    expect(r.status).toBe(1);
  });

  it('refuses the image of main today, which has neither', () => {
    expect(checkImage([], false).status).toBe(1);
  });

  it('lets the image with PR 1325 through', () => {
    expect(checkImage([...PR_1337, ...PR_1325])).toMatchObject({ status: 0 });
  });
});
