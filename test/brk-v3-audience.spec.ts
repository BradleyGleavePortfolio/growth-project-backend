// @ts-nocheck
/**
 * SEVERAL-CLIENTS-BE, points 1 to 4 and 13: a message to clients picked by hand (the rule 'client' of a
 * broadcast) and its preview. The real segment, resolver and service over plain rows; made-up people: coach Kim
 * with Maya, Ben, Ana and Omar. The messages themselves, also repeating: test/rls/several-clients-rls.spec.ts.
 * ALREADY-UNTIL-BE 4: in the list of messages each one shows its own exclusions and its own picks.
 */
import { readFileSync } from 'fs';
import { z } from 'zod';
import type { AuditService } from '../src/audit/audit.service';
import type { BroadcastScopeService } from '../src/broadcasts/broadcast-scope.service';
import { BroadcastsService } from '../src/broadcasts/broadcasts.service.v3';
import type { CardsService } from '../src/broadcasts/cards.service';
import { parseSegment } from '../src/broadcasts/segment';
import { SegmentResolverService } from '../src/broadcasts/segment-resolver.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [KIM, MAYA, BEN, ANA, OMAR] = [1, 2, 3, 4, 5].map(uid);
/** Another coach's client, a client who left, and an id that is nobody. */
const OFF = [uid(91), uid(92), uid(93)];
const NOW = new Date('2027-02-01T15:00:00Z');
const picked = (...values: string[]) => ({ field: 'client', op: 'in', values });
const only = (...values: string[]) => ({ match: 'all', rules: [picked(...values)] });

function world() {
  const list = [MAYA, BEN, ANA, OMAR];
  const blocks: Array<{ blocker_id: string; blocked_id: string }> = [];
  const asked: object[] = [];
  const stored: Array<Record<string, unknown>> = [];
  const moved: string[] = []; // to another coach
  const rows = (answer: () => object[]) => ({
    findMany: async (a: object) => {
      asked.push(a);
      return answer();
    },
    groupBy: async () => [],
  });
  const prisma = stub<PrismaService>({
    user: rows(() => moved.map((id) => ({ id, coach_id: OFF[0] }))),
    userBlock: rows(() => blocks),
    subCoachAssignment: rows(() => []),
    coachClientTag: rows(() => [{ client_id: MAYA }, { client_id: BEN }]), // the group "morning"
    coachBroadcast: {
      ...rows(() => stored),
      count: async () => 0,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        stored.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null,
      create: async (a: { data: object }) => {
        stored.push({ id: uid(70 + stored.length), created_at: NOW, ...a.data });
        return stored[stored.length - 1];
      },
    },
    coachBroadcastDelivery: rows(() => []),
    coachBroadcastRun: rows(() => []),
  });
  const scope = async () => ({ actorId: KIM, tenantId: KIM, clientIds: [...list] });
  const service = new BroadcastsService(
    prisma,
    stub<BroadcastScopeService>({ resolve: scope }),
    new SegmentResolverService(prisma),
    stub<CardsService>({}),
    stub<AuditService>({ write: async () => undefined }),
  );
  const leave = (id: string) => list.splice(list.indexOf(id), 1);
  const send = (segment: object, key = 'key') =>
    service.create(KIM, { body: 'Hi', segment, timezone: 'UTC' }, key, NOW);
  /** Who a stored broadcast reaches now: the run works the audience out again (fanOutRun). */
  const reaches = async (segment: unknown) =>
    (await new SegmentResolverService(prisma).resolve(await scope(), parseSegment(segment), NOW))
      .recipientIds;
  return { service, list, moved, blocks, asked, leave, send, reaches, stored };
}

