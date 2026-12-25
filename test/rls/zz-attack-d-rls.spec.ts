// @ts-nocheck
import { randomUUID } from 'crypto';
import { gzipSync } from 'zlib';
import { MessagingService } from '../../src/messaging/messaging.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

it('attack d: a page of 50 check-ins with ten questions of 200 letters each', async () => {
  process.env.FEATURE_COACH_BROADCASTS = 'true';
  const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } } });
  const quiet: any = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const safety: any = { blockedUserIds: async () => new Set(), hiddenFrom: async () => new Set() };
  const messaging: any = new (MessagingService as any)(prisma, quiet, quiet, quiet, quiet, quiet, quiet, safety, new SubCoachScopeService(prisma));
  const person = async (role: string, coach_id: string | null) => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.com`, name: 'Maya', role: role as any, coach_id } });
    return id;
  };
  const kim = await person('coach', null);
  const page = async (what: string, more: object) => {
    const maya = await person('student', kim);
    for (let i = 0; i < 50; i++)
      await prisma.coachMessage.create({
        data: { coach_id: kim, client_id: maya, sender_id: kim, body: 'How was the week?', automated_by: 'package_message',
          card: { create: { card_type: 'check_in', ref_id: randomUUID(), snapshot: { title: 'Check-in', note: null, ...more } } } } as any,
      });
    const t = process.hrtime.bigint();
    const rows = await messaging.listThread(kim, maya, { limit: 50 }, new Set());
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    const json = JSON.stringify(rows);
    process.stdout.write(`ATTACK-D ${what}: ${rows.length} rows, cards ${rows.filter((r: any) => r.card?.snapshot?.title).length}, ${Buffer.byteLength(json)} bytes, gzip ${gzipSync(json).length}, ${ms.toFixed(1)} ms\n`);
    return rows.length;
  };
  const own = (text: string) => Array.from({ length: 10 }, (_, i) => ({ id: `aaaa000${i}`, kind: 'words', text }));
  const letters = Array.from({ length: 200 }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join('');
  const all = { ask: ['mood', 'energy', 'sleep', 'note'] };
  expect(await page('today', {})).toBe(50);
  expect(await page('ten of 200 letters', { ...all, own: own(letters) })).toBe(50);
  expect(await page('ten of 100 emoji', { ...all, own: own('\u{1f60a}'.repeat(100)) })).toBe(50);
  await prisma.$disconnect();
}, 120_000);
