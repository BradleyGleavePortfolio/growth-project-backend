import { spawnSync } from 'child_process';
import { readFileSync, rmSync, writeFileSync } from 'fs';

const MEALS = 'src/real-meal-plans/real-meal-plans.service.ts';
const BUILD = 'src/workout-builder/workout-builder.service.ts';
const LIB = 'src/workout-builder/program-library.service.ts';
const LIVE = ['--config', 'jest.rls.config.js', 'test/rls/archived-no-give-rls.spec.ts'];
const PLAIN = ['test/several-clients-give.spec.ts', 'test/mwb-program-library.service.spec.ts'];
const SHARE = 'await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${clientId} FOR SHARE`;';
const LOOK = 'await this.workoutBuilder.assertMayGiveTo(actorId, clientId, tx);';
const ALONE = 'an archived client is refused like the client of another coach';
const list: Array<[string, string, string, string, string[], string[]]> = [
  ['meal plan, several: archived is not looked at', MEALS, ' || client.archived_at)', ')', ['1 and 2: a meal plan', '1: a meal plan goes to exactly', '3: a meal plan: an archive', '5: a meal plan'], ['ARCHIVED-NO-GIVE-BE 1, 2 and 4']],
  ['meal plan, one: archived is not looked at', MEALS, '...coachStudent(coachId), archived_at: null }', '...coachStudent(coachId) }', [ALONE], ['ARCHIVED-NO-GIVE-BE 1, 2 and 4']],
  ['workout and program: archived is not looked at', BUILD, 'if (client.archived_at || client.role', 'if (client.role', ['1 and 2: a workout', '1 and 2: a program', '3: a workout: an archive', '3: a program: an archive', '5: a workout', '5: a program', ALONE], ['ARCHIVED-NO-GIVE-BE 1, 2 and 4']],
  ['workout and program: a teammate counts as a client', BUILD, "if (client.archived_at || client.role !== 'student')", 'if (client.archived_at)', ['1: a workout goes to exactly', '1: a program goes to exactly'], []],
  ['workout, several: the gate alone', BUILD, 'await this.assertMayGiveTo(coachId, client_id, tx);', 'await this.assertCanAccessClient(coachId, client_id, tx);', ['1 and 2: a workout'], ['ARCHIVED-NO-GIVE-BE 1, 2 and 4']],
  ['workout, one: the gate alone', BUILD, 'else await this.assertMayGiveTo(coachId, dto.client_id);', 'else await this.assertCanAccessClient(coachId, dto.client_id);', [ALONE], ['ARCHIVED-NO-GIVE-BE 1, 2 and 4']],
  ['workout, bought: refused too', BUILD, 'if (bought) await this.assertCanAccessClient(coachId, dto.client_id);\n    else await', 'await', ['what an archived client has bought is still delivered'], []],
  ['program for one, copy: the gate alone', BUILD, 'await this.assertMayGiveTo(coachId, clientId);', 'await this.assertCanAccessClient(coachId, clientId);', [ALONE], []],
  ['program for one, days: the gate alone', BUILD, "'Program not found');\n    await this.assertMayGiveTo(", "'Program not found');\n    await this.assertCanAccessClient(", [ALONE], []],
  ['program, several: nobody is looked at', LIB, 'if (out) return out;', '', ['1 and 2: a program', '1: a program goes to exactly', '3: a program: an archive', '3: a program: a move', '5: a program'], ['returns one result per client', 'B-640-3 bulkAssign', 'ARCHIVED-NO-GIVE-BE 3 and 5']],
  ["program, several: the client's row is not held", LIB, SHARE, '', ['3: a program: an archive', '3: a program: a move', '3: a program that is being given'], ['ARCHIVED-NO-GIVE-BE 3 and 5']],
  ['program, several: looked at before the row is held', LIB, `${SHARE}\n    try {\n      ${LOOK}`, `try {\n      ${LOOK}\n      ${SHARE}`, ['3: a program: an archive', '3: a program: a move'], ['ARCHIVED-NO-GIVE-BE 3 and 5']],
  ['program, several: looked at on another connection', LIB, LOOK, 'await this.workoutBuilder.assertMayGiveTo(actorId, clientId);', [], ['ARCHIVED-NO-GIVE-BE 3 and 5']],
  ['program, several: the reason for who is gone and who is not theirs are one', LIB, 'if (e instanceof NotFoundException) {\n        return {\n          client_id: clientId,\n          status: \'failed\',\n          code: \'client_not_found\'', 'if (e instanceof NotFoundException) {\n        return {\n          client_id: clientId,\n          status: \'failed\',\n          code: \'not_your_client\'', ['1: a program goes to exactly'], ['B-640-3 bulkAssign']],
];

const run = (args: string[]): string[] => {
  const out = '/tmp/archived-break.json';
  rmSync(out, { force: true });
  spawnSync('npx', ['jest', ...args, '--json', `--outputFile=${out}`], { env: process.env, stdio: 'ignore', timeout: 170_000 });
  const suites = JSON.parse(readFileSync(out, 'utf8')).testResults;
  const all = suites.flatMap((s: any) => s.assertionResults);
  if (!all.length) throw new Error(`nothing ran: ${suites.map((s: any) => s.message).join(' ')}`.slice(0, 600));
  return [`${all.length} run`, ...all.filter((t: any) => t.status === 'failed').map((t: any) => t.fullName)];
};

it.each(list)('%s', (name, file, from, to, live, plain) => {
  const src = readFileSync(file, 'utf8');
  expect(src.split(from)).toHaveLength(2);
  writeFileSync(file, src.replace(from, () => to));
  let reds: string[][] = [];
  try {
    reds = [run(LIVE), run(PLAIN)];
  } finally {
    writeFileSync(file, src);
  }
  process.stdout.write(`BREAK ${name}: LIVE ${reds[0].join(' | ')} || PLAIN ${reds[1].join(' | ')}\n`);
  [live, plain].forEach((want, i) => {
    for (const title of want) expect(reds[i].filter((t) => t.includes(title))).not.toHaveLength(0);
    if (!want.length) expect(reds[i]).toHaveLength(1);
  });
}, 360_000);
