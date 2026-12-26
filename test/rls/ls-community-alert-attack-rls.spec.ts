// @ts-nocheck
/** LS review, round 1: the running app over the whole migration chain, with several connections. Samples are the
 *  repository's own encoded constants. Only the push provider and the realtime ping are doubles. */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { ORDINARY, REFUSED_MATCH, SELF_HARM } from '../community/safety/crisis-text-world';

const DB_URL = liveTestDatabaseUrl({ required: true }).replace('connection_limit=1', 'connection_limit=12');
const TEXT = 'community_text_safety';
const fact = (k: string, v: unknown) => process.stdout.write(`LSFACT ${k}: ${JSON.stringify(v)}\n`);

describe('LS attack on the community alert', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const id: Record<string, string> = {};
  const name = (u: string) => Object.keys(id).find((k) => id[k] === u) ?? 'nobody known';
  const hide = (s: string) => Object.entries(id).reduce((t, [k, v]) => t.split(v).join(`<${k}>`), s);
  const ws = randomUUID();
  const space = { members: randomUUID(), open: randomUUID() };
  const send = jest.fn(async (m: any[]) => m.map((_x, i) => ({ status: 'ok', id: `t-${i}` })));
  let app: any, writer: any, safety: any, posts: any, chat: any, center: any, notes: any, delivery: any, community: any, dms: any;
  const token = (k: string) => `ExponentPushToken[${id[k].replace(/-/g, '').slice(0, 22)}]`;

  const person = async (k: string, role: string, coach: string | null = null) => {
    id[k] = randomUUID();
    await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id", "expo_push_token")
      VALUES (${id[k]}, ${randomUUID()}, ${`ls-${id[k]}`}, ${`Person ${k}`}, ${role}::"Role", ${coach ? id[coach] : null}, ${token(k)})`;
  };
  const makeWs = (w: string, owner: string) => prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${w}::uuid, ${id[owner]}, 'LS workspace', ${`ls-${w}`}, now())`;
  const makeSpace = (s: string, w: string, vis: string, archived = false) => prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
      VALUES (${s}::uuid, ${w}::uuid, ${`LS ${s.slice(0, 8)}`}, 'chat', 'all', ${vis}::"CommunitySpaceVisibility", ${archived ? 'archived' : 'active'}::"CommunityCohortStatus", ${archived ? new Date() : null}, now())`;
  const seat = (k: string, s: string, role: string, status = 'active', w = ws) => prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
      VALUES (${randomUUID()}::uuid, ${w}::uuid, ${s}::uuid, ${id[k]}, ${role}::"CommunityMembershipRole", ${status}::"CommunityMembershipStatus", now())`;
  const me = async (k: string) => prisma.user.findUniqueOrThrow({ where: { id: id[k] } });
  const rows = (k: string) => prisma.coachAlert.findMany({ where: { client_id: id[k], alert_type: TEXT } });
  const settled = async (k: string, atLeast: number) => {
    for (let i = 0; i < 120 && (await rows(k)).length < atLeast; i += 1) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    return rows(k);
  };
  const told = async (k: string, n: number) => (await settled(k, n)).map((a) => name(a.coach_id)).sort();
  const ofAlerts = async (ids: string[]) => {
    const inbox = (await prisma.notification.findMany({ where: { kind: 'coach_alert' } })).filter((n: any) => ids.includes(n.payload?.alertId));
    const push = await prisma.pushOutbox.findMany({ where: { dedupe_key: { in: ids.map((x) => `coach_alert:${x}`) } } });
    return { inbox, push };
  };
  const older = (k: string, hours: number) => prisma.$executeRaw`UPDATE "CoachAlert" SET "created_at" = "created_at" - make_interval(hours => ${hours}::int) WHERE "client_id" = ${id[k]}`;
  const at = (k: string, place = [ws, null]) => safety.alertLeaders(TEXT, { posterId: id[k], place });
  /** Every way a coach reads: the ids of alerts each path gives this person. */
  const reads = async (k: string, ids: string[]) => {
    const got: Record<string, number> = {};
    got.list = (await writer.listForCoach({ coachId: id[k], limit: 200 })).filter((a: any) => ids.includes(a.id)).length;
    got.queue = (await center.getActionQueue(id[k], { limit: 100 })).items.filter((a: any) => ids.includes(a.alert_id)).length;
    got.inbox = (await notes.listNotifications(id[k], { limit: 100 })).items.filter((n: any) => ids.includes(n.payload?.alertId)).length;
    got.opened = 0;
    for (const x of ids) got.opened += await center.getSafetyAlert(x, id[k]).then(() => 1, (e: any) => { if (e?.status === 404) return 0; throw e; });
    return got;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.DIRECT_URL = DB_URL;
    process.env.FEATURE_COMMUNITY_API = 'true';
    const { AppModule } = require('../../src/app.module');
    app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const get = (file: string, cls: string) => app.get(require(`../../src/${file}`)[cls], { strict: false });
    writer = get('coach/coach-alerts.service', 'CoachAlertsService');
    posts = get('community/posts/community-posts.service', 'CommunityPostsService');
    chat = get('community/messages/community-messages.service', 'CommunityMessagesService');
    dms = get('community/dms/community-dms.service', 'CommunityDmsService');
    community = get('community/community.service', 'CommunityService');
    center = get('coach/command-center/command-center.service', 'CommandCenterService');
    notes = get('notifications/notifications.service', 'NotificationsService');
    delivery = get('notifications/push/push-delivery.service', 'PushDeliveryService');
    delivery.autoDrain = false;
    Reflect.set(delivery, 'client', { send, getReceipts: async () => ({}) });
    get('community/realtime/community-realtime.service', 'CommunityRealtimeService').broadcastCommunityEvent = async () => undefined;
    safety = posts.safety;
    for (const k of ['OWNER', 'TEAM', 'OPEN', 'OWN', 'STRANGER']) await person(k, 'coach');
    await person('SUB', 'coach', 'OWNER');
    await person('TGP', 'owner');
    await person('BOSS', 'owner');
    for (const k of ['K', 'L', 'M', 'M2', 'D', 'C', 'E', 'W', 'B', 'R', 'F', 'HELPER']) await person(k, 'student', 'OWNER');
    await person('N', 'student', 'OWN');
    await person('N2', 'student', 'OWN');
    await person('Q', 'student', 'BOSS');
    await makeWs(ws, 'OWNER');
    await makeSpace(space.members, ws, 'members');
    await makeSpace(space.open, ws, 'public');
    await seat('TEAM', space.members, 'assistant');
    await seat('TGP', space.members, 'assistant');
    await seat('HELPER', space.members, 'coach');
    await seat('OPEN', space.open, 'assistant');
    for (const k of ['K', 'L', 'M', 'M2', 'D', 'C', 'E', 'W', 'B', 'R', 'F']) await seat(k, space.members, 'student');
    for (const k of ['N', 'N2', 'Q']) await seat(k, space.open, 'student');
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: id.OWNER, sub_coach_id: id.SUB } });
    await prisma.subCoachAssignment.create({ data: { head_coach_id: id.OWNER, sub_coach_id: id.SUB, client_id: id.K } });
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
  });

  it('the running app: every copy of the check finds the one alert service, with its emitter and the push stack', () => {
    const { CommunitySafetyService } = require('../../src/community/safety/community-safety.service');
    const { COACH_ALERTS_SERVICE } = require('../../src/ptm/ptm-recompute.service');
    const all = [...app.get(ModulesContainer).values()].flatMap((m: any) => [...m.providers.values()].filter((p: any) => p.metatype === CommunitySafetyService).map((p: any) => p.instance));
    fact('copies of the check in the app', all.length);
    expect(all.length).toBeGreaterThan(5);
    for (const s of all) expect(s.moduleRef.get(COACH_ALERTS_SERVICE, { strict: false })).toBe(writer);
    expect(writer.alertEmitter?.notifications).toBe(notes);
    expect(notes.pushDelivery).toBe(delivery);
  });

  it('a Hall post in the running app: rows, inbox rows, pushes and what is sent', async () => {
    const got = await posts.create(await me('K'), ws, { title: ORDINARY, body: SELF_HARM });
    expect(got.crisis_flag).toBe(true);
    expect(await told('K', 2)).toEqual(['OWNER', 'TEAM']);
    const ids = (await rows('K')).map((a) => a.id);
    const o = await ofAlerts(ids);
    expect([o.inbox.length, o.push.length]).toEqual([2, 2]);
    expect(o.push.every((p) => p.urgent)).toBe(true);
    while ((await delivery.drain()) > 0);
    const to = send.mock.calls.flatMap(([m]) => m).map((m: any) => m.to);
    expect(to.sort()).toEqual([token('OWNER'), token('TEAM')].sort());
  });

  it('ids of others: no path gives a foreign reader an alert, and none is dismissed', async () => {
    await chat.send(await me('N'), space.open, SELF_HARM);
    expect(await told('N', 3)).toEqual(['OPEN', 'OWN', 'OWNER']);
    const n = (await rows('N')).map((a) => a.id);
    const k = (await rows('K')).map((a) => a.id);
    const none = { list: 0, queue: 0, inbox: 0, opened: 0 };
    for (const who of ['TEAM', 'TGP', 'BOSS', 'HELPER', 'STRANGER', 'SUB', 'K']) expect([who, await reads(who, n)]).toEqual([who, none]);
    for (const who of ['OPEN', 'TGP', 'BOSS', 'HELPER', 'STRANGER', 'SUB', 'OWN', 'N']) expect([who, await reads(who, k)]).toEqual([who, none]);
    const one = { list: 1, queue: 1, inbox: 1, opened: 1 };
    for (const who of ['OPEN', 'OWN', 'OWNER']) expect([who, await reads(who, n)]).toEqual([who, one]);
    expect((await center.getOverview(id.SUB)).open_alerts).toBe(0);
    for (const [who, ids] of [['SUB', k], ['TGP', k], ['OPEN', k], ['TEAM', n], ['STRANGER', n]] as const) {
      for (const x of ids) {
        await expect(center.dismissAlert(x, id[who])).rejects.toMatchObject({ status: 404 });
        await expect(writer.acknowledge(x, id[who])).rejects.toMatchObject({ status: 404 });
      }
    }
    expect([...(await rows('N')), ...(await rows('K'))].every((a) => a.acknowledged_at === null)).toBe(true);
    const mine = (await rows('N')).find((a) => a.coach_id === id.OPEN)!.id;
    await center.dismissAlert(mine, id.OPEN);
    expect((await rows('N')).filter((a) => a.acknowledged_at).map((a) => name(a.coach_id))).toEqual(['OPEN']);
  });

  it('the same rule from both sides, for every mix of account, seat, status and space', async () => {
    const { leadersOf, placesLedBy } = require('../../src/community/space-safety-alerts');
    const { CommunityAccessService } = require('../../src/community/community-access.service');
    const access = app.get(CommunityAccessService, { strict: false });
    const w = randomUUID();
    await person('RULE', 'coach');
    await makeWs(w, 'RULE');
    const kinds = ['public', 'clients', 'package', 'members', 'archived'];
    const at2: Record<string, string> = {};
    for (const v of kinds) { at2[v] = randomUUID(); await makeSpace(at2[v], w, v === 'archived' ? 'members' : v, v === 'archived'); }
    const users: any[] = [], seats: any[] = [];
    for (const v of kinds) for (const role of ['coach', 'student', 'owner', 'sub_coach']) for (const r of ['coach', 'assistant', 'student']) for (const st of ['active', 'invited', 'muted', 'removed']) {
      const k = `${v}/${role}/${r}/${st}`; id[k] = randomUUID();
      users.push({ id: id[k], supabase_id: id[k], email: `ls-${id[k]}`, name: 'Rule person', role });
      seats.push({ workspace_id: w, cohort_id: at2[v], user_id: id[k], role: r, status: st });
    }
    await prisma.user.createMany({ data: users });
    await prisma.communityMembership.createMany({ data: seats });
    const people = ['RULE', ...Object.keys(id).filter((k) => k.includes('/'))];
    const led: Record<string, string[]> = {};
    for (const p of people) led[p] = await placesLedBy(prisma, id[p]);
    for (const [label, place, key] of [...kinds.map((v) => [v, [w, at2[v]], at2[v]]), ['Hall', [w, null], `community/${w}`]] as any[]) {
      const lead = (await leadersOf(prisma, place)).map(name).sort();
      expect([label, lead]).toEqual([label, people.filter((p) => led[p].includes(key)).sort()]);
      const shut: string[] = [];
      for (const l of lead) {
        const u = { id: id[l], role: l === 'RULE' ? 'coach' : l.split('/')[1] };
        const ok = place[1] ? await access.canAccessCohort(await access.findCohort(place[1]), u) : await access.canAccessWorkspace(w, u);
        if (!ok) shut.push(l);
      }
      fact(`leads ${label}`, lead); fact(`leads ${label} but may not enter`, shut);
    }
    const bare = randomUUID();
    await person('BARE', 'coach');
    await makeWs(bare, 'BARE');
    fact('a community without any space: told / may read', [(await leadersOf(prisma, [bare, null])).map(name), (await placesLedBy(prisma, id.BARE)).length]);
  });

  it('the lock on Postgres: twenty at once on two servers tell each person once, the first time and a day later', async () => {
    const other = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const { CommunitySafetyService } = require('../../src/community/safety/community-safety.service');
    const { CoachAlertsService } = require('../../src/coach/coach-alerts.service');
    const second = new CommunitySafetyService(other, { get: () => new CoachAlertsService(other, writer.alertEmitter) });
    const many = () => Promise.all(Array.from({ length: 20 }, (_x, i) => (i % 2 ? safety : second).alertLeaders(TEXT, { posterId: id.M, place: i % 3 ? [ws, null] : [ws, space.members] })));
    for (const n of [2, 4]) {
      expect((await many()).every(Boolean)).toBe(true);
      const now = await rows('M');
      expect(now.map((a) => name(a.coach_id)).sort()).toEqual(n === 2 ? ['OWNER', 'TEAM'] : ['OWNER', 'OWNER', 'TEAM', 'TEAM']);
      const o = await ofAlerts(now.map((a) => a.id));
      expect([o.inbox.length, o.push.length]).toEqual([n, n]);
      await older('M', 25);
    }
    await other.$disconnect();
  });

  it('control: without the id as lock the same twenty make more than one', async () => {
    const real = writer.store;
    writer.store = (i: any) => real.call(writer, { ...i, id: undefined });
    try { await Promise.all(Array.from({ length: 20 }, () => at('M2'))); } finally { delete writer.store; }
    const n = (await rows('M2')).length;
    fact('rows without the lock (two people told)', n);
    expect(n).toBeGreaterThan(2);
  });

  it('dismissed, deleted, a clock that jumps', async () => {
    await at('D');
    await prisma.coachAlert.updateMany({ where: { client_id: id.D }, data: { acknowledged_at: new Date() } });
    await at('D');
    expect(await rows('D')).toHaveLength(2);
    const before = (await rows('D')).map((a) => a.id).sort();
    await prisma.coachAlert.deleteMany({ where: { client_id: id.D } });
    await at('D');
    const again = (await rows('D')).map((a) => a.id).sort();
    const o = await ofAlerts(again);
    fact('after a deleted alert: rows, same ids, inbox rows, pushes', [again.length, String(again) === String(before), o.inbox.length, o.push.length]);
    expect(again).toHaveLength(2);
    await at('C');
    await prisma.$executeRaw`UPDATE "CoachAlert" SET "created_at" = now() + interval '3 days' WHERE "client_id" = ${id.C}`;
    await at('C');
    fact('rows after a clock three days ahead', (await rows('C')).length);
    await prisma.$executeRaw`UPDATE "CoachAlert" SET "created_at" = now() - interval '23 hours 59 minutes' WHERE "client_id" = ${id.C}`;
    await at('C');
    expect(await rows('C')).toHaveLength(2);
    await prisma.$executeRaw`UPDATE "CoachAlert" SET "created_at" = now() - interval '24 hours 1 minute' WHERE "client_id" = ${id.C}`;
    await at('C');
    expect(await rows('C')).toHaveLength(4);
  });

  it('an edit back and forth, a refused text and a win', async () => {
    const e = await me('E');
    const m = await chat.send(e, space.members, ORDINARY);
    expect(m.crisis_flag).toBeUndefined();
    expect((await chat.edit(e, m.message.id, SELF_HARM)).crisis_flag).toBe(true);
    expect(await told('E', 2)).toEqual(['OWNER', 'TEAM']);
    expect((await chat.edit(e, m.message.id, ORDINARY)).crisis_flag).toBeUndefined();
    expect((await chat.edit(e, m.message.id, SELF_HARM)).crisis_flag).toBe(true);
    expect(await told('E', 2)).toEqual(['OWNER', 'TEAM']);
    const no = await posts.create(await me('F'), ws, { title: ORDINARY, body: REFUSED_MATCH }).catch((x: any) => x);
    expect([no.status, no.getResponse().crisis_flag]).toEqual([422, true]);
    expect(await told('F', 2)).toEqual(['OWNER', 'TEAM']);
    expect((await community.postWin(id.W, { title: ORDINARY, description: SELF_HARM })).crisis_flag).toBe(true);
    expect(await told('W', 2)).toEqual(['OWNER', 'TEAM']);
    expect((await rows('W')).map((a) => a.payload)).toEqual([{ community_id: ws }, { community_id: ws }]);
    const dm = await dms.send(await me('L'), ws, id.W, SELF_HARM).then((x: any) => ['sent', 'crisis_flag' in x], (x: any) => ['refused', x.status, x.getResponse?.()?.code]);
    fact('direct message', dm);
    await new Promise((r) => setTimeout(r, 400));
    expect(await rows('L')).toEqual([]);
  });

  it('a block either way: the leaders in it are not told, the own coach is, with the ordinary copy', async () => {
    await prisma.userBlock.create({ data: { blocker_id: id.B, blocked_id: id.TEAM } });
    await prisma.userBlock.create({ data: { blocker_id: id.OWNER, blocked_id: id.B } });
    await posts.create(await me('B'), ws, { title: ORDINARY, body: SELF_HARM });
    expect((await settled('B', 1)).map((a) => [name(a.coach_id), a.payload])).toEqual([['OWNER', null]]);
    expect(await reads('OWNER', (await rows('B')).map((a) => a.id))).toEqual({ list: 1, queue: 1, inbox: 1, opened: 1 });
  });

  it('off the team between the text and the push: the phone is not told', async () => {
    while ((await delivery.drain()) > 0);
    send.mockClear();
    await at('R', [ws, space.members]);
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed' WHERE "user_id" = ${id.TEAM}`;
    while ((await delivery.drain()) > 0);
    expect(send.mock.calls.flatMap(([m]) => m).map((m: any) => m.to)).toEqual([token('OWNER')]);
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'active' WHERE "user_id" = ${id.TEAM}`;
  });

  it('as the signed-in role of the database: the writer, a stranger and a client read no alert', async () => {
    const seen = (who: string) => prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[who]);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, who.length > 2 ? 'coach' : 'student');
      await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: id[who] }));
      return [await tx.coachAlert.count({ where: { alert_type: TEXT } }), await tx.notification.count({ where: { user_id: { not: id[who] } } })];
    });
    expect(await seen('OWN')).toEqual([expect.any(Number), 0]);
    expect((await seen('OWN'))[0]).toBeGreaterThan(0);
    for (const who of ['K', 'N', 'STRANGER']) expect([who, await seen(who)]).toEqual([who, [0, 0]]);
  });

  it('the logs when the inbox and the push cannot be written: which lines name a person', async () => {
    const lines: string[] = [];
    const spies = ['log', 'warn', 'error', 'debug'].map((l: any) => jest.spyOn(Logger.prototype, l).mockImplementation((...m: any[]) => void lines.push(m.map(String).join(' '))));
    const q = jest.spyOn(delivery, 'enqueue').mockRejectedValue(new Error(`push for ${id.OWNER} about ${id.L}`));
    const c = jest.spyOn(notes, 'createNotification').mockRejectedValue(new Error(`row for ${id.OWNER} about ${id.L}`));
    await at('L');
    q.mockRestore(); c.mockRestore(); spies.forEach((s) => s.mockRestore());
    const named = lines.filter((l) => Object.values(id).some((v) => l.includes(v)));
    fact('all lines', lines.map(hide));
    fact('lines that name a person', named.map(hide));
    expect(await rows('L')).toHaveLength(2);
    expect(named.filter((l) => l.includes(id.L))).toEqual([]);
  });

  it('the writer changes the coach within the day: who of the first coach hears of the next text', async () => {
    await at('N2', [randomUUID(), null]); // a place OWN does not lead: only the own coach is told
    expect((await rows('N2')).map((a) => [name(a.coach_id), a.payload])).toEqual([['OWN', null]]);
    await prisma.user.update({ where: { id: id.N2 }, data: { coach_id: id.OWNER } });
    await seat('OWN', space.open, 'assistant');
    await at('N2', [ws, space.open]);
    const ids = (await rows('N2')).map((a) => a.id);
    fact('told now', (await rows('N2')).map((a) => [name(a.coach_id), a.payload]));
    fact('OWN, who leads that space now, can read', await reads('OWN', ids));
    await prisma.$executeRaw`DELETE FROM "community_memberships" WHERE "user_id" = ${id.OWN}`;
  });

  it('erasure: what others hold about a writer who is deleted', async () => {
    const { eraseFromOthersNotifications } = require('../../src/account-deletion/others-notifications');
    const ids = (await rows('E')).map((a) => a.id);
    const before = await ofAlerts(ids);
    await eraseFromOthersNotifications(prisma, [id.E]);
    const after = await ofAlerts(ids);
    fact('inbox rows and pushes before, after', [before.inbox.length, before.push.length, after.inbox.length, after.push.length]);
    expect(after.inbox).toEqual([]);
    expect(JSON.stringify(after.push)).not.toContain(id.E);
  });

  it('point 3: an account of role owner that is the own coach is told: it can see the alert, and the phone gets it', async () => {
    while ((await delivery.drain()) > 0);
    send.mockClear();
    await chat.send(await me('Q'), space.open, SELF_HARM);
    expect(await told('Q', 3)).toEqual(['BOSS', 'OPEN', 'OWNER']);
    while ((await delivery.drain()) > 0);
    const boss = (await rows('Q')).filter((a) => a.coach_id === id.BOSS).map((a) => a.id);
    const got = await reads('BOSS', boss);
    const phone = send.mock.calls.flatMap(([m]) => m).filter((m: any) => m.to === token('BOSS')).length;
    fact('role owner as the own coach reads', { ...got, phone });
    expect({ ...got, phone }).toEqual({ list: 1, queue: 1, inbox: 1, opened: 1, phone: 1 });
  });

  it('point 3: an account of role owner that owns the community is told, sees it and gets the push', async () => {
    const w = randomUUID(), s = randomUUID();
    await person('BOSS2', 'owner');
    await person('Q2', 'student', 'BOSS2');
    await makeWs(w, 'BOSS2');
    await makeSpace(s, w, 'members');
    await seat('Q2', s, 'student', 'active', w);
    while ((await delivery.drain()) > 0);
    send.mockClear();
    await chat.send(await me('Q2'), s, SELF_HARM);
    expect(await told('Q2', 1)).toEqual(['BOSS2']);
    while ((await delivery.drain()) > 0);
    const got = await reads('BOSS2', (await rows('Q2')).map((a) => a.id));
    const phone = send.mock.calls.flatMap(([m]) => m).filter((m: any) => m.to === token('BOSS2')).length;
    expect({ ...got, phone }).toEqual({ list: 1, queue: 1, inbox: 1, opened: 1, phone: 1 });
  });
});
