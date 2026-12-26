// Review seat LO, round 1: the alert of a community text over the real database. Samples: crisis-text-world.ts.
import { randomUUID } from 'crypto';
import { appendFileSync } from 'fs';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityService } from '../../src/community/community.service';
import { CommunityChallengesRepository } from '../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../src/community/challenges/community-challenges.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityPostsService } from '../../src/community/posts/community-posts.service';
import { CommunityReactionsRepository } from '../../src/community/reactions/community-reactions.repository';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { placesLedBy } from '../../src/community/space-safety-alerts';
import { eraseFromOthersNotifications } from '../../src/account-deletion/others-notifications';
import { CoachAlertEmitter } from '../../src/notifications/emitters/coach-alert.emitter';
import { InboxBlockRule } from '../../src/notifications/inbox-block-rule';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { COACH_ALERTS_SERVICE } from '../../src/ptm/ptm-recompute.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { EMERGENCY, ORDINARY, REFUSED_MATCH, SELF_HARM } from '../community/safety/crisis-text-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const URL1 = liveTestDatabaseUrl({ required: true } as any);
const URLN = URL1.replace('connection_limit=1', 'connection_limit=8');
const TEXT = 'community_text_safety';
const say = (label: string, v: unknown) =>
  appendFileSync('/tmp/rls-suites/lo1443.txt', `LO ${label}: ${JSON.stringify(v)}\n`);

const COACHES = ['MAYA', 'BEN', 'CARA', 'DAN', 'REED', 'SOLO', 'TGP'];
const id: Record<string, string> = {};
const WRITERS: Record<string, string | null> = {
  chat: 'MAYA', edit: 'MAYA', hall: 'MAYA', halledit: 'MAYA', comment: 'MAYA', chalspace: 'MAYA', chalhall: 'MAYA',
  win: 'MAYA', refused: 'MAYA', jordan: 'MAYA', race: 'MAYA', gone: 'MAYA', ahead: 'MAYA', back: 'MAYA', del: 'MAYA',
  moved: 'MAYA', blocked: 'MAYA', arch: 'MAYA', twice: 'MAYA', erased: 'MAYA', other: 'MAYA',
  open: 'REED', alone: null, solo: 'SOLO', runner: 'SOLO', reedblock: 'REED', reedclient: 'REED',
};
for (const k of [...COACHES, ...Object.keys(WRITERS)]) id[k] = randomUUID();
const token = (k: string) => `ExponentPushToken[${id[k].replace(/-/g, '').slice(0, 22)}]`;
const who = (u: string) => Object.keys(id).find((k) => id[k] === u) ?? u;

