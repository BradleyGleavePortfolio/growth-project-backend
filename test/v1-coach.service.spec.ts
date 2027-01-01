import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { V1CoachService } from '../src/v1/v1-coach.service';
import { withPictures } from './utils/pictures-stub';

// In-memory Prisma stub for the V1 BFF service. Mirrors the shape used by
// test/messaging.service.spec.ts but adds the new tables this PR introduces:
// MessageDraft, ActivityEvent, CoachProfile, CoachSubscription. We deliberately
// avoid an ORM-grade implementation; just enough behavior to exercise scoping,
// OWNER bypass, draft idempotency, and the message-send fan-out.
function makePrisma() {
  const users: any[] = [];
  const messages: any[] = [];
  const drafts: any[] = [];
  const events: any[] = [];
  const profiles: any[] = [];
  const subscriptions: any[] = [];
  const checkIns: any[] = [];
  const workouts: any[] = [];

  let seq = 0;
  const newId = (p: string) => `${p}-${++seq}`;

  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === 'AND') {
        for (const c of v as any[]) if (!matches(row, c)) return false;
        continue;
      }
      if (k === 'OR') {
        if (!(v as any[]).some((c) => matches(row, c))) return false;
        continue;
      }
      if (k === 'NOT') {
        if (matches(row, v)) return false;
        continue;
      }
      const val = (row as any)[k];
      if (v === null) {
        if (val !== null && val !== undefined) return false;
        continue;
      }
      if (typeof v === 'object' && v !== null) {
        if ('in' in v && !(v as any).in.includes(val)) return false;
        if ('lt' in v && !(val < (v as any).lt)) return false;
        if ('gt' in v && !(val > (v as any).gt)) return false;
        if ('gte' in v && !(val >= (v as any).gte)) return false;
        if ('lte' in v && !(val <= (v as any).lte)) return false;
        continue;
      }
      if (val !== v) return false;
    }
    return true;
  };

  const compare = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);
  // FX-1141: [blocker, blocked] pairs read by the block-pair helper (OR shape).
  const blocks: Array<[string, string]> = [];
  const hit = (v: any, id: string) => (typeof v === 'string' ? v === id : v.in.includes(id));

  return {
    _users: users,
    _messages: messages,
    _drafts: drafts,
    _blocks: blocks,
    userBlock: {
      findMany: jest.fn(async ({ where }: any) =>
        blocks
          .filter(([a, b]) => where.OR.some((o: any) => hit(o.blocker_id, a) && hit(o.blocked_id, b)))
          .map(([a, b]) => ({ blocker_id: a, blocked_id: b }))),
    },
    _events: events,
    _subscriptions: subscriptions,
    _profiles: profiles,
    _checkIns: checkIns,
    _workouts: workouts,
    user: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const row = users.find((u) => matches(u, where));
        if (!row) return null;
        if (select) {
          const out: any = {};
          for (const k of Object.keys(select)) {
            const sel = select[k];
            if (sel === true) out[k] = row[k];
            else if (typeof sel === 'object') {
              // nested include like profile: { select: { avatar_url: true } }
              out[k] = row[k] ?? null;
            }
          }
          return out;
        }
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where, select }: any) => {
        const row = users.find((u) => matches(u, where));
        if (!row) return null;
        if (select) {
          const out: any = {};
          for (const k of Object.keys(select)) if (select[k]) out[k] = row[k];
          return out;
        }
        return { ...row };
      }),
      findMany: jest.fn(async ({ where, orderBy, select }: any) => {
        let out = users.filter((u) => matches(u, where));
        if (orderBy) {
          const [k, dir] = Object.entries(orderBy)[0] as [string, string];
          out.sort((a, b) => (dir === 'desc' ? compare(b[k], a[k]) : compare(a[k], b[k])));
        }
        if (select) {
          return out.map((row) => {
            const o: any = {};
            for (const k of Object.keys(select)) {
              const sel = select[k];
              if (sel === true) o[k] = row[k];
              else if (typeof sel === 'object') o[k] = row[k] ?? null;
            }
            return o;
          });
        }
        return out.map((u) => ({ ...u }));
      }),
    },
    coachMessage: {
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: newId('m'),
          coach_id: data.coach_id,
          client_id: data.client_id,
          sender_id: data.sender_id,
          body: data.body,
          created_at: new Date(),
          read_at: null,
        };
        messages.push(row);
        return { ...row };
      }),
      findMany: jest.fn(async ({ where, orderBy, select }: any) => {
        // `client` is a relation filter: match it on the client's User row.
        const { client, ...own } = where ?? {};
        const clientOk = (m: any) => {
          const u = users.find((x) => x.id === m.client_id);
          return !client || (u !== undefined && matches(u, client));
        };
        let out = messages.filter((m) => matches(m, own) && clientOk(m));
        if (orderBy?.created_at === 'desc') out.sort((a, b) => b.created_at - a.created_at);
        if (orderBy?.created_at === 'asc') out.sort((a, b) => a.created_at - b.created_at);
        if (select) return out.map((m) => {
          const o: any = {};
          for (const k of Object.keys(select)) if (select[k]) o[k] = m[k];
          return o;
        });
        return out.map((m) => ({ ...m }));
      }),
      groupBy: jest.fn(async ({ by, where, _max }: any) => {
        const rows = messages.filter((m) => matches(m, where));
        const groups = new Map<string, any[]>();
        for (const r of rows) {
          const key = by.map((b: string) => r[b]).join('|');
          (groups.get(key) ?? groups.set(key, []).get(key))!.push(r);
        }
        const out: any[] = [];
        for (const [key, gs] of groups) {
          const parts = key.split('|');
          const g: any = {};
          by.forEach((b: string, i: number) => (g[b] = parts[i]));
          if (_max) {
            g._max = {};
            for (const k of Object.keys(_max)) {
              g._max[k] = gs.reduce((acc, r) => (acc === null || r[k] > acc ? r[k] : acc), null);
            }
          }
          out.push(g);
        }
        return out;
      }),
    },
    messageDraft: {
      findUnique: jest.fn(async ({ where }: any) => {
        const key = where.MessageDraft_coach_client_key;
        return drafts.find((d) => d.coach_id === key.coach_id && d.client_id === key.client_id) ?? null;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.MessageDraft_coach_client_key;
        const existing = drafts.find((d) => d.coach_id === key.coach_id && d.client_id === key.client_id);
        if (existing) {
          Object.assign(existing, update, { updated_at: new Date() });
          return { ...existing };
        }
        const row = {
          id: newId('d'),
          coach_id: create.coach_id,
          client_id: create.client_id,
          body: create.body,
          snippet_id: create.snippet_id,
          created_at: new Date(),
          updated_at: new Date(),
        };
        drafts.push(row);
        return { ...row };
      }),
      delete: jest.fn(async ({ where }: any) => {
        const key = where.MessageDraft_coach_client_key;
        const i = drafts.findIndex((d) => d.coach_id === key.coach_id && d.client_id === key.client_id);
        if (i === -1) {
          const err: any = new Error('Not found');
          err.code = 'P2025';
          throw err;
        }
        const [row] = drafts.splice(i, 1);
        return row;
      }),
    },
    activityEvent: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: newId('e'), ...data, created_at: new Date() };
        events.push(row);
        return { ...row };
      }),
    },
    coachProfile: {
      findUnique: jest.fn(async ({ where }: any) => {
        return profiles.find((p) => matches(p, where)) ?? null;
      }),
    },
    coachSubscription: {
      findUnique: jest.fn(async ({ where }: any) => {
        return subscriptions.find((s) => matches(s, where)) ?? null;
      }),
    },
    checkIn: {
      groupBy: jest.fn(async ({ by, where, _max }: any) => {
        const rows = checkIns.filter((c) => matches(c, where));
        const groups = new Map<string, any[]>();
        for (const r of rows) {
          const key = by.map((b: string) => r[b]).join('|');
          (groups.get(key) ?? groups.set(key, []).get(key))!.push(r);
        }
        const out: any[] = [];
        for (const [key, gs] of groups) {
          const parts = key.split('|');
          const g: any = {};
          by.forEach((b: string, i: number) => (g[b] = parts[i]));
          if (_max) {
            g._max = {};
            for (const k of Object.keys(_max)) {
              g._max[k] = gs.reduce((acc, r) => (acc === null || r[k] > acc ? r[k] : acc), null);
            }
          }
          out.push(g);
        }
        return out;
      }),
    },
    workoutSession: {
      groupBy: jest.fn(async ({ by, where, _max }: any) => {
        const rows = workouts.filter((c) => matches(c, where));
        const groups = new Map<string, any[]>();
        for (const r of rows) {
          const key = by.map((b: string) => r[b]).join('|');
          (groups.get(key) ?? groups.set(key, []).get(key))!.push(r);
        }
        const out: any[] = [];
        for (const [key, gs] of groups) {
          const parts = key.split('|');
          const g: any = {};
          by.forEach((b: string, i: number) => (g[b] = parts[i]));
          if (_max) {
            g._max = {};
            for (const k of Object.keys(_max)) {
              g._max[k] = gs.reduce((acc, r) => (acc === null || r[k] > acc ? r[k] : acc), null);
            }
          }
          out.push(g);
        }
        return out;
      }),
    },
  };
}

