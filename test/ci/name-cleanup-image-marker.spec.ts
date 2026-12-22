// LO-1327 round 1, B1: `apply` must refuse an image without the readers of PR 1325.
//
// The workflow takes dist/common/person-name.js as the sign that PR 1325 is live. PR 1337 brings that same
// file to main, byte for byte, without PR 1325 and before it (DECISION 7939781431). So an image that has only
// PR 1337 passes the check, and `apply` empties names that no reader has words for yet.
//
// The step runs as it is in the workflow. The stand-in flyctl runs the step's own command on a small copy of
// the image's files, so any real check of the readers passes here: a hash, a grep or a test of a file.

import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const WORKFLOW = join(__dirname, '..', '..', '.github', 'workflows', 'name-cleanup.yml');
const STEP = 'Check the running image';

const USES_RULE =
  'const person_name_1 = require("../common/person-name");\nperson_name_1.personName(n, "Client");\n';
const PLAIN = 'exports.x = 1;\n';
/** Files PR 1325 changes and PR 1337 does not. */
const READERS = [
  'dist/coach/coach.service.js',
  'dist/messaging/messaging.service.js',
  'dist/community/member-display-name.js',
  'dist/packages/purchase-fanout.service.js',
  'dist/ptm/ptm-recompute.service.js',
  'dist/scheduling/scheduling-session.view.js',
];
const image = (readers: string): Record<string, string> => ({
  'dist/name-cleanup/scripts/clear-address-names.js': PLAIN,
  'dist/common/person-name.js': 'exports.personName = (n, none) => n || none;\n',
  'dist/users/users.service.js':
    'const person_name_1 = require("../common/person-name");\nperson_name_1.nameUpgrade();\n',
  ...Object.fromEntries(READERS.map((f) => [f, readers])),
});

function check(MODE: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'name-cleanup-image-'));
  try {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, 'app', f)), { recursive: true });
      writeFileSync(join(dir, 'app', f), text);
    }
    // The last argument is the command for the machine; /app/ is the small copy, in and out.
    writeFileSync(
      join(dir, 'flyctl'),
      [
        '#!/usr/bin/env bash',
        `root='${dir}'`,
        'cmd="${@: -1}"',
        'out=$(bash -c "${cmd//"/app/"/"$root/app/"}"); rc=$?',
        'printf "%s\\n" "${out//"$root"/}"',
        'exit $rc',
        '',
      ].join('\n'),
    );
    chmodSync(join(dir, 'flyctl'), 0o755);
    const wf = parseYaml(readFileSync(WORKFLOW, 'utf8')) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const run = wf.jobs['name-cleanup'].steps.find((s) => s.name === STEP)?.run ?? 'exit 99';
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

describe('name-cleanup.yml: apply needs the readers of PR 1325, not only the file it shares with PR 1337', () => {
  it('control: apply goes on in an image with the readers of PR 1325', () => {
    expect(check('apply', image(USES_RULE)).status).toBe(0);
  });

  it('control: a dry run goes on in an image with PR 1337 alone', () => {
    expect(check('dry-run', image(PLAIN)).status).toBe(0);
  });

  it('apply is refused in an image with PR 1337 alone', () => {
    const r = check('apply', image(PLAIN));
    expect(r.log).not.toContain('carries what this run needs');
    expect(r.status).toBe(1);
  });
});
