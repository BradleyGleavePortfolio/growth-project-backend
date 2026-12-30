// RECIPES-MORE-BE: the workflow the owner starts by hand to put the app's recipes into the live database, and the
// proof that nothing else runs the loader. No GitHub, Fly or database here: a stand-in answers for flyctl.

import type { PrismaClient } from '@prisma/client';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import * as ts from 'typescript';
import { readLibrary } from '../../scripts/recipes/file';
import { main, rowOf } from '../../scripts/recipes/load';
import { cast } from '../engagement/_fake-db';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const FILE = '.github/workflows/recipes-load.yml';
const COMPILED = 'dist/recipes-load/scripts/recipes/load.js';
const DATA = 'dist/recipes-load/prisma/data';
const CHECK = 'Check that the live server has these recipes';
const RUN = 'Run the loader inside the live server';
const LOOKED = '[recipes] look, nothing written: 193 recipes in the file, 193 new';
const LOADED = '[recipes] loaded: 193 recipes in the file, 193 new';
const SECRET = 'postgresql://app:hunter2@db.example.test/postgres';

type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = { if?: string; environment?: string; steps: Step[] };
type Workflow = {
  'run-name'?: string;
  on: { workflow_dispatch: { inputs: Record<string, Record<string, unknown>> } };
  jobs: Record<string, Job>;
};
const workflow = () => parseYaml(read(FILE)) as Workflow;
const job = () => workflow().jobs['recipes-load'];
const RECIPES = 'the recipes of main\n';
const sum = (text: string) => createHash('sha256').update(text).digest('hex');