describe('SEVERAL-CLIENTS-BE: the clients picked by hand', () => {
  it('1: 1 to 200 ids of the right form, doubled ones once; any other rule is refused', () => {
    const many = Array.from({ length: 201 }, (_, i) => uid(1000 + i));
    const rule = (r: object) => () => parseSegment({ rules: [r] });
    expect(rule(picked(MAYA, BEN, MAYA))().rules).toEqual([picked(MAYA, BEN)]);
    expect(rule(picked(...many.slice(1)))().rules[0]).toMatchObject({ values: many.slice(1) });
    const bad: object[] = [picked(), picked(...many), picked("1' OR 1=1")];
    bad.push({ ...picked(MAYA), op: 'not_in' }, { ...picked(), values: [7] });
    bad.push({ field: 'client', op: 'in' });
    bad.push({ field: 'package', op: 'in', values: many.slice(0, 51) }); // the others keep their 50
    for (const r of bad) expect(rule(r)).toThrow('This audience filter is not valid.');
  });

  it('1: a client who left between the pick and the press never stops the message for the others', async () => {
    const w = world();
    w.leave(OMAR);
    await expect(w.send(only(MAYA, OMAR, ...OFF))).resolves.toMatchObject({ status: 'scheduled' });
    expect(await w.reaches(w.stored[0].segment)).toEqual([MAYA]);
    const none = { code: 'broadcast.no_recipients' };
    await expect(world().send(only(...OFF))).rejects.toMatchObject(none);
  });

  it("2: it stands beside other rules with 'all' and 'any', and with exclude_client_ids", async () => {
    const w = world();
    const group = { field: 'tag', op: 'in', values: ['morning'] };
    const rules = [picked(BEN, ANA, ...OFF), group];
    expect(await w.reaches({ match: 'all', rules })).toEqual([BEN]);
    expect(await w.reaches({ match: 'any', rules })).toEqual([MAYA, BEN, ANA]);
    const but = { match: 'any', rules, exclude_client_ids: [BEN] };
    expect(await w.reaches(but)).toEqual([MAYA, ANA]);
  });

  it('3: the preview names who gets it, who is in a block and who is not on the list', async () => {
    const w = world();
    w.blocks.push({ blocker_id: BEN, blocked_id: KIM });
    const answer = await w.service.preview(KIM, only(MAYA, BEN, OFF[0], ANA, OFF[1], OFF[2]));
    expect(answer).toEqual({
      recipient_count: 2,
      excluded_blocked_count: 1,
      roster_size: 4,
      sample: [],
      client_ids: [MAYA, ANA],
      blocked_client_ids: [BEN],
      not_on_list_ids: OFF,
    });
    // Nobody can find out whether an id exists: the server never even looks one up.
    for (const id of OFF) expect(JSON.stringify(w.asked)).not.toContain(id);
    // Without a rule 'client' nobody is "not on the list"; a coach without clients is told the same as others.
    expect(await w.service.preview(KIM, {})).toMatchObject({ not_on_list_ids: [] });
    w.list.length = 0;
    expect(await w.service.preview(KIM, only(...OFF))).toMatchObject({ not_on_list_ids: OFF });
  });

  it('4: the phone of today reads a stored broadcast with the rule', async () => {
    // RuleSchema and SegmentSchema of growth-project-mobile src/api/broadcastsApi.ts.
    const values = z.array(z.union([z.string(), z.number()])).optional();
    const rule = { field: z.string(), op: z.string(), values, value: z.number().optional() };
    const phone = z.object({ match: z.enum(['all', 'any']), rules: z.array(z.object(rule)) });
    const w = world();
    await w.send(only(MAYA, BEN));
    const { segment } = await w.service.get(KIM, uid(70));
    expect(phone.parse(segment)).toEqual(only(MAYA, BEN));
  });

  it('a read names only the picked who are on the list now, and an emptied pick never turns into everybody', async () => {
    const w = world();
    const segment = { ...only(MAYA, OMAR, ...OFF), exclude_client_ids: [] };
    const answers = [await w.send(segment)];
    answers.push(await w.send(segment)); // the same key again
    for (const a of answers) expect(a.segment).toMatchObject({ rules: [picked(MAYA, OMAR)] });
    w.leave(OMAR);
    const list = await w.service.list(KIM, {});
    const reads = [...list.items, await w.service.get(KIM, uid(70)), await w.send(segment)];
    for (const a of reads) expect(a.segment).toMatchObject({ rules: [picked(MAYA)] });
    w.leave(MAYA);
    const { segment: emptied } = await w.service.get(KIM, uid(70));
    expect(emptied).toMatchObject({ rules: [picked()] });
    expect(() => parseSegment(emptied)).toThrow('This audience filter is not valid.');
  });

  it('ALREADY-UNTIL-BE 4: each message shows its own exclusions and its own picks, the same in the list and by its id', async () => {
    const w = world();
    const but = (...exclude_client_ids: string[]) => ({ ...only(MAYA), exclude_client_ids });
    const sent = [but(OMAR, ANA), only(MAYA, OMAR, ANA)];
    for (const [i, segment] of sent.entries()) await w.send(segment, `key ${i}`);
    const shown = async () => {
      const { items } = await w.service.list(KIM, {});
      const alone = await Promise.all(items.map((m) => w.service.get(KIM, m.id)));
      expect(alone.map((m) => m.segment)).toEqual(items.map((m) => m.segment));
      return items.map((m) => m.segment);
    };
    expect(await shown()).toEqual(sent);
    w.leave(OMAR); // archived: off the list, and still Kim's client, so the first message goes on naming who is left out
    expect(await shown()).toEqual([but(OMAR, ANA), only(MAYA, ANA)]);
    w.moved.push(ANA); // on the list, and another coach's: no longer named as left out, still picked
    expect(await shown()).toEqual([but(OMAR), only(MAYA, ANA)]);
    expect(w.stored.map((r) => r.segment)).toEqual(sent);
  });

  it("13: a client's own data export holds no group and no audience, only the copies the client got", () => {
    const source = readFileSync('src/data-export/data-export.service.ts', 'utf8');
    expect(source).not.toMatch(/coachClientTag|coach_client_tags/i);
    expect(source).not.toMatch(/'coachBroadcast'|'coachBroadcastRun'/);
    const copies = /BROADCAST_DELIVERY_EXPORT_SELECT[^{]*\{([^}]*)\}/.exec(source)?.[1] ?? '';
    const held = copies.match(/\w+(?=: true)/g)?.join();
    expect(held).toBe('id,broadcast_id,message_id,status,delivered_at,created_at');
  });
});
