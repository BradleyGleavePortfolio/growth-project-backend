// @ts-nocheck
// LO round 1, #1374: the coach's first week with an assistant, on a real database. Every name and word is made up.
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { CoachAIExecutionController } from '../src/ai/coach/coach-ai-execution.controller';
import { AiApprovalService as Head } from '../src/ai/gateway/ai-approval.service';
import { AiGatewayController } from '../src/ai/gateway/ai-gateway.controller';
import { AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import { AiRedactionService } from '../src/ai/gateway/ai-redaction.service';
import { CapabilityMaterializerRegistry } from '../src/ai/gateway/materialisers/capability-materialiser.registry';
import { CoachMessageMaterializer } from '../src/ai/gateway/materialisers/coach-message.materialiser';
import { CoachWearableMessageMaterializer } from '../src/ai/gateway/materialisers/coach-wearable-message.materialiser';
import { PrivateContextService } from '../src/ai/gateway/private-context.service';
import { AiProviderRegistry } from '../src/ai/gateway/providers/provider-registry';
import { StubProviderAdapter } from '../src/ai/gateway/providers/stub-provider.adapter';
import { ROMAN_MESSAGE_SOURCE } from '../src/ai/gateway/roman-message-draft';
import { AuditService } from '../src/audit/audit.service';
import { MessagesSafetyService } from '../src/messages-safety/messages-safety.service';
import { MessagingService } from '../src/messaging/messaging.service';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { WearableInsightsController } from '../src/wearables/insights/wearable-insights.controller';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';
import { ls1197Database } from './ls-1197-live-fixture';

const { AiApprovalService: Base } = require('../src/ai/gateway/lo1374-base');
const REPLY = 'draft.coach_message';
const ROMAN = 'Thanks for checking in. What helped you make time this week?';

let shared;
afterAll(async () => { await (await shared)?.stop(); });

describe.each([['before', Base], ['after', Head]])('%s the change', (when, Approvals) => {
  const after = when === 'after';
  let prisma, api, typedApi, wearableApi, messaging, gateway, pushes, share, failNextSend, slow, day = 0;
  const coach = randomUUID(), assistant = randomUUID(), otherHead = randomUUID(), owner = randomUUID();
  const client = randomUUID(), ownClient = randomUUID(), otherClient = randomUUID();
  const req = (id, role = 'coach') => ({ user: { id, role, coach_id: null }, headers: {} });
  const row = (id) => prisma.aiActionDraft.findUniqueOrThrow({ where: { id } });
  const thread = () => prisma.coachMessage.findMany({ orderBy: { created_at: 'asc' } });
  const bodies = async () => (await thread()).map((m) => m.body);
  const person = (id, role, coach_id = null) => prisma.user.create({ data: { id, role, coach_id, name: 'Sample Person', email: `${id}@example.test`, supabase_id: randomUUID() } });
  const seat = (head = coach, sub = assistant, archived_at = null) => prisma.teamSubCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: sub, archived_at } });
  const checkIn = (subject = client) => prisma.checkIn.create({ data: { user_id: subject, notes: 'Busy week, but I made time.', soreness: 3, date: new Date(Date.UTC(2026, 0, 1 + day++)) } });
  const ask = async (who = coach, subject = client, c = null) => {
    const ci = c ?? (await checkIn(subject));
    const out = await api.invoke(req(who), { capability: REPLY, subject_user_id: subject, message: '', check_in_id: ci.id });
    return { id: String(out.approval.draft_id), ci, out };
  };
  const note = async () => String((await api.invoke(req(coach), { capability: REPLY, subject_user_id: client, message: 'Write a short hello.' })).approval.draft_id);
  const decide = (id, decision, body, as = req(coach)) => api.decide(as, id, { decision, ...(body === undefined ? {} : { payload: typeof body === 'string' ? { body } : body }) });
  const why = async (call) => {
    const e = await call.then((v) => ({ ok: v }), (x) => x);
    if (e.ok) return 'ok';
    if (!(e instanceof HttpException)) throw e;
    const r = e.getResponse();
    return `${e.getStatus()} ${typeof r === 'object' ? r.code ?? r.error ?? r.message : r}`.trim();
  };
  const quiet = async () => undefined;

  beforeAll(async () => {
    prisma = (await (shared ??= ls1197Database())).prisma;
    const db = prisma;
    for (const id of [coach, otherHead]) await person(id, 'coach');
    await person(assistant, 'coach', coach); // a real assistant's row points at the head coach
    await person(owner, 'owner');
    await person(client, 'student', coach);
    await person(ownClient, 'student', assistant);
    await person(otherClient, 'student', otherHead);
    pushes = [];
    share = true;
    messaging = new MessagingService(db, { pingChat: quiet }, { capture: () => undefined }, { emit: () => undefined },
      { emit: async (...a) => { pushes.push(a); }, emitMessageReceived: async (...a) => { pushes.push(a); } }, { write: quiet }, { invalidateForUser: () => undefined },
      new MessagesSafetyService(db, new AuditService(db), { capture: () => undefined }), new SubCoachScopeService(db));
    const real = messaging.sendAsCoach.bind(messaging);
    messaging.sendAsCoach = async (...a) => {
      if (slow) await new Promise((r) => setTimeout(r, slow));
      if (failNextSend) { failNextSend = false; throw new Error('the line dropped'); }
      return real(...a);
    };
    const shares = {
      coachCanAccess: async () => share,
      grantedScopesByClient: async (_c, ids, scopes) => new Map(ids.map((id) => [id, new Set(share ? scopes : [])])),
    };
    const approvals = new Approvals(db, new AuditService(db), new CapabilityMaterializerRegistry([
      new CoachMessageMaterializer(db, messaging), new CoachWearableMessageMaterializer(db, messaging)]), shares);
    const model = { name: 'anthropic', complete: async () => ({ text: ROMAN, provider: 'anthropic', model: 'fixture', enabled: true }) };
    const live = { enabled: true, provider: 'anthropic', capabilityAllowed: true, requireApproval: true };
    gateway = new AiGatewayService(db, { resolve: () => live }, new AiRedactionService(), new AiProviderRegistry(new StubProviderAdapter(), model), grantAllEgress());
    api = new AiGatewayController(gateway, approvals, new PrivateContextService(db, shares));
    typedApi = new CoachAIExecutionController(gateway);
    wearableApi = new WearableInsightsController({ assertCoachOwnsClient: quiet, romanSuggestion: async () => ROMAN }, approvals, db);
  }, 240000);

  beforeEach(() => { pushes.length = 0; share = true; failNextSend = false; slow = 0; });
  afterEach(async () => {
    for (const t of ['coachMessage', 'aiRequestAudit', 'aiActionDraft', 'auditLog', 'checkIn', 'teamSubCoachAssignment', 'subCoachAssignment', 'userBlock']) await prisma[t].deleteMany({});
  });

  if (!after) {
    it('the dead end as it is in production: nobody in the team can answer, and the draft stays', async () => {
      await seat();
      const { id } = await ask();
      expect(await why(decide(id, 'approved'))).toContain('403');
      expect(await why(decide(id, 'rejected'))).toContain('403');
      expect(await why(api.reportDraft(req(coach), id, { reason: 'other' }))).toContain('404');
      expect(await why(decide(id, 'approved', undefined, req(assistant)))).toContain('403');
      expect(await bodies()).toEqual([]);
    });
  }

  if (after) {
    it('the reply was written while the coach was alone; the assistant joins; the coach sends it', async () => {
      const { id } = await ask();
      await seat();
      expect((await decide(id, 'approved')).status).toBe('approved');
      expect(await bodies()).toEqual([ROMAN]);
    });

    it('what the client gets: one message in the chat, from the coach, with the mark, and one push', async () => {
      await seat();
      const { id } = await ask();
      await decide(id, 'approved');
      const seen = await messaging.listThreadForClient(client, { limit: 50 });
      expect(seen.map((m) => [m.body, m.sender_id, m.coach_id, m.ai_draft_id])).toEqual([[ROMAN, coach, coach, id]]);
      const own = await messaging.listThreadForCoach(coach, client, { limit: 50 });
      expect(own).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 200));
      expect(pushes).toHaveLength(1);
      expect(await why(decide(id, 'approved'))).toMatch(/403/);
      const again = await decide(id, 'approved').catch((e) => e);
      expect(again.message).toBe('Draft already approved'); // the phone reads this as sent
      expect(await bodies()).toEqual([ROMAN]);
    });

    it('two taps on Send at once: one message', async () => {
      await seat();
      const { id } = await ask();
      slow = 150;
      const out = await Promise.all([why(decide(id, 'approved')), why(decide(id, 'approved')), why(decide(id, 'approved'))]);
      expect(out.filter((o) => o === 'ok')).toHaveLength(1);
      expect(await bodies()).toEqual([ROMAN]);
      expect((await row(id)).status).toBe('approved');
      console.log('LO two taps', out);
    });

    it('Send and Edit and Send at once from two phones: one message, and the row holds what was sent', async () => {
      await seat();
      const { id } = await ask();
      slow = 150;
      await Promise.all([why(decide(id, 'approved')), why(decide(id, 'approved', 'My own words.'))]);
      const got = await bodies();
      expect(got).toHaveLength(1);
      expect((await row(id)).payload.body).toBe(got[0]);
    });

    it('Send and Not now at once: never turned down and sent', async () => {
      for (let i = 0; i < 6; i++) {
        if (i === 0) await seat();
        const { id } = await ask();
        slow = i % 2 ? 60 : 0;
        const out = await Promise.all([why(decide(id, 'approved')), why(decide(id, 'rejected'))]);
        const r = await row(id);
        const n = await prisma.coachMessage.count({ where: { ai_draft_id: id } });
        expect([r.status, n]).toEqual(r.status === 'approved' ? ['approved', 1] : ['rejected', 0]);
        if (i === 0) console.log('LO send against not now', out);
      }
    });

    it('the send fails: the reply waits with the words Roman wrote, and a second Send goes once', async () => {
      await seat();
      const { id } = await ask();
      failNextSend = true;
      expect(await why(decide(id, 'approved', 'My own words.'))).toContain('500');
      expect(await row(id)).toMatchObject({ status: 'pending', materialised_at: null, payload: { body: ROMAN } });
      expect(await bodies()).toEqual([]);
      await decide(id, 'approved', 'My own words.');
      expect(await bodies()).toEqual(['My own words.']);
      const r = await row(id);
      expect([r.decided_by_id, r.decision_note, r.requester_id]).toEqual([coach, 'Coach edited body before approve', coach]);
    });

    it('Not now, then Send: nothing goes', async () => {
      await seat();
      const { id } = await ask();
      await decide(id, 'rejected');
      expect((await decide(id, 'approved').catch((e) => e)).message).toBe('Draft already rejected');
      expect(await bodies()).toEqual([]);
    });

    it('the check-in changed, was deleted, or is no longer shared: the reply is withheld, as without an assistant', async () => {
      await seat();
      const a = await ask();
      await prisma.checkIn.update({ where: { id: a.ci.id }, data: { notes: 'A different week.' } });
      const b = await ask();
      await prisma.checkIn.delete({ where: { id: b.ci.id } });
      for (const id of [a.id, b.id]) {
        expect(await why(decide(id, 'approved'))).toContain('404');
        expect(await why(api.reportDraft(req(coach), id, { reason: 'other' }))).toContain('404');
      }
      const c = await ask();
      share = false;
      expect(await why(decide(c.id, 'approved'))).toContain('404');
      expect(await why(decide(c.id, 'rejected'))).toContain('404');
      share = true;
      expect((await decide(c.id, 'approved')).status).toBe('approved');
      expect(await bodies()).toEqual([ROMAN]);
    });

    it.each([['the client blocked the coach', () => [client, coach]], ['the coach blocked the client', () => [coach, client]]])('%s after Roman wrote: refused and nothing goes', async (_l, pair) => {
      await seat();
      const { id } = await ask();
      const [blocker_id, blocked_id] = pair();
      await prisma.userBlock.create({ data: { blocker_id, blocked_id } });
      const out = await why(decide(id, 'approved'));
      expect(out).toMatch(/^403|^404/);
      expect(await bodies()).toEqual([]);
      expect((await row(id)).status).toBe('pending');
      expect(await api.listDrafts(req(coach))).toEqual([]);
      console.log('LO block', out);
    });

    it('a note from Home cannot be edited on the way out (as without an assistant)', async () => {
      await seat();
      const id = await note();
      expect(await why(decide(id, 'approved', 'My own words.'))).toBe('400 PAYLOAD_EDIT_UNSUPPORTED');
      expect(await bodies()).toEqual([]);
      expect((await decide(id, 'approved')).status).toBe('approved');
    });

    it.each([
      ['another client in the edit', { body: 'Hello', clientId: 'x' }], ['no words', { body: '   ' }],
      ['too long', { body: 'a'.repeat(4001) }], ['no body', {}], ['a list', []], ['null', null],
    ])('an edit with %s is refused and the reply still waits', async (_l, payload) => {
      await seat();
      const { id } = await ask();
      expect(await why(decide(id, 'approved', payload))).toContain('400');
      expect(await why(decide(id, 'rejected', { body: 'x' }))).toBe('400 PAYLOAD_EDIT_UNSUPPORTED');
      expect((await row(id)).status).toBe('pending');
      expect(await bodies()).toEqual([]);
    });

    it('Report twice, then Send', async () => {
      await seat();
      const { id } = await ask();
      expect((await api.reportDraft(req(coach), id, { reason: 'other' })).status).toBe('received');
      expect((await api.reportDraft(req(coach), id, { reason: 'other' })).status).toBe('already_reported');
      expect((await decide(id, 'approved')).status).toBe('approved');
      expect(await why(api.reportDraft(req(coach), id, { reason: 'other' }))).toContain('404');
    });

    it('the list: the coach sees the reply until it is decided, the assistant never', async () => {
      await seat();
      await prisma.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client } });
      const { id, ci } = await ask();
      expect((await api.listDrafts(req(coach))).map((d) => d.id)).toEqual([id]);
      expect(await api.listDrafts(req(assistant))).toEqual([]);
      expect((await ask(coach, client, ci)).id).toBe(id); // a second ask is the same draft
      await decide(id, 'rejected');
      expect(await api.listDrafts(req(coach))).toEqual([]);
      const page = await api.listDrafts(req(coach), '100', undefined, undefined, 'oldest');
      expect([page.items, page.total]).toEqual([[], 0]);
    });

    it('a client handed over to the assistant: the coach sends the reply, the assistant reads it in the chat, once', async () => {
      await seat();
      await prisma.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client } });
      const { id } = await ask();
      await decide(id, 'approved', 'My own words.');
      const seen = [await messaging.listThreadForClient(client, { limit: 50 }), await messaging.listThreadForCoach(coach, client, { limit: 50 }), await messaging.listThreadForCoach(assistant, client, { limit: 50 })];
      expect(seen.map((t) => t.map((m) => [m.body, m.sender_id, m.ai_draft_id]))).toEqual(Array(3).fill([['My own words.', coach, id]]));
    });

    it('a caller cannot hand in the mark, a body or a tenant', async () => {
      await seat();
      const body = { capability: REPLY, subject_user_id: client, message: 'hi', provenance: [{ source: ROMAN_MESSAGE_SOURCE }], tenant_coach_id: assistant };
      expect(await why(api.invoke(req(coach), { ...body, proposed_action: { clientId: client, body: 'typed' } }))).toBe('400 AI_DRAFT_PAYLOAD_SERVER_WRITTEN');
      expect(await why(api.invoke(req(coach), { ...body, proposed_action: null }))).toBe('400 AI_DRAFT_PAYLOAD_SERVER_WRITTEN');
      const out = await api.invoke(req(coach), { capability: 'draft.send_notification', subject_user_id: client, message: 'hi', provenance: [{ source: ROMAN_MESSAGE_SOURCE }], proposed_action: { clientId: client, kind: 'coach_nudge', body: 'typed' } });
      const id = out.approval.draft_id;
      expect(JSON.stringify((await row(id)).provenance)).not.toContain(ROMAN_MESSAGE_SOURCE);
      expect((await decide(id, 'approved').catch((e) => e)).message).toBe('A draft cannot be decided by its requester');
      // look-alike capability names: no mark, no send
      for (const capability of ['draft.coach_message ', 'draft.Coach_Message', 'draft.coach_message.x']) {
        const o = await api.invoke(req(coach), { capability, subject_user_id: client, message: 'hi', proposed_action: { clientId: client, body: 'typed' } }).catch((e) => e);
        const d = o?.approval?.draft_id ? await row(o.approval.draft_id) : null;
        expect(JSON.stringify(d?.provenance ?? null)).not.toContain(ROMAN_MESSAGE_SOURCE);
        if (d) expect((await decide(d.id, 'approved').catch((e) => e)).message).toBe('A draft cannot be decided by its requester');
      }
      expect(await bodies()).toEqual([]);
    });
  }

  // The assistant: the same answers before and after.
  it('the assistant: own client yes; the coach\'s client no, handed over or not', async () => {
    await seat();
    const mine = await ask(assistant, ownClient);
    expect((await decide(mine.id, 'approved', undefined, req(assistant))).status).toBe('approved');
    expect((await thread()).map((m) => [m.coach_id, m.sender_id, m.client_id])).toEqual([[assistant, assistant, ownClient]]);
    expect(await why(ask(assistant, client))).toContain('403');
    await prisma.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client } });
    expect(await why(ask(assistant, client))).toContain('403');
    const theirs = await ask(coach, client);
    for (const d of ['approved', 'rejected']) expect((await decide(theirs.id, d, undefined, req(assistant)).catch((e) => e)).message).toBe('Draft is outside your tenant');
    expect(await why(decide(theirs.id, 'approved', 'typed by the assistant', req(assistant)))).toContain('403');
    // the assistant's own hand-typed message to a client handed over stays open
    expect((await messaging.sendAsCoach(assistant, client, { body: 'Hi from me.' })).sender_id).toBe(assistant);
  });

  it('a coach who is an assistant in another team decides own drafts', async () => {
    await seat(otherHead, coach);
    const { id } = await ask();
    expect((await decide(id, 'approved')).status).toBe('approved');
  });

  it('an owner account: may turn down a reply to a check-in, may not send it', async () => {
    await seat();
    const { id } = await ask();
    expect(await why(decide(id, 'approved', undefined, req(owner, 'owner')))).toContain('403');
    expect((await decide(id, 'rejected', undefined, req(owner, 'owner'))).status).toBe('rejected');
  });

  it('the wearables road: approve, edit and reject, one call each, no draft left waiting', async () => {
    await seat();
    for (const [action, text] of [['approve', ROMAN], ['edit', 'Typed.'], ['reject', ROMAN]]) {
      const out = await wearableApi.approveInsight(req(coach), { client_id: client, bucket: 'SLEEP_RECOVERY', draft_body: text, action });
      expect(await row(out.draft_id)).toMatchObject({ requester_id: null, status: action === 'reject' ? 'rejected' : 'approved' });
    }
    expect(await bodies()).toEqual([ROMAN, 'Typed.']);
    expect(await prisma.aiActionDraft.count({ where: { status: 'pending' } })).toBe(0);
  });

  // The PLAN's table, through the real gateway: who may decide, alone and with an assistant.
  it('the table of every kind of draft', async () => {
    const plan = randomUUID();
    const add = [{ kind: 'add_exercise', client_ref: 'ai-1', exercise_external_id: 'seed:pull-002', sets: 3, reps_or_duration_seconds: 10, rest_seconds: 90 }];
    const create = { capability: 'draft.create_workout_plan', target_client_id: client, diff: add };
    const edit = { capability: 'draft.edit_workout_plan', target_plan_id: plan, base_revision_index: 0, diff: add };
    const kinds = [
      ['draft.coach_message', 'Roman', {}],
      ['draft.create_workout_plan', 'model', { resolveProposedAction: async () => create }],
      ['draft.edit_workout_plan', 'model', { resolveProposedAction: async () => edit }],
      ['draft.create_workout_plan', 'typed', { proposedActionPayload: create }],
      ['draft.edit_workout_plan', 'typed', { proposedActionPayload: edit }],
      ['draft.assign_workout', 'typed', { proposedActionPayload: { workoutPlanId: plan, clientId: client, scheduledFor: '2026-12-24T10:00:00Z' } }],
      ['draft.assign_meal_plan', 'typed', { proposedActionPayload: { dailyMealPlanId: plan, clientId: client, startsOn: '2026-12-24' } }],
      ['draft.send_notification', 'typed', { proposedActionPayload: { clientId: client, kind: 'coach_nudge', body: 'typed' } }],
      ...['draft.meal_plan_change', 'draft.client_facing_claim', 'flag.escalation'].flatMap((c) => [[c, 'reply', {}], [c, 'typed', { proposedActionPayload: { note: 'typed' } }]]),
    ];
    const table = {};
    for (const team of [0, 1]) {
      if (team) await seat();
      for (const [capability, who, extra] of kinds) {
        const made = await gateway.invoke({ capability, requester: { id: coach, role: 'coach' }, subjectUserId: client, tenantCoachId: coach, userMessage: 'x', systemPrompt: 'x', ...extra });
        const key = `${capability} / ${who}`;
        (table[key] ??= []).push((await why(decide(made.approvalDraftId, 'rejected'))) === 'ok' ? 'coach' : 'nobody');
      }
    }
    console.log(`LO table ${when}\n${Object.entries(table).map(([k, v]) => `${k}: ${v.join(' | ')}`).join('\n')}`);
    const open = ['draft.coach_message / Roman', 'draft.create_workout_plan / model', 'draft.edit_workout_plan / model', 'draft.meal_plan_change / reply', 'draft.client_facing_claim / reply', 'flag.escalation / reply'];
    for (const [k, v] of Object.entries(table)) expect([k, v]).toEqual([k, ['coach', open.includes(k) && (after || k !== open[0]) ? 'coach' : 'nobody']]);
  });
});
