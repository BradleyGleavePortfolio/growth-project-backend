// Throwaway, never merged: prints what the pinned block of the context is at this tree.
import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import { renderClientContext } from '../src/roman/context/roman-client-context.renderer';
import { makePersonaDb, FakeSafetyIntakeSource, NOW, P1 } from './roman/fixtures/roman-personas';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';
it('prints the pinned block', async () => {
  const svc = new RomanClientContextService(makePersonaDb().prisma, new FakeSafetyIntakeSource(), grantAllEgress());
  const { rendered, hash } = renderClientContext((await svc.build({ id: P1, role: 'student' }, NOW)).context);
  const less = createHash('sha256').update(rendered.replace('"exercise_count":3,', '')).digest('hex');
  process.stdout.write(`\n● PIN| whole ${hash}\n● PIN| without the count ${less}\n● PIN| held ${/"held":(\w+)/.exec(rendered)?.[1]}, count ${/"exercise_count":(\d+)/.exec(rendered)?.[1]}\n`);
});