describe('V1CoachService', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let svc: V1CoachService;

  beforeEach(() => {
    prisma = makePrisma();
    prisma._users.push(
      { id: 'coach-A', name: 'Coach A', email: 'coach-a@x.com', role: 'coach', coach_id: null, archived_at: null, created_at: new Date('2026-01-01'), profile: { avatar_url: null } },
      { id: 'coach-B', name: 'Coach B', email: 'coach-b@x.com', role: 'coach', coach_id: null, archived_at: null, created_at: new Date('2026-01-01'), profile: { avatar_url: null } },
      { id: 'owner-1', name: 'Owner', email: 'o@x.com', role: 'owner', coach_id: null, archived_at: null, created_at: new Date('2026-01-01'), profile: { avatar_url: null } },
      { id: 'client-1', name: 'C1', email: 'c1@x.com', role: 'student', coach_id: 'coach-A', archived_at: null, created_at: new Date('2026-01-02'), profile: { avatar_url: null } },
      { id: 'client-2', name: 'C2', email: 'c2@x.com', role: 'student', coach_id: 'coach-A', archived_at: null, created_at: new Date('2026-01-03'), profile: { avatar_url: null } },
      { id: 'client-other', name: 'C3', email: 'c3@x.com', role: 'student', coach_id: 'coach-B', archived_at: null, created_at: new Date('2026-01-04'), profile: { avatar_url: null } },
    );
    const supabaseStub = { pingChat: jest.fn().mockResolvedValue(undefined) } as any;
    const auditStub = { write: jest.fn().mockResolvedValue(undefined) } as any;
    svc = new V1CoachService(prisma as any, supabaseStub, auditStub);
  });

  const coach = (id: string) => ({ id, role: 'coach' as const });
  const owner = () => ({ id: 'owner-1', role: 'owner' as const });
  const student = () => ({ id: 'client-1', role: 'student' as const });

  describe('scoping', () => {
    it('coach cannot send into another coach\'s thread', async () => {
      await expect(
        svc.sendMessage(coach('coach-A'), 'client-other', 'hi'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('coach cannot read another coach\'s draft', async () => {
      await expect(
        svc.getDraft(coach('coach-A'), 'client-other'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('owner can send into any thread (owner bypass)', async () => {
      const out = await svc.sendMessage(owner(), 'client-other', 'admin nudge');
      expect(out.body).toBe('admin nudge');
      // The persisted row keeps the actual coach as coach_id, not the owner.
      expect(prisma._messages[0].coach_id).toBe('coach-B');
      expect(prisma._messages[0].sender_id).toBe('owner-1');
    });

    it('rejects students at the role layer', async () => {
      await expect(svc.sendMessage(student(), 'client-1', 'no')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('sendMessage', () => {
    it('writes message + activity event + clears draft + pings supabase', async () => {
      // Pre-existing draft
      await svc.saveDraft(coach('coach-A'), 'client-1', 'in progress', undefined);
      expect(prisma._drafts).toHaveLength(1);
      const result = await svc.sendMessage(coach('coach-A'), 'client-1', 'hello there', 'acknowledge');
      expect(result.body).toBe('hello there');
      expect(result.snippetId).toBe('acknowledge');
      expect(prisma._messages).toHaveLength(1);
      // Allow async best-effort side effects to settle.
      await new Promise((r) => setImmediate(r));
      // Activity event recorded with snippet id in payload
      const evt = prisma._events.find((e) => e.type === 'coach.message_sent');
      expect(evt).toBeTruthy();
      expect(evt.payload.snippetId).toBe('acknowledge');
      // Draft cleared after send
      expect(prisma._drafts).toHaveLength(0);
    });

    it('strips an empty snippetId on activity payload', async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'plain', undefined);
      await new Promise((r) => setImmediate(r));
      const evt = prisma._events.find((e) => e.type === 'coach.message_sent');
      expect(evt.payload.snippetId).toBeNull();
    });

    // P2-1 regression: sub-coaches send under the head coach's thread, so
    // senderId !== threadCoachId. The pre-fix logic labeled the response
    // `from: 'owner'` whenever the IDs differed. The fix keys off caller.role
    // so the platform OWNER is the only role that gets the 'owner' label.
    it('sub-coach send (role=coach, id != threadCoach) labels from=coach', async () => {
      // Stand up a sub-coach overlay: caller is coach-Sub, but the
      // sub-coach scope reports coach-A as the head coach and authorizes
      // client-1. The thread row should end up under coach-A.
      const subCoachScope = {
        isSubCoach: jest.fn().mockResolvedValue(true),
        getHeadCoachIdForSubCoach: jest.fn().mockResolvedValue('coach-A'),
        getAuthorizedClientIds: jest.fn().mockResolvedValue(['client-1']),
      } as any;
      const supabaseStub = {
        pingChat: jest.fn().mockResolvedValue(undefined),
      } as any;
      const auditStubLocal = { write: jest.fn().mockResolvedValue(undefined) } as any;
      const svcWithSub = new V1CoachService(
        prisma as any,
        supabaseStub,
        auditStubLocal,
        subCoachScope,
      );

      const out = await svcWithSub.sendMessage(
        { id: 'coach-Sub', role: 'coach' as const },
        'client-1',
        'from sub-coach',
      );

      expect(out.from).toBe('coach');
      expect(out.coachId).toBe('coach-A');
      expect(prisma._messages[0].sender_id).toBe('coach-Sub');
      expect(prisma._messages[0].coach_id).toBe('coach-A');
    });

    it('owner send still labels from=owner', async () => {
      const out = await svc.sendMessage(owner(), 'client-other', 'admin nudge');
      expect(out.from).toBe('owner');
    });

    it('head coach send labels from=coach', async () => {
      const out = await svc.sendMessage(coach('coach-A'), 'client-1', 'hi');
      expect(out.from).toBe('coach');
    });
  });

  describe('saveDraft / getDraft', () => {
    it('upserts on (coachId, clientId) — second save overwrites in place', async () => {
      const a = await svc.saveDraft(coach('coach-A'), 'client-1', 'first', undefined);
      const b = await svc.saveDraft(coach('coach-A'), 'client-1', 'second', 'pullback');
      expect(prisma._drafts).toHaveLength(1);
      expect(b.body).toBe('second');
      expect(b.snippetId).toBe('pullback');
      expect(b.updatedAt.getTime()).toBeGreaterThanOrEqual(a.updatedAt.getTime());
    });

    it('empty body clears the draft and returns cleared:true', async () => {
      await svc.saveDraft(coach('coach-A'), 'client-1', 'something', undefined);
      const cleared = await svc.saveDraft(coach('coach-A'), 'client-1', '   ', undefined);
      expect(cleared.cleared).toBe(true);
      expect(prisma._drafts).toHaveLength(0);
    });

    it('getDraft returns null when nothing is saved', async () => {
      const out = await svc.getDraft(coach('coach-A'), 'client-1');
      expect(out).toBeNull();
    });
  });

  // FX-1141 (Sol B1/B2, 10-23 "Dissapear"): a block either way closes the
  // console chat: no send, no draft words, off the list, opens empty.
  describe.each([
    ['the client blocked the coach', ['client-1', 'coach-A']],
    ['the coach blocked the client', ['coach-A', 'client-1']],
  ] as Array<[string, [string, string]]>)('block: %s', (_label, pair) => {
    it('refuses send and draft, leaves the list, opens empty with no draft; unblock restores', async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'before', undefined);
      await svc.saveDraft(coach('coach-A'), 'client-1', 'draft words', undefined);
      await svc.sendMessage(coach('coach-A'), 'client-2', 'other', undefined);
      prisma._blocks.push(pair);
      await expect(svc.sendMessage(coach('coach-A'), 'client-1', 'after')).rejects.toMatchObject({
        status: 403,
        response: { code: 'messaging.blocked' },
      });
      await expect(svc.saveDraft(coach('coach-A'), 'client-1', 'more', undefined)).rejects.toMatchObject({ status: 403 });
      expect(prisma._messages.map((m) => m.body)).toEqual(['before', 'other']);
      expect((await svc.listThreads(coach('coach-A'))).map((t) => t.clientId)).toEqual(['client-2']);
      const opened = await svc.getThread(coach('coach-A'), 'client-1');
      expect(opened).toMatchObject({ messages: [], draft: null });
      expect(JSON.stringify(opened)).not.toContain('draft words');
      expect(await svc.getDraft(coach('coach-A'), 'client-1')).toBeNull();
      prisma._blocks.length = 0;
      expect((await svc.listThreads(coach('coach-A'))).map((t) => t.clientId).sort()).toEqual(['client-1', 'client-2']);
      expect((await svc.getThread(coach('coach-A'), 'client-1')).draft?.body).toBe('draft words');
    });
  });

  describe('listThreads', () => {
    // LO-1197 B1 (b#1197 R1): MessageActionsService.delete keeps the row (deleted_at set, body and
    // voice cleared). The console chat list must count and preview only what the count rule counts.
    it('LO-1197 B1: a deleted client message adds nothing to unread, is no preview and makes no row', async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'a1', undefined);
      const at = Date.now();
      prisma._messages.push(
        { id: 'mx-live', coach_id: 'coach-A', client_id: 'client-1', sender_id: 'client-1', body: 'live reply',
          created_at: new Date(at + 1000), read_at: null, deleted_at: null },
        { id: 'mx-gone', coach_id: 'coach-A', client_id: 'client-1', sender_id: 'client-1', body: null,
          voice_url: null, created_at: new Date(at + 2000), read_at: null, deleted_at: new Date(at + 3000) },
        { id: 'mx-only', coach_id: 'coach-A', client_id: 'client-2', sender_id: 'client-2', body: null,
          voice_url: null, created_at: new Date(at + 1000), read_at: null, deleted_at: new Date(at + 3000) },
      );
      const { linksFor } = withPictures(svc, { 'client-1': 'https://s.test/c1' });
      const threads = await svc.listThreads(coach('coach-A'));
      const t1 = threads.find((t) => t.clientId === 'client-1')!;
      expect(t1.avatarUrl).toBe('https://s.test/c1');
      expect(linksFor.mock.calls).toEqual([['coach-A', ['client-1']]]);
      expect(t1.unreadCount).toBe(1);
      expect(t1.lastMessage).toBe('live reply');
      expect(threads.map((t) => t.clientId)).toEqual(['client-1']);
    });

    it('returns one row per thread, sorted newest-first, with unread counts', async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'a1', undefined);
      await svc.sendMessage(coach('coach-A'), 'client-2', 'b1', undefined);
      // Manual back-from-client message — bypass send path so the helper can
      // directly insert a row originating from the client.
      prisma._messages.push({
        id: 'mx-1',
        coach_id: 'coach-A',
        client_id: 'client-1',
        sender_id: 'client-1',
        body: 'reply',
        created_at: new Date(Date.now() + 1000),
        read_at: null,
      });
      const threads = await svc.listThreads(coach('coach-A'));
      expect(threads).toHaveLength(2);
      const t1 = threads.find((t) => t.clientId === 'client-1')!;
      expect(t1.lastFrom).toBe('client');
      expect(t1.unreadCount).toBe(1);
      const t2 = threads.find((t) => t.clientId === 'client-2')!;
      expect(t2.unreadCount).toBe(0);
    });

    it("owner 4: a moved client leaves the old coach's list and the thread 404s; nothing is deleted", async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'a1', undefined);
      await svc.sendMessage(coach('coach-A'), 'client-2', 'b1', undefined);
      prisma._users.find((u) => u.id === 'client-1')!.coach_id = 'coach-B'; // the move

      expect((await svc.listThreads(coach('coach-A'))).map((t) => t.clientId)).toEqual(['client-2']);
      await expect(svc.getThread(coach('coach-A'), 'client-1')).rejects.toBeInstanceOf(NotFoundException);
      // The new coach's list is unchanged: the old thread never reaches it; their own does.
      expect(await svc.listThreads(coach('coach-B'))).toEqual([]);
      await svc.sendMessage(coach('coach-B'), 'client-1', 'hello', undefined);
      expect((await svc.listThreads(coach('coach-B'))).map((t) => t.clientId)).toEqual(['client-1']);
      // The client's old thread stays in place (HIST-4a: read-only history).
      expect(prisma._messages.filter((m) => m.coach_id === 'coach-A' && m.client_id === 'client-1')).toHaveLength(1);
    });

    it('a sub-coach still lists only the clients assigned to them, in the head coach threads', async () => {
      await svc.sendMessage(coach('coach-A'), 'client-1', 'a1', undefined);
      await svc.sendMessage(coach('coach-A'), 'client-2', 'b1', undefined);
      Object.defineProperty(svc, 'subCoachScope', {
        value: {
          isSubCoach: async (id: string) => id === 'sub-1',
          getAuthorizedClientIds: async () => ['client-2'],
          getHeadCoachIdForSubCoach: async (id: string) => (id === 'sub-1' ? 'coach-A' : null),
        },
      });
      expect((await svc.listThreads(coach('sub-1'))).map((t) => t.clientId)).toEqual(['client-2']);
    });
  });
});
