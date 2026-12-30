import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createProbeCopy } from './ls-1185-probe-copy';

/**
 * LS-1185, the bite controls: a copy of the repository gets an unregistered reader, or loses a guard, and the contract
 * (member-content-access.spec.ts) must turn red there. Each case starts a jest of its own for 30 to 40 seconds, and a
 * test part is given whole files, so the eleven cases stand in three spec files, ls-1185-bite-*.spec.ts, whose names
 * fall into three different parts of "All switches on" (MAIN-QUEUE-BE). The lists and the work of a case stand here.
 */
function runContract(root: string) {
  const scratch = mkdtempSync(join(tmpdir(), 'ls1185-control-'));
  const report = join(scratch, 'result.json');
  try {
    const run = spawnSync(
      process.execPath,
      [
        require.resolve('jest/bin/jest'),
        '--runInBand',
        '--no-cache',
        '--json',
        `--outputFile=${report}`,
        'test/community/access/member-content-access.spec.ts',
      ],
      { cwd: root, encoding: 'utf8', timeout: 110000, maxBuffer: 1024 * 1024 },
    );
    if (run.error) throw run.error;
    const result = JSON.parse(readFileSync(report, 'utf8')) as {
      numFailedTests: number;
      numPassedTests: number;
    };
    return { ...result, diagnostic: `${run.stdout}\n${run.stderr}` };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** An unregistered reader: its name in the test, and its source. */
export const SOURCE_FORMS: Array<[string, string]> = [
  ['direct', 'export const read = (prisma: any) => prisma.communityMessage.findMany({});'],
  [
    'delegate alias',
    'export const read = (prisma: any) => { const rows = prisma.communityMessage; return rows.findMany({}); };',
  ],
  [
    'bound method',
    'export const read = (prisma: any) => { const list = prisma.communityMessage.findMany.bind(prisma.communityMessage); return list({}); };',
  ],
  [
    'helper one level down',
    'function helper(prisma: any) { return prisma.communityMessage.findMany({}); } export const read = helper;',
  ],
  [
    'raw query',
    'export const read = (prisma: any) => prisma.$queryRaw`SELECT * FROM "community_messages"`;',
  ],
  [
    're-exported helper',
    'export const read = (prisma: any) => prisma.communityMessage.findMany({});',
  ],
];

/** A guard taken away: its name in the test, the file, the line as it is, and what stands there instead. */
export const MUTATIONS: Array<[string, string, string, string]> = [
  [
    'outgoing block removed',
    'src/community/safety/community-safety.service.ts',
    'where: { OR: [{ blocker_id: viewerId }, { blocked_id: viewerId }] },',
    'where: { blocked_id: viewerId },',
  ],
  [
    'incoming block removed',
    'src/community/safety/community-safety.service.ts',
    'where: { OR: [{ blocker_id: viewerId }, { blocked_id: viewerId }] },',
    'where: { blocker_id: viewerId },',
  ],
  [
    'registered message ban/departure guard removed',
    'src/community/messages/community-messages.service.ts',
    'this.safety.filterBlocked(user.id, rows, (m) => m.sender_id, placeOf)',
    'this.safety.filterBlocked(user.id, rows, (m) => m.sender_id)',
  ],
  [
    'registered removed-message words exposed',
    'src/community/messages/community-messages.service.ts',
    'if (coachRemoved(m) && chat) return this.placeholder(m, chat, true);',
    '',
  ],
  [
    // MAIN-1185: main's count rule (COUNT-DELETED-BE) fixed this gap, so its row is a proof row now and the old
    // control ("covered reaction gap genuinely fixed": add the place, expect "KNOWN GAP fixed") has nothing left to
    // fix. Its successor takes the place away again (main's line back to the block-only filter of before) and the
    // proof row must turn red, naming the reader.
    'covered reaction rule (now a proof row) taken away again',
    'src/community/posts/community-posts.service.ts',
    `const visible = await countedReactions(this.safety, viewer.id, rows, (r) => [
      r.workspace_id,
      spaceOf.get(r.target_id) ?? null,
    ]);`,
    'const visible = await this.safety.filterBlocked(viewer.id, rows, (r) => r.user_id);',
  ],
];

/** The rows with these names. A name that is not in the list is refused. */
export function named<T extends [string, ...string[]]>(list: T[], ...names: string[]): T[] {
  return names.map((name) => {
    const row = list.find(([known]) => known === name);
    if (!row) throw new Error(`no bite control has the name "${name}"`);
    return row;
  });
}

/** 'new unregistered %s read turns red and names the file' */
export function formTurnsRed(name: string, source: string): void {
  const root = createProbeCopy();
  const file = join(root, 'src/ls-1185-probe-reader.ts');
  const barrel = join(root, 'src/ls-1185-probe-barrel.ts');
  try {
    writeFileSync(file, source);
    if (name === 're-exported helper')
      writeFileSync(barrel, 'export { read } from "./ls-1185-probe-reader";');
    const result = runContract(root);
    expect(result.numFailedTests).toBeGreaterThan(0);
    expect(result.diagnostic).toContain('src/ls-1185-probe-reader.ts');
    process.stdout.write(
      `LS-1185 bite ${name}: ${result.numFailedTests} red tests, reader filename present\n`,
    );
  } finally {
    rmSync(file, { force: true });
    rmSync(barrel, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

/** '%s turns the contract red' */
export function mutationTurnsRed(name: string, file: string, before: string, after: string): void {
  const root = createProbeCopy();
  const runtime = join(root, file);
  const original = readFileSync(runtime, 'utf8');
  expect(original.includes(before)).toBe(true);
  try {
    let mutated = original.replace(before, after);
    if (name === 'registered removed-message words exposed') {
      const hidden = 'body: m.deleted_at || m.body === null ? null : named.body,';
      expect(mutated.includes(hidden)).toBe(true);
      mutated = mutated.replace(hidden, 'body: m.body,');
    }
    writeFileSync(runtime, mutated);
    const result = runContract(root);
    expect(result.numFailedTests).toBeGreaterThan(0);
    if (name === 'covered reaction rule (now a proof row) taken away again') {
      expect(result.diagnostic).toContain('CommunityReactionsRepository.listForTargets');
    }
    process.stdout.write(
      `LS-1185 bite ${name}: ${result.numFailedTests} red tests; reader filename present=${result.diagnostic.includes(file)}\n`,
    );
  } finally {
    writeFileSync(runtime, original);
    rmSync(root, { recursive: true, force: true });
  }
}