describe('LO 1443 on Postgres', () => {
  jest.setTimeout(240_000);
  const prisma: any = new PrismaClient({ datasources: { db: { url: URL1 } } });
  const ws = randomUUID();
  const wsSolo = randomUUID();
  const sp = { A: randomUUID(), B: randomUUID(), P: randomUUID(), C: randomUUID() };
  const lines: string[] = [];
  const sent: any[] = [];
  const stack = (db: any) => {
    const delivery: any = new PushDeliveryService(db, {
      send: async (m: any[]) => (sent.push(...m), m.map((_x, i) => ({ status: 'ok', id: `t-${sent.length}-${i}` }))),
      getReceipts: async () => ({}),
    } as any);
    delivery.autoDrain = false;
    const notifications = new NotificationsService(db, undefined, undefined, delivery, new InboxBlockRule(db));
    const alerts: any = new CoachAlertsService(db, new CoachAlertEmitter(notifications));
    return { delivery, notifications, alerts };
  };
  const { delivery, notifications, alerts } = stack(prisma);
  const safety = new CommunitySafetyService(prisma, { get: (t: unknown) => (t === COACH_ALERTS_SERVICE ? alerts : undefined) } as any);
  const access = new CommunityAccessService(prisma);
  const messages = new CommunityMessagesRepository(prisma);
  const realtime: any = { broadcastCommunityEvent: async () => undefined };
  const push: any = { pushEnabled: () => false, sendCommunityPush: async () => undefined };
  const posts = new CommunityPostsService(access, new CommunityPostsRepository(prisma), messages, realtime, push, safety, new CommunityReactionsRepository(prisma));
  const chat = new CommunityMessagesService(access, messages, realtime, {} as any, safety, push);
  const challenges = new CommunityChallengesService(access, new CommunityChallengesRepository(prisma), {} as any, realtime, push, safety);
  const community = new CommunityService(prisma, {} as any, safety);
  const center = new CommandCenterService(prisma, {} as any, alerts, new SubCoachScopeService(prisma));
  const u = (k: string): any => ({ id: id[k], role: 'student', coach_id: WRITERS[k] ? id[WRITERS[k]!] : null });
  const rows = (k: string) => prisma.coachAlert.findMany({ where: { client_id: id[k], alert_type: TEXT }, orderBy: { created_at: 'asc' } });
  const place = (p: any) => (!p ? 'own client' : p.space_id ? `space ${Object.entries(sp).find(([, v]) => v === p.space_id)?.[0]}` : p.community_id === ws ? 'hall' : p.community_id === wsSolo ? 'solo hall' : JSON.stringify(p));
  const told = async (k: string, n: number) => {
    for (let i = 0; i < 80 && (await rows(k)).length < n; i += 1) await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setTimeout(r, 250));
    return (await rows(k)).map((a: any) => `${who(a.coach_id)}: ${place(a.payload)}`).sort();
  };
  const age = (k: string, hours: number) =>
    prisma.$executeRawUnsafe(`UPDATE "CoachAlert" SET "created_at" = "created_at" - ($1 || ' minutes')::interval WHERE "client_id" = $2`, String(Math.round(hours * 60)), id[k]);
  const drain = async () => { while ((await delivery.drain()) > 0); };
  const pushesTo = (k: string, alertIds: string[]) => sent.filter((m) => m.to === token(k) && alertIds.includes(m.data?.actionParams?.alertId));
  const inbox = async (k: string) => (await notifications.listNotifications(id[k], { limit: 100 } as any)).items as any[];
  const inboxOf = async (k: string, writer: string) => (await inbox(k)).filter((n) => n.payload?.clientUserId === id[writer]);
  const queueOf = async (k: string, writer: string) => (await center.getActionQueue(id[k], { limit: 100 } as any)).items.filter((i) => i.client_id === id[writer]);
  const sees = async (k: string, writer: string) => ({ actions: (await queueOf(k, writer)).length, inbox: (await inboxOf(k, writer)).length });

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    for (const level of ['log', 'warn', 'error', 'debug'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation((...m: any[]) => void lines.push(m.map(String).join(' ')));
    for (const k of [...COACHES, ...Object.keys(WRITERS)]) {
      const role = k === 'TGP' ? 'owner' : COACHES.includes(k) ? 'coach' : 'student';
      const coach = WRITERS[k] ? id[WRITERS[k]!] : null;
      await prisma.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id","expo_push_token")
        VALUES (${id[k]}, ${randomUUID()}, ${`lo-${id[k]}`}, ${k === 'jordan' ? 'Jordan Leeward' : `Name${k} Familyname`}, ${role}::"Role", ${coach}, ${token(k)})`;
    }
    for (const [w, c, s] of [[ws, 'MAYA', 'lo-a'], [wsSolo, 'SOLO', 'lo-b']])
      await prisma.$executeRawUnsafe(`INSERT INTO "community_workspaces" ("id","coach_id","name","slug","updated_at") VALUES ($1::uuid,$2,'W',$3,now())`, w, id[c], `${s}-${w.slice(0, 8)}`);
    for (const [k, vis] of [['A', 'members'], ['B', 'members'], ['P', 'public'], ['C', 'members']])
      await prisma.$executeRawUnsafe(`INSERT INTO "community_cohorts" ("id","workspace_id","name","kind","posting_policy","visibility","status","updated_at")
        VALUES ($1::uuid,$2::uuid,$3,'chat','all',$4::"CommunitySpaceVisibility",'active',now())`, sp[k], ws, `Space ${k}`, vis);
    const seat = (k: string, s: string, role: string) => prisma.$executeRawUnsafe(
      `INSERT INTO "community_memberships" ("id","workspace_id","cohort_id","user_id","role","status","updated_at")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::"CommunityMembershipRole",'active',now())`, randomUUID(), ws, sp[s], id[k], role);
    await seat('BEN', 'A', 'assistant'); await seat('CARA', 'B', 'coach'); await seat('DAN', 'P', 'assistant');
    await seat('TGP', 'A', 'assistant'); await seat('TGP', 'P', 'coach'); await seat('CARA', 'C', 'assistant');
    for (const [k, c] of Object.entries(WRITERS)) if (c === 'MAYA') { await seat(k, 'A', 'student'); await seat(k, 'B', 'student'); await seat(k, 'C', 'student'); }
    for (const k of ['open', 'alone', 'reedblock', 'reedclient']) await seat(k, 'P', 'student');
  });
  afterAll(async () => { jest.restoreAllMocks(); await prisma.$disconnect(); });

  it('1 every way to write: who, where, with which words; one push each, none held back', async () => {
    const chal = { A: randomUUID(), hall: randomUUID() };
    for (const [k, c] of [[chal.A, sp.A], [chal.hall, null]])
      await prisma.$executeRawUnsafe(`INSERT INTO "community_challenges" ("id","workspace_id","cohort_id","created_by_id","title","status","updated_at") VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'Ten walks','active',now())`, k, ws, c, id.MAYA);
    const A = ['BEN: space A', 'MAYA: space A'];
    const H = ['BEN: hall', 'CARA: hall', 'MAYA: hall'];
    await chat.send(u('chat'), sp.A, SELF_HARM);
    expect(await told('chat', 2)).toEqual(A);
    const m: any = await chat.send(u('edit'), sp.A, ORDINARY);
    expect(await told('edit', 0)).toEqual([]);
    await chat.edit(u('edit'), m.message.id, SELF_HARM);
    expect(await told('edit', 2)).toEqual(A);
    await posts.create(u('hall'), ws, { title: ORDINARY, body: SELF_HARM } as any);
    expect(await told('hall', 3)).toEqual(H);
    const p: any = await posts.create(u('halledit'), ws, { title: ORDINARY, body: ORDINARY } as any);
    await posts.edit(u('halledit'), p.post.id, { body: EMERGENCY } as any);
    expect(await told('halledit', 3)).toEqual(H);
    await posts.addComment(u('comment'), p.post.id, SELF_HARM);
    expect(await told('comment', 3)).toEqual(H);
    await challenges.addComment(u('chalspace'), chal.A, SELF_HARM);
    expect(await told('chalspace', 2)).toEqual(A);
    await challenges.addComment(u('chalhall'), chal.hall, SELF_HARM);
    expect(await told('chalhall', 3)).toEqual(H);
    const win: any = await community.postWin(id.win, { title: ORDINARY, description: SELF_HARM });
    expect(win.crisis_flag).toBe(true);
    expect(await told('win', 3)).toEqual(H);
    await expect(chat.send(u('refused'), sp.A, REFUSED_MATCH)).rejects.toMatchObject({ status: 422 });
    expect(await told('refused', 2)).toEqual(A);
    await chat.send(u('open'), sp.P, SELF_HARM);
    expect(await told('open', 3)).toEqual(['DAN: space P', 'MAYA: space P', 'REED: own client']);
    await chat.send(u('alone'), sp.P, SELF_HARM);
    expect(await told('alone', 2)).toEqual(['DAN: space P', 'MAYA: space P']);
    await drain();
    const ways = ['chat', 'edit', 'hall', 'halledit', 'comment', 'chalspace', 'chalhall', 'win', 'refused', 'open', 'alone'];
    for (const k of ways) for (const a of await rows(k)) {
      const r = who(a.coach_id);
      expect([k, r, pushesTo(r, [a.id]).length]).toEqual([k, r, 1]);
      expect([k, r, (await inboxOf(r, k)).length, (await queueOf(r, k)).length]).toEqual([k, r, 1, 1]);
    }
    expect(sent.filter((x) => x.to === token('TGP'))).toEqual([]);
    expect(await prisma.notification.count({ where: { user_id: id.TGP } })).toBe(0);
    for (const [r, k] of [['MAYA', 'chat'], ['MAYA', 'hall'], ['BEN', 'win'], ['REED', 'open'], ['DAN', 'open']]) {
      const [a] = (await rows(k)).filter((x: any) => who(x.coach_id) === r);
      const { title, body, data } = pushesTo(r, [a.id])[0];
      const [n] = await inboxOf(r, k);
      const [q] = await queueOf(r, k);
      say(`words ${r}/${k}`, { push: [title, body], tap: data?.actionScreen, inbox: n.body, card: q.message, name: q.client_name, quote: q.quote });
      expect(q.message).toMatch(/^Something Name\w+ wrote in the community set off the safety check\. Please check in with them today\.$/);
    }
    const pushed = pushesTo('MAYA', (await prisma.coachAlert.findMany({ where: { coach_id: id.MAYA } })).map((x: any) => x.id));
    say('MAYA pushes in one burst', pushed.length);
  });

  it('2 the days after: same hour, next morning, dismissed, 24 h and a minute', async () => {
    await chat.send(u('jordan'), sp.A, SELF_HARM);
    expect(await told('jordan', 2)).toHaveLength(2);
    const again: any = await posts.create(u('jordan'), ws, { title: ORDINARY, body: EMERGENCY } as any); // the Hall: CARA is new
    expect(again.crisis_flag).toBe(true);
    expect(await told('jordan', 3)).toEqual(['BEN: space A', 'CARA: hall', 'MAYA: space A']);
    await age('jordan', 9);
    const [mine] = await queueOf('BEN', 'jordan');
    await center.dismissAlert(mine.alert_id, id.BEN);
    expect([await sees('BEN', 'jordan'), await sees('MAYA', 'jordan')]).toEqual([{ actions: 0, inbox: 1 }, { actions: 1, inbox: 1 }]);
    const morning: any = await chat.send(u('jordan'), sp.A, SELF_HARM);
    expect(morning.crisis_flag).toBe(true);
    expect(await told('jordan', 3)).toHaveLength(3);
    await age('jordan', 14.9);
    await chat.send(u('jordan'), sp.A, SELF_HARM);
    expect(await told('jordan', 3)).toHaveLength(3); // 23 h 54
    await age('jordan', 7 / 60); // 24 h 1
    await chat.send(u('jordan'), sp.A, SELF_HARM);
    expect(await told('jordan', 5)).toEqual(['BEN: space A', 'BEN: space A', 'CARA: hall', 'MAYA: space A', 'MAYA: space A']);
    say('two days: Actions', { MAYA: await sees('MAYA', 'jordan'), BEN: await sees('BEN', 'jordan') });
  });

  it('3 the lock on Postgres, two servers with eight connections each, and the same without it', async () => {
    const dbs = [0, 1].map(() => new PrismaClient({ datasources: { db: { url: URLN } } }) as any);
    const services = dbs.map((d) => stack(d).alerts);
    const input = (c: string) => ({ coachId: id.MAYA, clientId: c, alertType: TEXT, severity: 'critical', message: 'x', payload: { space_id: sp.A } });
    const count = async () => ({
      rows: await prisma.coachAlert.count({ where: { client_id: id.race, created_at: { gte: new Date(Date.now() - 23 * 3_600_000) } } }),
      inbox: await prisma.notification.count({ where: { user_id: id.MAYA, payload: { path: ['clientUserId'], equals: id.race } } }),
    });
    const fire = () => Promise.all(Array.from({ length: 24 }, (_x, i) => services[i % 2].createAlert(input(id.race))));
    const seen: any[] = [];
    for (let round = 0; round < 12; round += 1) {
      const got = await fire();
      expect(new Set(got.map((a: any) => a.id)).size).toBe(1);
      expect((await count()).rows).toBe(1);
      seen.push((await count()).inbox);
      await age('race', 25);
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_x, i) => i + 1));
    const pushes = await prisma.pushOutbox.count({ where: { user_id: id.MAYA, dedupe_key: { in: (await rows('race')).map((a: any) => `coach_alert:${a.id}`) } } });
    expect(pushes).toBe(12);
    // undone: no id from the last alert
    for (const s of services) { const store = s.store.bind(s); s.store = (i: any) => store({ ...i, id: undefined }); }
    await fire();
    const undone = await count();
    say('lock on: one row in each of 12 rounds of 24 at once; lock out, one round', undone);
    expect(undone.rows).toBeGreaterThan(1);
    for (const d of dbs) await d.$disconnect();
  });

  it('4 a clock that jumps, and an alert that was deleted: what happens (facts)', async () => {
    const make = (k: string) => alerts.createAlert({ coachId: id.MAYA, clientId: id[k], alertType: TEXT, severity: 'critical', message: 'x', payload: { space_id: sp.A } });
    const n = async (k: string) => (await rows(k)).length;
    // ahead: the last one is dated three days from now
    await make('ahead');
    await age('ahead', -72);
    await make('ahead');
    const held = await n('ahead');
    await age('ahead', 72 + 24.1);
    await make('ahead');
    say('clock ahead by 3 days: rows while it is ahead, and after', [held, await n('ahead')]);
    // back: the second alert is dated before the first
    await make('back');
    await age('back', 25);
    const second = await make('back');
    await prisma.$executeRawUnsafe(`UPDATE "CoachAlert" SET "created_at" = "created_at" - interval '60 hours' WHERE "id" = $1`, second.id);
    await age('back', 30);
    const res = await make('back');
    say('clock back by more than a day: rows, the call answers with the old row', [await n('back'), res.id === second.id]);
    // deleted (no route does it)
    const first = await make('del');
    await prisma.coachAlert.delete({ where: { id: first.id } });
    const anew = await make('del');
    const pushes = await prisma.pushOutbox.count({ where: { dedupe_key: `coach_alert:${anew.id}` } });
    say('deleted: rows, same id again, pushes in the line, inbox rows', [await n('del'), anew.id === first.id, pushes, (await inboxOf('MAYA', 'del')).length]);
    expect(await n('del')).toBe(1);
  });

  it('5 the writer changes the coach: the old coach has none of it, the new one hears at once', async () => {
    await chat.send(u('reedclient'), sp.P, SELF_HARM);
    expect(await told('reedclient', 3)).toEqual(['DAN: space P', 'MAYA: space P', 'REED: own client']);
    await prisma.$executeRaw`UPDATE "User" SET "coach_id" = ${id.SOLO} WHERE "id" = ${id.reedclient}`;
    expect(await sees('REED', 'reedclient')).toEqual({ actions: 0, inbox: 0 });
    expect(await sees('DAN', 'reedclient')).toEqual({ actions: 1, inbox: 1 });
    await chat.send({ ...u('reedclient'), coach_id: id.SOLO }, sp.P, SELF_HARM);
    expect(await told('reedclient', 4)).toEqual(['DAN: space P', 'MAYA: space P', 'REED: own client', 'SOLO: own client']);
    expect(await sees('SOLO', 'reedclient')).toEqual({ actions: 1, inbox: 1 });
  });

  it('6 a block: no leader in it, the own coach still has it in all three places', async () => {
    for (const [a, b] of [['DAN', 'reedblock'], ['reedblock', 'REED']])
      await prisma.$executeRawUnsafe(`INSERT INTO "UserBlock" ("id","blocker_id","blocked_id") VALUES ($1,$2,$3)`, randomUUID(), id[a], id[b]);
    await chat.send(u('reedblock'), sp.P, SELF_HARM);
    expect(await told('reedblock', 2)).toEqual(['MAYA: space P', 'REED: own client']);
    await drain();
    const [a] = (await rows('reedblock')).filter((x: any) => who(x.coach_id) === 'REED');
    expect([await sees('REED', 'reedblock'), pushesTo('REED', [a.id]).length]).toEqual([{ actions: 1, inbox: 1 }, 1]);
  });

  it('7 a community with no space at all: a win (fact)', async () => {
    const got: any = await community.postWin(id.solo, { title: ORDINARY, description: SELF_HARM });
    expect(got.crisis_flag).toBe(true);
    const t = await told('solo', 1);
    await drain();
    const [a] = await rows('solo');
    say('no space: told, sees, pushes sent, places led', [t, await sees('SOLO', 'solo'), pushesTo('SOLO', [a.id]).length, await placesLedBy(prisma, id.SOLO)]);
    await prisma.$executeRawUnsafe(`INSERT INTO "community_cohorts" ("id","workspace_id","name","kind","posting_policy","visibility","status","updated_at")
        VALUES ($1::uuid,$2::uuid,'One','chat','all','clients','active',now())`, randomUUID(), wsSolo);
    await community.postWin(id.runner, { title: ORDINARY, description: SELF_HARM });
    await told('runner', 1);
    await drain();
    const [b] = await rows('runner');
    expect([await sees('SOLO', 'runner'), pushesTo('SOLO', [b.id]).length]).toEqual([{ actions: 1, inbox: 1 }, 1]);
  });

  it('8 the space is deleted, the assistant leaves, the text is deleted', async () => {
    const m: any = await chat.send(u('arch'), sp.C, SELF_HARM);
    expect(await told('arch', 2)).toEqual(['CARA: space C', 'MAYA: space C']);
    await chat.send(u('gone'), sp.A, SELF_HARM);
    expect(await told('gone', 2)).toEqual(['BEN: space A', 'MAYA: space A']);
    await prisma.$executeRawUnsafe(`UPDATE "community_messages" SET "deleted_at" = now() WHERE "id" = $1::uuid`, m.message.id);
    expect(await sees('CARA', 'arch')).toEqual({ actions: 1, inbox: 1 });
    await new CommunityCohortWriteRepository(prisma).archive(sp.C);
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed' WHERE "user_id" = ${id.BEN}`;
    await drain(); // the waiting pushes are asked again before they go
    const arch = await rows('arch'), gone = await rows('gone');
    const of = (r: any[], k: string) => r.filter((x) => who(x.coach_id) === k).map((x) => x.id);
    say('space deleted / team left', {
      CARA: [await sees('CARA', 'arch'), pushesTo('CARA', of(arch, 'CARA')).length],
      MAYA: [await sees('MAYA', 'arch'), pushesTo('MAYA', of(arch, 'MAYA')).length],
      BEN: [await sees('BEN', 'gone'), pushesTo('BEN', of(gone, 'BEN')).length],
    });
    expect([await sees('CARA', 'arch'), await sees('BEN', 'gone')]).toEqual([{ actions: 0, inbox: 0 }, { actions: 0, inbox: 0 }]);
    expect([pushesTo('CARA', of(arch, 'CARA')).length, pushesTo('BEN', of(gone, 'BEN')).length]).toEqual([0, 0]);
    expect(await sees('MAYA', 'arch')).toEqual({ actions: 1, inbox: 1 });
    await expect(center.getSafetyAlert(of(gone, 'BEN')[0], id.BEN)).rejects.toMatchObject({ status: 404 });
    // BEN comes back to another place of the same community within the day
    await prisma.$executeRawUnsafe(`UPDATE "community_memberships" SET "cohort_id" = $1::uuid, "status" = 'active' WHERE "user_id" = $2 AND "cohort_id" = $3::uuid`, sp.B, id.BEN, sp.A);
    await chat.send(u('gone'), sp.B, SELF_HARM);
    say('left A, leads B the same day: told', [await told('gone', 3), 'BEN sees', await sees('BEN', 'gone')]);
  });

  it('9 row security: what an API role reads and writes of these rows', async () => {
    const [a] = (await rows('open')).filter((x: any) => who(x.coach_id) === 'DAN');
    const [own] = (await rows('open')).filter((x: any) => who(x.coach_id) === 'REED');
    const as = (k: string, role: string, sql: string, arg: string) => prisma.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
      const [{ n }] = await tx.$queryRawUnsafe(sql, arg);
      return n;
    }).catch((e: any) => `refused ${String(e.message).match(/permission denied[^`\n"]*/)?.[0] ?? e.code}`);
    const read = `SELECT count(*)::int AS n FROM public."CoachAlert" WHERE "id" = $1`;
    const table: Record<string, unknown> = {};
    for (const [k, role] of [['open', 'student'], ['other', 'student'], ['alone', 'student'], ['BEN', 'coach'], ['CARA', 'coach'], ['DAN', 'coach'], ['MAYA', 'coach'], ['REED', 'coach'], ['TGP', 'owner']])
      table[k] = [await as(k, role, read, a.id), await as(k, role, read, own.id),
        await as(k, role, `SELECT count(*)::int AS n FROM public."Notification" WHERE "payload"->>'alertId' = $1`, a.id),
        await as(k, role, `SELECT count(*)::int AS n FROM public."PushOutbox" WHERE "dedupe_key" = 'coach_alert:' || $1`, a.id)];
    say('row security [leader copy, own copy, inbox rows, push line]', table);
    const ins = await prisma.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id.open);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', 'student', true)`);
      return tx.$executeRawUnsafe(`INSERT INTO "CoachAlert" ("id","coach_id","client_id","alert_type","message") VALUES ($1,$2,$3,'community_text_safety','x')`, randomUUID(), id.BEN, id.open);
    }).then(() => 'went in', (e: any) => `refused ${String(e.message).match(/(row-level security|permission denied)/)?.[0] ?? e.code}`);
    say('a writer writes an alert row by the API role', ins);
    expect(ins).toMatch(/^refused/);
    for (const k of ['open', 'other', 'alone', 'BEN', 'CARA']) expect(table[k]).not.toContain(1);
  });

  it('10 the writer deletes the account: nothing names them in what others keep', async () => {
    await chat.send(u('erased'), sp.B, SELF_HARM);
    await told('erased', 2);
    const ids = (await rows('erased')).map((a: any) => a.id);
    expect(ids.length).toBeGreaterThan(1);
    await eraseFromOthersNotifications(prisma, [id.erased]);
    await prisma.coachAlert.deleteMany({ where: { client_id: id.erased } });
    const hits: any = {};
    for (const t of ['CoachAlert', 'Notification', 'PushOutbox'])
      hits[t] = (await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${t}" x WHERE x::text LIKE '%' || $1 || '%'`, id.erased))[0].n;
    say('erased: rows that still hold the writer', hits);
    expect(hits).toEqual({ CoachAlert: 0, Notification: 0, PushOutbox: 0 });
  });

  it('11 no word of a text in any row, push or log line; no name either', async () => {
    const all = JSON.stringify([
      await prisma.$queryRawUnsafe(`SELECT x::text AS t FROM "CoachAlert" x`),
      await prisma.$queryRawUnsafe(`SELECT x::text AS t FROM "Notification" x`),
      await prisma.$queryRawUnsafe(`SELECT x::text AS t FROM "PushOutbox" x`), sent, lines,
    ]).toLowerCase();
    const words = [SELF_HARM, EMERGENCY, REFUSED_MATCH].flatMap((t) => t.split(/\W+/)).filter((t) => t.length >= 4 && !['safety', 'your'].includes(t));
    expect(words.filter((t) => new RegExp(`\\b${t}\\b`, 'i').test(all))).toEqual([]);
    expect(all).not.toMatch(/familyname|leeward|self_harm|emergency/);
    const people = Object.values(id);
    say('log lines that hold the id of a person', [...new Set(lines.filter((l) => people.some((p) => l.includes(p))).map((l) => l.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')))].slice(0, 8));
    say('kinds of log line', [...new Set(lines.map((l) => l.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')))].slice(0, 12));
  });
});