/** Runs one step beside a checkout of main, with a stand-in flyctl that prints `out`, says `err`, keeps its command. */
function runStep(name: string, DO: string, out: string, code = 0, err = '') {
  const dir = mkdtempSync(join(tmpdir(), 'recipes-load-'));
  try {
    mkdirSync(join(dir, 'prisma/data'), { recursive: true });
    writeFileSync(join(dir, 'prisma/data/library-recipes.json'), RECIPES);
    writeFileSync(join(dir, 'out'), `${out}\n`);
    writeFileSync(join(dir, 'err'), `${SECRET}\n${err}\n`);
    for (const f of ['calls', 'summary']) writeFileSync(join(dir, f), '');
    writeFileSync(
      join(dir, 'flyctl'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\ncat "${dir}/out"\ncat "${dir}/err" >&2\nexit ${code}\n`,
    );
    chmodSync(join(dir, 'flyctl'), 0o755);
    const script = job().steps.find((s) => s.name === name)?.run ?? 'exit 99';
    const r = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        APP: 'app',
        DO,
      },
    });
    return {
      status: r.status,
      log: `${r.stdout}${r.stderr}`,
      calls: readFileSync(join(dir, 'calls'), 'utf8').trim(),
      summary: readFileSync(join(dir, 'summary'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('recipes-load.yml: the owner starts it by hand and approves it', () => {
  it('starts by hand only, and looks unless told otherwise', () => {
    const wf = workflow();
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect(wf.on.workflow_dispatch.inputs).toEqual({
      do: expect.objectContaining({ default: 'look', type: 'choice', options: ['look', 'load'] }),
    });
    // What the owner approves stands in the title of the run.
    expect(wf['run-name']).toBe('Recipes: ${{ inputs.do }}');
  });

  it('runs from main only, behind the guard, in production-secrets, with the Fly token alone', () => {
    expect(job().if).toBe(
      "github.ref == 'refs/heads/main' && needs.secrets-environment-guard.result == 'success'",
    );
    expect(job().environment).toBe('production-secrets');
    expect([...new Set(read(FILE).match(/secrets\.[A-Z_]+/g))]).toEqual(['secrets.FLY_API_TOKEN']);
    for (const s of job().steps) {
      expect(s.run ?? '').not.toMatch(/\$\{\{|DATABASE_URL|DIRECT_URL|printenv/);
      if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it.each([
    ['look', 0],
    ['load', 0],
    ['', 1],
    ['load; ls', 1],
    ['--confirm', 1],
  ])('checks its one input: "%s"', (DO, status) => {
    expect(runStep('Validate inputs', DO, '').status).toBe(status);
  });

  // What "actionlint" asks for. It is not a required check, so a red one is easy to miss.
  it('no single quotes hold what a shell would read as a command or a variable', () => {
    const quoted = job().steps.flatMap((s) => s.run?.match(/'[^']*'/g) ?? []);
    expect(quoted.length).toBeGreaterThan(5);
    expect(quoted.filter((text) => /`[^`]+`|\$[\w{(]/.test(text))).toEqual([]);
  });

  it('stops before the loader when the live server has another list of recipes, no loader, or no answer', () => {
    const at = (loader: string, recipes: string) =>
      `Connecting...\r\n${sum('js')}  /app/${loader}\r\n${sum(recipes)}  /app/${DATA}/library-recipes.json\r`;
    const right = runStep(CHECK, 'load', at(COMPILED, RECIPES));
    expect([right.status, right.summary]).toEqual([0, '']);
    expect(right.calls).toBe(
      `ssh console -a app -C sha256sum /app/${COMPILED} /app/${DATA}/library-recipes.json`,
    );
    const other =
      'The live server has another list of recipes than main: release the server from main first.';
    const older =
      'The live server did not answer or does not have the loader yet: release the server from main first.';
    const silent = 'The live server did not answer. Wait five minutes and start again.';
    const missing = [COMPILED, `${DATA}/library-recipes.json`]
      .map((f) => `sha256sum: /app/${f}: No such file or directory`)
      .join('\r\n');
    // What the server prints, what is said beside it, and how flyctl ends.
    const cases: [string, string, number, string][] = [
      [at(COMPILED, 'older'), '', 0, other],
      [at('dist/main.js', RECIPES), '', 1, older],
      ['', missing, 1, older],
      [missing, '', 1, older],
      ['', '', 0, silent],
      ['no machine is running', '', 1, silent],
      ['', 'Error: the connection was lost', 1, silent],
      ['', 'Error: dial unix /root/.fly/fly-agent.sock: no such file or directory', 1, silent],
    ];
    for (const [out, err, code, why] of cases) {
      const r = runStep(CHECK, 'look', out, code, err);
      expect([out, err, r.status, r.log, r.summary]).toEqual([
        out,
        err,
        1,
        `::error::${why} Nothing ran.\n`,
        `${why} Nothing ran.\n`,
      ]);
    }
  });

  it.each([
    ['look', '', LOOKED],
    ['load', ' --confirm', LOADED],
  ])('%s gives the loader exactly its own flags', (DO, flags, last) => {
    const r = runStep(RUN, DO, last);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(`ssh console -a app -C node /app/${COMPILED} --server-database${flags}`);
  });

  it('is red when the loader fails, breaks off, or did the other thing', () => {
    const red: [string, string, number][] = [
      ['load', LOADED, 1],
      ['load', '[recipes] new: tgp/a, A', 0],
      ['load', '', 0],
      ['load', LOOKED, 0],
      ['look', LOADED, 0],
      ['look', '[recipes] stopped, nothing written: the file x.json is missing', 1],
    ];
    for (const [DO, out, code] of red) {
      const r = runStep(RUN, DO, out, code);
      expect([out, r.status]).toEqual([out, 1]);
      expect(r.log).toContain('::error::The loader did not finish');
      expect(r.summary).toContain(out || 'The loader said nothing.');
    }
  });

  it('the public log and summary hold the lines of the loader and nothing else', () => {
    const noisy = `Connecting to fdaa::1\r\n${SECRET}\r\n[recipes] database "postgres", 0 recipes of the app in it\r\n${LOOKED}\r\n x ${LOOKED}`;
    const lines = `[recipes] database "postgres", 0 recipes of the app in it\n${LOOKED}\n`;
    const r = runStep(RUN, 'look', noisy);
    expect([r.status, r.log]).toEqual([0, lines]);
    expect(r.summary).toBe(`### Recipes (look)\n\n\`\`\`text\n${lines}\`\`\`\n`);
  });

  it('every line of a look, a load and a stop comes through, and the address in the server is in none', async () => {
    const rows = readLibrary().map(rowOf);
    const printed: string[] = [];
    const run = async (args: string[], stored: typeof rows, broken = false) => {
      const tables = [stored, rows];
      const db = {
        $executeRaw: async () => 1,
        $queryRaw: async () => {
          if (broken) throw Object.assign(new Error(SECRET), { code: 'P1001' });
          return [{ name: 'postgres', held: 2 }];
        },
        recipe: {
          findMany: async () => tables.shift(),
          createMany: async () => undefined,
          update: async () => undefined,
        },
        $disconnect: async () => undefined,
      };
      const client = { ...db, $transaction: (work: (tx: typeof db) => unknown) => work(db) };
      await main(['--server-database', ...args], {
        log: (line) => void printed.push(line),
        connect: () => cast<PrismaClient>(client),
        env: { DIRECT_URL: SECRET },
      });
    };
    await run([], []);
    await run(['--confirm'], [{ ...rows[0], calories: 1 }]);
    await run([], [], true);
    await run(['--else'], []);
    expect(printed.length).toBeGreaterThan(2 * 193);
    const r = runStep(RUN, 'look', printed.join('\n'));
    expect(r.log).toBe(`${printed.join('\n')}\n`);
    expect(r.log).not.toContain('hunter2');
  });
});

describe('the loader is in the image, and only the workflow runs it', () => {
  const walk = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
    );
  const [build, runtime] = [
    read('Dockerfile').split('AS runtime')[0],
    read('Dockerfile').split('AS runtime')[1],
  ];

  it('the workflow and the image name the file the compile makes', () => {
    const cfg = join(ROOT, 'tsconfig.recipes-load.json');
    const { config, error } = ts.readConfigFile(cfg, (p) => ts.sys.readFile(p));
    expect(error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, cfg);
    const js = ts
      .getOutputFileNames(parsed, join(ROOT, 'scripts/recipes/load.ts'), false)
      .find((f) => f.endsWith('.js'));
    expect(relative(ROOT, js ?? '')).toBe(COMPILED);
    expect(build.indexOf('npx tsc -p tsconfig.recipes-load.json')).toBeGreaterThan(
      build.indexOf('RUN npm run build'),
    );
    expect(runtime).toContain(`test -f ${COMPILED}`);
    expect(read(FILE)).toContain(
      '/app/dist/recipes-load/scripts/recipes/load.js --server-database',
    );
  });

  it('every data file the loader reads is copied beside it, and the image is refused without one', () => {
    const code = walk('scripts/recipes').map(read).join('\n');
    const names = [...code.matchAll(/read(?:Json|Data)(?:<[^(]*>)?\(\s*'([^']+)'/g)].map(
      (m) => m[1],
    );
    expect([...new Set(names)].sort()).toEqual([
      'library-recipes.foods.json',
      'library-recipes.json',
      'seed-foods.json',
      'usda-foods.jsonl.gz',
    ]);
    const copy = /&& cp ([^&]*?) dist\/recipes-load\/prisma\/data\//.exec(build)?.[1] ?? '';
    expect(copy.split(/[\s\\]+/).sort()).toEqual(
      [...new Set(names)].map((n) => `prisma/data/${n}`).sort(),
    );
    for (const name of names) expect(runtime).toContain(`test -f ${DATA}/${name}`);
  });

  it('a merge, Fly Deploy, a migration and the server never run it', () => {
    const files = ['.github/workflows', 'src', 'scripts', 'prisma/migrations'].flatMap(walk);
    const naming = [...files, 'package.json', 'fly.toml', 'lefthook.yml'].filter((f) =>
      /recipes-load(\.yml|\/scripts)|recipes\/load(\.js|\.ts|')/.test(read(f)),
    );
    // Beside the workflow and the loader itself, two comments that name it.
    expect(naming.sort()).toEqual([
      FILE,
      'scripts/README.md',
      'scripts/recipes/load.ts',
      'src/recipes/recipe-access.ts',
    ]);
    expect(read('src/recipes/recipe-access.ts')).not.toMatch(/import[^;]*scripts\/recipes/);
    expect(read('Dockerfile')).toMatch(/^CMD \["node", "dist\/main\.js"\]$/m);
    expect(read('Dockerfile')).not.toMatch(/node dist\/recipes-load/);
  });

  it('the pages name it: the guide with every step, and the list of what reaches production', () => {
    const guide = read('docs/library-recipes.md');
    for (const word of ['Recipes Load (operator)', 'Run workflow', 'Review deployments'])
      expect(guide).toContain(word);
    expect(guide).toContain('`FLY_API_TOKEN`');
    // No answer is no reason to release again, and a recipe that is unsafe is mended before it is taken out.
    expect(guide).toMatch(
      /\| the live server did not answer +\| wait five minutes and start again/,
    );
    expect(guide.replace(/\s+/g, ' ')).toContain(
      'Is something wrong with it? Correct it and load first, and take it out after that.',
    );
    expect(read(FILE)).toMatch(/^name: Recipes Load \(operator\)$/m);
    expect(read('docs/delivery-controls.md')).toMatch(
      /Recipes Load \(`recipes-load\.yml`\)[^#]*reads `FLY_API_TOKEN` alone/,
    );
  });
});
