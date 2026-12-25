// @ts-nocheck
/** LS lens round 1 of #1419: the smallest fixes I name, tried with the suites of the change. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'fs';

const P = 'src/messaging/chat-photos.ts';
const M = 'src/messaging/messaging.service.ts';
const FIX = [
  [P, 'data: copies.map((target)', 'data: [...copies].sort().map((target)'],
  [P, "    ) => Promise<CoachMessage>,\n  ): Promise<CoachMessage> {", "    ) => Promise<CoachMessage>,\n    still: (db: Prisma.TransactionClient) => Promise<void> = async () => undefined,\n  ): Promise<CoachMessage> {"],
  [P, '          await tx.communityVoiceErasure.updateMany({', '          await still(tx);\n          await tx.communityVoiceErasure.updateMany({'],
  [M, 'this.photos.save(senderId, payload.photos, data.body ?? null, create)', `this.photos.save(senderId, payload.photos, data.body ?? null, create, async (db) => {
            const other = senderId === thread.clientId ? thread.coachId : thread.clientId;
            await assertPairOpen(db, senderId, other);
            const where = { id: thread.clientId, coach_id: thread.coachId };
            if (!(await db.user.count({ where }))) throw new NotFoundException();
          })`],
];
const run = (specs, stdio) => {
  const out = `/tmp/ls-${Date.now()}.json`;
  spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', ...specs, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { env: process.env, stdio });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  unlinkSync(out);
  return { total: r.numTotalTests, red: r.testResults.flatMap((t) => t.assertionResults.filter((x) => x.status === 'failed').map((x) => x.title)), broken: r.numRuntimeErrorTestSuites };
};
it('as it is, then with the fixes', () => {
  process.stdout.write('LSFIX as it is\n');
  run(['test/rls/ls-fixed-rls.spec.ts'], 'inherit');
  const was = [P, M].map((f) => [f, readFileSync(f, 'utf8')]);
  for (const [f, from, to] of FIX) {
    const text = readFileSync(f, 'utf8');
    if (text.split(from).length !== 2) throw new Error(`not applied: ${from}`);
    writeFileSync(f, text.replace(from, () => to));
  }
  process.stdout.write('LSFIX with the fixes\n');
  run(['test/rls/ls-fixed-rls.spec.ts'], 'inherit');
  const suites = run(['chat-photo-messages', 'chat-photos-race', 'chat-photos'].map((n) => `test/rls/${n}-rls.spec.ts`), 'ignore');
  process.stdout.write(`LSFIX the suites of the change with the fixes ${JSON.stringify(suites)}\n`);
  was.forEach(([f, text]) => writeFileSync(f, text));
}, 900_000);
