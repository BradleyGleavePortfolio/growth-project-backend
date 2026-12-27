import { writeFileSync } from 'fs';
import type { User } from '@prisma/client';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunityPostsRepository } from '../../../src/community/posts/community-posts.repository';
import { CommunityReactionsRepository } from '../../../src/community/reactions/community-reactions.repository';
import { CommunityReactionsService } from '../../../src/community/reactions/community-reactions.service';
import { type AccessRule, type AccessWorld, accessWorld } from '../access/member-content-fixture';

const s = <T>(v: unknown): T => v as T;
const LIKE = '👍', STRONG = '💪', PARTY = '🎉', FIRE = '🔥', LOVE = '❤️', CLAP = '👏';
const out = process.env.LO_OUT;

describe('LO walk 1464', () => {
  let w: AccessWorld;
  let taps: CommunityReactionsService;
  const mk = async () => {
    w = await accessWorld();
    const p = s<never>(w.db);
    taps = new CommunityReactionsService(new CommunityAccessService(p), new CommunityReactionsRepository(p),
      new CommunityMessagesRepository(p), new CommunityPostsRepository(p),
      s({ broadcastCommunityEvent: async () => undefined }), w.safety);
  };
  beforeEach(mk);
  const say = async (u: User, b: string, to?: string) => (await w.messages.send(u, w.cohortId, b, undefined, to)).message;
  const page = async (u: User, q: { before?: string; limit?: string } = {}) => w.messages.list(u, w.cohortId, q);
  const row = async (u: User, id: string) => (await page(u)).messages.find((m) => m.id === id) as any;

  it('the approved chat page: everything drawn under each message is in the answer, client and coach', async () => {
    const [avery, riley, maya, noah, a, b] = ['Avery Cole', 'Riley Brooks', 'Maya Patel', 'Noah Kim', 'P5', 'P6'].map((n) => w.member(n));
    const jordan = w.viewer;
    const q = await say(avery, 'Does anyone have a high-protein breakfast that is not eggs?');
    const o = await say(jordan, 'Overnight oats with Greek yogurt');
    const r = [await say(maya, 'Cottage cheese', q.id), await say(noah, 'Smoked salmon', q.id), await say(w.coach, 'Both good', q.id), await say(jordan, 'Trying it', q.id)];
    const c = await say(w.coach, 'Good call');
    const v = await say(riley, 'Finally got there.');
    for (const u of [jordan, maya, noah]) await taps.react(u, 'message', o.id, LIKE);
    for (const u of [avery, maya, noah, a, b]) await taps.react(u, 'message', c.id, STRONG);
    for (const u of [jordan, a]) await taps.react(u, 'message', c.id, LIKE);
    for (const u of [avery, maya, noah, a, b, w.coach, w.control]) await taps.react(u, 'message', v.id, PARTY);
    for (const u of [avery, a]) await taps.react(u, 'message', r[2].id, LIKE);
    const mine = await page(jordan);
    const get = (l: any, id: string) => { const m = l.messages.find((x: any) => x.id === id); return [m.reactions, m.reply_count, m.last_reply_at]; };
    expect(get(mine, q.id)).toEqual([[], 4, r[3].created_at]);
    expect(get(mine, o.id)).toEqual([[{ emoji: LIKE, count: 3, reacted_by_me: true }], 0, null]);
    expect(get(mine, c.id)).toEqual([[{ emoji: STRONG, count: 5, reacted_by_me: false }, { emoji: LIKE, count: 2, reacted_by_me: true }], 0, null]);
    expect(get(mine, v.id)).toEqual([[{ emoji: PARTY, count: 7, reacted_by_me: false }], 0, null]);
    expect(get(mine, r[2].id)).toEqual([[{ emoji: LIKE, count: 2, reacted_by_me: false }], 0, null]);
    const coach = await page(w.coach);
    expect(get(coach, q.id)).toEqual([[], 4, r[3].created_at]);
    expect(get(coach, v.id)).toEqual([[{ emoji: PARTY, count: 7, reacted_by_me: true }], 0, null]);
    expect(get(coach, c.id)[0].map((x: any) => x.reacted_by_me)).toEqual([false, false]);
    await w.messages.remove(w.coach, o.id);
    if (out) writeFileSync(out, JSON.stringify({ list: await page(jordan), one: await w.messages.getOne(jordan, c.id) }));
  });

  it('a first message on an older page counts replies that stand on the newer one', async () => {
    const q = await say(w.coach, 'Old question');
    for (let i = 0; i < 12; i += 1) await say(w.control, `filler ${i}`);
    const last = await say(w.control, 'late reply', q.id);
    const first = await page(w.viewer, { limit: '10' });
    expect(first.messages.map((m) => m.id)).not.toContain(q.id);
    const second = await page(w.viewer, { limit: '10', before: first.next_before as string });
    const m = second.messages.find((x) => x.id === q.id) as any;
    expect([m.reply_count, m.last_reply_at]).toEqual([1, last.created_at]);
    const quote = first.messages.find((x) => x.id === last.id) as any;
    expect([quote.reply_count, quote.parent.gone]).toEqual([0, false]);
  });

  it('voice and photo replies count like text; taking the last reaction back leaves []; one person two signs', async () => {
    const q = await say(w.coach, 'Show me');
    const base = { workspace_id: w.wsId, cohort_id: w.cohortId, scope: 'cohort', sender_id: w.control.id, parent_message_id: q.id, plan_context_type: null, deleted_at: null, body: null, updated_at: new Date('2026-09-02T00:00:00Z') };
    w.db.seed('communityMessage', { ...base, kind: 'voice', created_at: new Date('2026-09-02T00:00:00Z') });
    w.db.seed('communityMessage', { ...base, kind: 'image', body: '', created_at: new Date('2026-09-03T00:00:00Z') });
    expect((await w.messages.getOne(w.viewer, q.id)).message).toMatchObject({ reply_count: 2, last_reply_at: '2026-09-03T00:00:00.000Z' });
    await taps.react(w.viewer, 'message', q.id, LIKE);
    await taps.react(w.viewer, 'message', q.id, LIKE);
    const two = await taps.react(w.viewer, 'message', q.id, FIRE);
    expect((await w.messages.getOne(w.viewer, q.id)).message.reactions).toEqual(two.reactions);
    expect(two.reactions.map((r) => r.count)).toEqual([1, 1]);
    await taps.unreact(w.viewer, 'message', q.id, LIKE);
    const none = await taps.unreact(w.viewer, 'message', q.id, FIRE);
    expect(none.reactions).toEqual([]);
    expect((await row(w.viewer, q.id)).reactions).toEqual([]);
  });

  it('who left only the space still counts, in the tap and on the page alike', async () => {
    const gone = w.member('Left Space');
    const q = await say(w.coach, 'Hello');
    await taps.react(gone, 'message', q.id, LIKE);
    const rep = await say(gone, 'Bye', q.id);
    w.db.seed('communitySpaceRead', { user_id: gone.id, cohort_id: w.cohortId, left_at: new Date() });
    const tap = await taps.react(w.viewer, 'message', q.id, LIKE);
    expect(tap.reactions[0].count).toBe(2);
    expect(await row(w.viewer, q.id)).toMatchObject({ reactions: tap.reactions, reply_count: 1 });
    expect((await page(w.viewer)).messages.map((m) => m.id)).toContain(rep.id);
  });

  it('chance worlds: for every reader and message the page = by id = the tap, and reply_count = the live replies that reader sees', async () => {
    let seed = 1464; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let checks = 0;
    for (let world = 0; world < 25; world += 1) {
      await mk();
      const people = [w.coach, w.viewer, w.control, ...['A', 'B', 'C', 'D', 'E'].map((n) => w.member(n))];
      const sent: any[] = [];
      for (let i = 0; i < 30; i += 1) {
        const roots = sent.filter((m) => !m.parent_message_id);
        sent.push(await say(people[rnd(people.length)], `m${i}`, roots.length && rnd(3) ? (rnd(2) ? sent[rnd(sent.length)] : roots[rnd(roots.length)]).id : undefined));
      }
      for (let i = 0; i < 70; i += 1) await taps.react(people[rnd(people.length)], 'message', sent[rnd(sent.length)].id, [LIKE, STRONG, LOVE, CLAP][rnd(4)]);
      for (let i = 0; i < 10; i += 1) await taps.unreact(people[rnd(people.length)], 'message', sent[rnd(sent.length)].id, LIKE);
      for (let i = 0; i < 6; i += 1) { const m = sent[rnd(sent.length)]; await w.messages.remove(rnd(2) ? w.coach : people.find((p) => p.id === m.sender_user_id) as User, m.id).catch(() => undefined); }
      const hidden = people.slice(3);
      await w.apply((['blocked by the viewer', 'has blocked the viewer'] as AccessRule[])[rnd(2)], hidden[0]);
      await w.apply('banned from the community', hidden[1]);
      await w.apply('departed (moved to another coach)', hidden[2]);
      await w.safety.block(hidden[3], w.control.id);
      for (const reader of [w.coach, w.viewer, w.control, hidden[3], hidden[4]]) {
        const all = (await page(reader)).messages as any[];
        for (const m of all) {
          checks += 1;
          const one = (await w.messages.getOne(reader, m.id)).message as any;
          expect([one.reactions, one.reply_count, one.last_reply_at]).toEqual([m.reactions, m.reply_count, m.last_reply_at]);
          const live = m.deleted || m.parent_message_id ? [] : all.filter((x) => x.parent_message_id === m.id && !x.deleted);
          expect(m.reply_count).toBe(live.length);
          expect(m.last_reply_at).toBe(live.length ? live.map((x) => x.created_at).sort().pop() : null);
          if (m.deleted) { expect(m.reactions).toEqual([]); continue; }
          // The tap's answer after a sign nobody uses is put on and taken off again.
          await taps.react(reader, 'message', m.id, FIRE);
          expect((await taps.unreact(reader, 'message', m.id, FIRE)).reactions).toEqual(m.reactions);
        }
      }
    }
    expect(checks).toBeGreaterThan(1500);
  }, 120000);
});
