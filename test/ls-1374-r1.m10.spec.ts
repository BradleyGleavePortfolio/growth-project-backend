// @ts-nocheck
jest.mock('../src/ai/gateway/ai-approval.service', () => jest.requireActual('../src/ai/gateway/ai-approval.service.m10'));
/** Review probe, round 1 of growth-project-backend#1374. Real config, gateway, approvals, materialisers, messaging, safety on real PostgreSQL. */
import { randomUUID } from 'crypto';
import { CoachAIExecutionController } from '../src/ai/coach/coach-ai-execution.controller';
import { AiApprovalService } from '../src/ai/gateway/ai-approval.service';
import { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import { AiGatewayController } from '../src/ai/gateway/ai-gateway.controller';
import { AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import { AiRedactionService } from '../src/ai/gateway/ai-redaction.service';
import { CapabilityMaterializerRegistry } from '../src/ai/gateway/materialisers/capability-materialiser.registry';
import { CoachMessageMaterializer } from '../src/ai/gateway/materialisers/coach-message.materialiser';
import { CoachWearableMessageMaterializer } from '../src/ai/gateway/materialisers/coach-wearable-message.materialiser';
import { PrivateContextService } from '../src/ai/gateway/private-context.service';
import { AiProviderRegistry } from '../src/ai/gateway/providers/provider-registry';
import { StubProviderAdapter } from '../src/ai/gateway/providers/stub-provider.adapter';
import { AuditService } from '../src/audit/audit.service';
import { deleteDraftsLeftByMove } from '../src/coach/moved-client-drafts';
import { MessagingService } from '../src/messaging/messaging.service';
import { MessagesSafetyService } from '../src/messages-safety/messages-safety.service';
import { WearableInsightsController } from '../src/wearables/insights/wearable-insights.controller';
import { WearableInsightsService } from '../src/wearables/insights/wearable-insights.service';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';
import { ls1197Database } from './ls-1197-live-fixture';

const REPLY = 'draft.coach_message';
const ROMAN = 'Thanks for checking in. What helped you make time this week?';
const TYPED = 'Two sessions left this week. You have this.';
const MARK = { source: 'roman_message_text', count: 1 };
const RULE = [403, 'A draft cannot be decided by its requester'];
const OUTSIDE = [403, 'Draft is outside your tenant'];
const GONE = [404, 'AI draft not found'];
const ENV = { AI_GATEWAY_ENABLED: 'true', AI_GATEWAY_PROVIDER: 'anthropic', AI_GATEWAY_CAPABILITIES: '*', ANTHROPIC_API_KEY: 'x', FEATURE_MWB_AI_LIVE_CREATE: 'true' };

describe('[m10] LS #1374 r1', () => {
  let fx; let db; let gateway; let approvals; let api; let typedApi; let wearApi; let messaging;
  let day = 0; let shared = true; let suggestion: string | null = ROMAN; let calls = 0; let push: any[] = []; let gate: null | (() => Promise<void>) = null;
  let model: () => Promise<any>;
  const fine = async () => ({ text: ROMAN, provider: 'anthropic', model: 'fixture', enabled: true });
  const [coach, assistant, otherCoach, owner, client, client2, otherClient] = Array.from({ length: 7 }, () => randomUUID());
  const req = (id: string, role = 'coach') => ({ user: { id, role, coach_id: null }, headers: {} });
  const row = (id: string) => db.aiActionDraft.findUnique({ where: { id } });
  const sent = async () => (await db.coachMessage.findMany({ orderBy: { created_at: 'asc' } })).map((m) => [m.client_id, m.body, m.ai_draft_id]);
  const person = (id, role, coach_id = null) => db.user.create({ data: { id, role, coach_id, name: 'Sample Person', email: `${id}@example.test`, supabase_id: randomUUID() } });
  const seat = (archived_at = null) => db.teamSubCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, archived_at } });
  const code = async (p) => p.then((v) => ['ok', v?.status ?? v?.approval?.draft_id ?? null], (e) => (typeof e.getStatus === 'function' ? [e.getStatus(), e.message] : ['raw', String(e?.message ?? e)]));
  const decide = (id, decision, as = req(coach), payload?) => api.decide(as, id, { decision, ...(payload === undefined ? {} : { payload }) });
  const checkIn = (who = client) => db.checkIn.create({ data: { user_id: who, notes: 'Busy week, but I made time.', soreness: 3, date: new Date(Date.UTC(2026, 0, 1 + day++)) } });
  const reply = async (as = req(coach), who = client) => (await api.invoke(as, { capability: REPLY, subject_user_id: who, message: '', check_in_id: (await checkIn(who)).id })).approval.draft_id;
  const note = async (as = req(coach), extra = {}) => (await api.invoke(as, { capability: REPLY, subject_user_id: client, message: 'Write a short hello.', ...extra })).approval.draft_id;
  const byHand = async (over = {}) => (await db.aiActionDraft.create({ data: { capability: REPLY, status: 'pending', requester_id: coach, tenant_coach_id: coach, subject_user_id: client, payload: { clientId: client, body: ROMAN }, rationale: ROMAN, redacted_inputs: {}, provenance: [MARK], expires_at: new Date(Date.now() + 86400000), ...over } })).id;

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    fx = await ls1197Database(); db = fx.db;
    for (const id of [coach, assistant, otherCoach]) await person(id, 'coach');
    await person(owner, 'owner');
    await person(client, 'student', coach); await person(client2, 'student', coach); await person(otherClient, 'student', otherCoach);
    const quiet = async () => undefined;
    const audit = new AuditService(db);
    messaging = new MessagingService(db, { pingChat: quiet } as any, { capture: quiet } as any, { emit: quiet } as any, { emit: async (...a) => { push.push(a); } } as any, audit, { invalidateForUser: quiet } as any, new MessagesSafetyService(db, audit, { capture: quiet } as any));
    const shares = { coachCanAccess: async () => shared, grantedScopesByClient: async (_c, ids, scopes) => { if (gate) await gate(); return new Map(ids.map((id) => [id, new Set(shared ? scopes : [])])); } };
    approvals = new AiApprovalService(db, audit, new CapabilityMaterializerRegistry([new CoachMessageMaterializer(db, messaging), new CoachWearableMessageMaterializer(db, messaging)]), shares as any);
    gateway = new AiGatewayService(db, new AiGatewayConfig(), new AiRedactionService(), new AiProviderRegistry(new StubProviderAdapter(), { name: 'anthropic', complete: async () => { calls += 1; return model(); } } as any), grantAllEgress());
    api = new AiGatewayController(gateway, approvals, new PrivateContextService(db, shares as any));
    typedApi = new CoachAIExecutionController(gateway);
    const realOwn = WearableInsightsService.prototype.assertCoachOwnsClient;
    wearApi = new WearableInsightsController({ assertCoachOwnsClient: (...a) => realOwn.apply({ prisma: db }, a), romanSuggestion: async () => suggestion } as any, approvals, db);
  }, 240_000);
  beforeEach(() => { model = fine; shared = true; suggestion = ROMAN; calls = 0; push = []; gate = null; });
  afterEach(async () => {
    for (const t of ['coachMessage', 'aiRequestAudit', 'aiActionDraft', 'auditLog', 'checkIn', 'teamSubCoachAssignment', 'subCoachAssignment', 'userBlock']) await db[t].deleteMany({});
    await db.user.updateMany({ where: { id: { in: [client, client2] } }, data: { coach_id: coach } });
    await db.user.updateMany({ where: { id: coach }, data: { role: 'coach', deleted_at: null, archived_at: null } });
  });
  afterAll(async () => { for (const k of Object.keys(ENV)) delete process.env[k]; await fx?.stop(); });

  // ---- 1. every kind of draft, 0 and 1 seat, through the real routes
  const plan = () => ({ capability: 'draft.create_workout_plan', target_client_id: client, diff: [{ kind: 'add_exercise', client_ref: 'a1', exercise_external_id: 'ex_1', sets: 3, reps_or_duration_seconds: 10 }] });
  const invoke = (capability, extra = {}, as = req(coach)) => api.invoke(as, { capability, subject_user_id: client, message: 'Please write it.', ...extra }).then((o) => o.approval.draft_id);
  const KINDS: Array<[string, () => Promise<string>, boolean]> = [
    ['reply to a check-in', () => reply(), true],
    ['note without a check-in', () => note(), true],
    ['workout builder, model diff', () => gateway.invoke({ capability: 'draft.create_workout_plan', requester: { id: coach, role: 'coach' }, subjectUserId: client, tenantCoachId: coach, userMessage: 'x', systemPrompt: 'x', resolveProposedAction: async () => plan() }).then((r) => r.approvalDraftId), true],
    ['workout builder, typed payload', () => invoke('draft.create_workout_plan', { proposed_action: plan() }), false],
    ['assign workout', () => typedApi.draftAssignWorkout(req(coach), { workoutPlanId: randomUUID(), clientId: client, scheduledFor: new Date().toISOString(), prompt: 'x' }).then((o) => o.approval.draft_id), false],
    ['assign meal plan', () => typedApi.draftAssignMealPlan(req(coach), { dailyMealPlanId: randomUUID(), clientId: client, startsOn: '2026-12-24', prompt: 'x' }).then((o) => o.approval.draft_id), false],
    ['notification', () => typedApi.draftSendNotification(req(coach), { clientId: client, kind: 'coach_nudge', body: TYPED, prompt: 'x' }).then((o) => o.approval.draft_id), false],
    ['notification, body and rationale the same words', () => typedApi.draftSendNotification(req(coach), { clientId: client, kind: 'coach_nudge', body: ROMAN, prompt: 'x' }).then((o) => o.approval.draft_id), false],
    ['meal plan change, model reply', () => invoke('draft.meal_plan_change'), true],
    ['client facing claim, model reply', () => invoke('draft.client_facing_claim'), true],
    ['escalation, model reply', () => invoke('flag.escalation'), true],
    ['client facing claim, typed', () => invoke('draft.client_facing_claim', { proposed_action: { reply: TYPED } }), false],
    ['client facing claim, typed in the message shape', () => invoke('draft.client_facing_claim', { proposed_action: { clientId: client, body: TYPED } }), false],
    ['meal plan change, typed', () => invoke('draft.meal_plan_change', { proposed_action: { clientId: client, body: ROMAN } }), false],
  ];
  it.each(KINDS)('%s: decided by the coach alone, and with a seat only as the table says', async (_l, make, withSeat) => {
    const a = await make();
    expect((await row(a)).requester_id).toBe(coach);
    expect(await code(decide(a, 'rejected'))).toEqual(['ok', 'rejected']);
    await seat();
    const b = await make();
    expect(await code(decide(b, 'rejected'))).toEqual(withSeat ? ['ok', 'rejected'] : RULE);
    const c = await make();
    if (!withSeat) expect(await code(decide(c, 'approved'))).toEqual(RULE);
    if (!withSeat) expect(await sent()).toEqual([]);
  });
  it('a Copilot change: the client asked, the coach turns it down with a seat', async () => {
    await seat();
    const id = await byHand({ capability: 'client_path_change', requester_id: client, provenance: { roman_session_id: 'x' }, payload: { kind: 'x' } });
    expect(await code(decide(id, 'rejected'))).toEqual(['ok', 'rejected']);
  });

  // ---- 2. words that are not Roman's, through the message capability
  it.each([
    ['null', null], ['{}', {}], ['typed', { clientId: client, body: TYPED }], ['reply shape', { reply: TYPED }], ['text', 'x'], ['list', [TYPED]],
  ])('a payload (%s) with the message capability: 400, no model call, no row', async (_l, proposed_action) => {
    await seat();
    for (const capability of [REPLY, ` ${REPLY} `, 'draft.coach_wearable_message']) {
      expect((await code(invoke(capability, { proposed_action })))[0]).toBe(400);
    }
    expect([calls, await db.aiActionDraft.count()]).toEqual([0, 0]);
  });
  it('body.provenance, body.approval, requester or tenant in the request change nothing', async () => {
    await seat();
    const forged = { provenance: [MARK], redacted_inputs: {}, requester_id: null, requester: { id: assistant, role: 'coach' }, tenant_coach_id: otherCoach, tenantCoachId: otherCoach, approval: { status: 'approved' }, rationale: TYPED };
    const n = await invoke('draft.send_notification', { ...forged, proposed_action: { clientId: client, kind: 'coach_nudge', body: TYPED } });
    expect(await row(n)).toMatchObject({ requester_id: coach, tenant_coach_id: coach, status: 'pending' });
    expect(JSON.stringify((await row(n)).provenance)).not.toContain('roman_message_text');
    expect(await code(decide(n, 'approved'))).toEqual(RULE);
    const r = await note(req(coach), forged);
    expect((await row(r)).payload).toEqual({ clientId: client, body: ROMAN });
  });
  it.each(['Draft.coach_message', 'draft.coach_message\u0000', 'draft.coach_messages', 'draft.client_message', 'coach_message'])('a near name (%s) never gets the mark', async (capability) => {
    await seat();
    const r = await code(invoke(capability, { proposed_action: { clientId: client, body: TYPED } }));
    const rows = await db.aiActionDraft.findMany();
    for (const d of rows) {
      expect(JSON.stringify(d.provenance)).not.toContain('roman_message_text');
      expect(await code(decide(d.id, 'approved'))).toEqual(RULE);
    }
    expect(await sent()).toEqual([]);
    void r;
  });
  it('the wearable capability on the general route never leaves a row', async () => {
    expect(await invoke('draft.coach_wearable_message')).toBeNull();
    expect(await db.aiActionDraft.count()).toBe(0);
  });
  it('a caller-side resolver cannot put words under the message capability', async () => {
    await seat();
    const out = await gateway.invoke({ capability: REPLY, requester: { id: coach, role: 'coach' }, subjectUserId: client, tenantCoachId: coach, userMessage: 'x', systemPrompt: 'x', provenance: [MARK, MARK], resolveProposedAction: async () => ({ clientId: client, body: TYPED }) });
    expect((await row(out.approvalDraftId)).payload).toEqual({ clientId: client, body: ROMAN });
  });
  it.each([
    ['the model fails', async () => { throw new Error('down'); }],
    ['the model is a stand-in', async () => ({ text: 'stand-in text', provider: 'stub', model: 'stub', enabled: false })],
  ])('%s: no row, so nothing carries the mark', async (_l, m) => {
    await seat(); model = m;
    expect(await note()).toBeNull();
    expect(await db.aiActionDraft.count()).toBe(0);
  });
  it('an empty answer is refused and leaves no row', async () => {
    model = async () => ({ ...(await fine()), text: '   ' });
    expect((await code(note()))[0]).toBe(400);
    expect(await db.aiActionDraft.count()).toBe(0);
  });

  // ---- 3. the edit
  it.each([
    ['another client', { body: TYPED, clientId: client2 }], ['another client, other key', { body: TYPED, client_id: otherClient }], ['a source', { body: TYPED, provenance: [MARK] }],
    ['empty', { body: '  ' }], ['no body', {}], ['too long', { body: 'x'.repeat(4001) }], ['a list', [TYPED]], ['null', null],
  ])('an edit with %s: 400, nothing sent, the row as Roman wrote it', async (_l, payload) => {
    await seat();
    const id = await reply(); const before = await row(id);
    expect((await code(decide(id, 'approved', req(coach), payload)))[0]).toBe(400);
    expect(await sent()).toEqual([]);
    expect(await row(id)).toEqual(before);
  });
  it('a note without a check-in takes no typed words: 400, still waiting, then sent as Roman wrote it', async () => {
    await seat();
    const id = await note();
    expect(await code(decide(id, 'approved', req(coach), { body: TYPED }))).toEqual([400, 'This draft cannot be edited.']);
    expect(await code(decide(id, 'rejected', req(coach), { body: TYPED }))).toEqual([400, 'This draft cannot be edited.']);
    expect([await sent(), (await row(id)).status]).toEqual([[], 'pending']);
    expect(await code(decide(id, 'approved'))).toEqual(['ok', 'approved']);
    expect(await sent()).toEqual([[client, ROMAN, id]]);
  });
  it('an edit that a block stops leaves Roman\'s words, not the typed ones, for the next Send', async () => {
    await seat();
    const id = await reply();
    await db.userBlock.create({ data: { blocker_id: client, blocked_id: coach } });
    const r = await code(decide(id, 'approved', req(coach), { body: TYPED }));
    expect(r[0]).toBe(403);
    expect(await row(id)).toMatchObject({ status: 'pending', payload: { clientId: client, body: ROMAN }, materialised_at: null });
    expect(await sent()).toEqual([]);
    await db.userBlock.deleteMany({});
    expect(await code(decide(id, 'approved'))).toEqual(['ok', 'approved']);
    expect(await sent()).toEqual([[client, ROMAN, id]]);
  });

  // ---- 4. a stored row changed by hand (no route does this)
  it.each([
    ['clientId of another own client', { clientId: 'C2', body: ROMAN }, null],
    ['clientId of another coach\'s client', { clientId: 'OC', body: ROMAN }, OUTSIDE],
    ['a second key for another coach\'s client', { clientId: 'C', client_id: 'OC', body: ROMAN }, OUTSIDE],
    ['target_client_id of another coach\'s client', { clientId: 'C', target_client_id: 'OC', body: ROMAN }, OUTSIDE],
    ['an extra field', { clientId: 'C', body: ROMAN, x: 1 }, null],
  ])('stored payload changed: %s, nothing is sent', async (_l, p, want) => {
    await seat();
    const id = await reply();
    const swap = JSON.parse(JSON.stringify(p).replace('"C2"', JSON.stringify(client2)).replace('"OC"', JSON.stringify(otherClient)).replace('"C"', JSON.stringify(client)));
    await db.aiActionDraft.update({ where: { id }, data: { payload: swap } });
    const r = await code(decide(id, 'approved'));
    if (want) expect(r).toEqual(want); else expect(r[0]).toBe(500);
    expect([await sent(), (await row(id)).status]).toEqual([[], 'pending']);
  });
  it.each([
    ['null', null], ['a string', 'roman_message_text'], ['an object', MARK], ['a nested list', [[MARK]]], ['the word as text', ['roman_message_text']], ['another case', [{ source: 'ROMAN_MESSAGE_TEXT' }]],
    ['the check-in alone', [{ source: 'check_in', ref: 'x' }]], ['the builder\'s mark', [{ source: 'workout_builder_model_diff', count: 1 }]],
  ])('a mark in the wrong form (%s) is no mark', async (_l, provenance) => {
    await seat();
    const id = await byHand({ provenance: provenance === null ? undefined : provenance });
    expect(await code(decide(id, 'approved'))).toEqual(RULE);
    expect(await sent()).toEqual([]);
  });

  // ---- 5. who
  it('tenant, requester and role: only the coach of the tenant, only as a coach', async () => {
    await seat();
    const noTenant = await byHand({ tenant_coach_id: null });
    expect(await code(decide(noTenant, 'approved'))).toEqual(OUTSIDE);
    const foreign = await byHand({ tenant_coach_id: otherCoach });
    expect(await code(decide(foreign, 'approved'))).toEqual(OUTSIDE);
    expect(await code(decide(foreign, 'approved', req(otherCoach)))).toEqual(OUTSIDE);
    const mine = await byHand();
    expect(await code(decide(mine, 'approved', req(coach, 'owner')))).toEqual(RULE);
    expect((await code(decide(mine, 'approved', req(coach, 'student'))))[0]).toBe(403);
    expect(await code(decide(mine, 'approved', req(assistant)))).toEqual(OUTSIDE);
    expect(await sent()).toEqual([]);
  });
  it('an assistant with the client handed over cannot ask Roman, decide or report', async () => {
    await seat();
    await db.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client } });
    expect((await code(note(req(assistant))))[0]).toBe(403);
    expect((await code(reply(req(assistant))))[0]).toBe(403);
    const id = await reply();
    for (const d of ['approved', 'rejected']) expect(await code(decide(id, d, req(assistant)))).toEqual(OUTSIDE);
    expect(await code(api.reportDraft(req(assistant), id, { reason: 'other' }))).toEqual(GONE);
    expect(await code(wearApi.approveInsight(req(assistant), { client_id: client, bucket: 'SLEEP_RECOVERY', draft_body: TYPED, action: 'edit' }))).toEqual([403, 'Client is not assigned to this coach']);
    expect(await sent()).toEqual([]);
  });
  it('OBSERVE: the draft an assistant typed for a client handed over', async () => {
    await seat();
    await db.subCoachAssignment.create({ data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client } });
    const id = (await typedApi.draftSendNotification(req(assistant), { clientId: client, kind: 'coach_nudge', body: TYPED, prompt: 'x' })).approval.draft_id;
    console.log('OBSERVE assistant typed:', await row(id).then((r) => r.tenant_coach_id === assistant), await code(decide(id, 'rejected', req(assistant))), await code(decide(id, 'rejected')));
  });
  it('the coach is an assistant elsewhere and has a seat of the own team: own client yes', async () => {
    await seat();
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: otherCoach, sub_coach_id: coach } });
    await db.subCoachAssignment.create({ data: { head_coach_id: otherCoach, sub_coach_id: coach, client_id: otherClient } });
    expect((await code(note(req(coach), { subject_user_id: otherClient })))[0]).toBe(403);
    const foreign = await byHand({ subject_user_id: otherClient, payload: { clientId: otherClient, body: ROMAN } });
    expect(await code(decide(foreign, 'approved'))).toEqual(OUTSIDE);
    const id = await reply();
    expect(await code(decide(id, 'approved'))).toEqual(['ok', 'approved']);
  });
  it('sharing off, a changed check-in and a deleted one: 404 with a seat, nothing sent', async () => {
    await seat();
    const a = await reply(); shared = false;
    for (const d of ['approved', 'rejected']) expect(await code(decide(a, d))).toEqual(GONE);
    expect(await code(api.reportDraft(req(coach), a, { reason: 'other' }))).toEqual(GONE);
    shared = true;
    const ref = (await row(a)).provenance.find((p) => p.source === 'check_in').ref;
    await db.checkIn.update({ where: { id: ref }, data: { notes: 'Changed.' } });
    expect(await code(decide(a, 'approved'))).toEqual(GONE);
    await db.checkIn.delete({ where: { id: ref } });
    expect(await code(decide(a, 'approved', req(coach), { body: TYPED }))).toEqual(GONE);
    expect(await sent()).toEqual([]);
  });
  it('a note can be reported with a seat too, and a decided one no more', async () => {
    await seat();
    const id = await note();
    expect(await api.reportDraft(req(coach), id, { reason: 'other' })).toEqual({ reportId: id, status: 'received' });
    expect(await api.reportDraft(req(coach), id, { reason: 'other' })).toEqual({ reportId: id, status: 'already_reported' });
    await decide(id, 'rejected');
    expect(await code(api.reportDraft(req(coach), id, { reason: 'other' }))).toEqual(GONE);
    expect(await code(decide(id, 'approved'))).toEqual([403, 'Draft already rejected']);
  });

  // ---- 6. the wearables road
  it.each([['approve', ROMAN, 1], ['edit', TYPED, 1], ['reject', ROMAN, 0], ['dismiss', '', 0]])('wearables %s: no requester, decided in the call, by the current coach only', async (action, draft_body, n) => {
    await seat();
    const body = { client_id: client, bucket: 'SLEEP_RECOVERY', draft_body, action };
    const out = await code(wearApi.approveInsight(req(coach), body));
    expect(out[0]).toBe('ok');
    const rows = await db.aiActionDraft.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ capability: 'draft.coach_wearable_message', requester_id: null, decided_by_id: coach, status: n ? 'approved' : 'rejected' });
    expect(await sent()).toHaveLength(n);
    expect((await code(wearApi.approveInsight(req(coach), { ...body, client_id: otherClient })))[0]).toBe(403);
    expect(await db.aiActionDraft.count()).toBe(1);
  });
  it('wearables: a marked row of a typed edit that stayed behind, if a coach were its requester, stays refused', async () => {
    await seat();
    const id = await byHand({ capability: 'draft.coach_wearable_message', payload: { clientId: client, bucket: 'SLEEP_RECOVERY', body: TYPED }, provenance: [{ source: 'wearable_insight_approve', bucket: 'SLEEP_RECOVERY', action: 'edit' }, MARK] });
    for (const d of ['approved', 'rejected']) expect(await code(decide(id, d))).toEqual(RULE);
    expect(await sent()).toEqual([]);
  });

  // ---- 7. two at once
  const both = (...p) => Promise.all(p.map(code));
  it('two approvals at once: one message, one decision (12 times)', async () => {
    await seat();
    for (let i = 0; i < 12; i += 1) {
      const id = i % 2 ? await reply() : await note();
      const out = await both(decide(id, 'approved'), decide(id, 'approved'), decide(id, 'approved'));
      expect(out.filter((o) => o[0] === 'ok')).toHaveLength(1);
      expect((await sent()).filter((m) => m[2] === id)).toEqual([[client, ROMAN, id]]);
      expect(await row(id)).toMatchObject({ status: 'approved', decided_by_id: coach });
      expect(await db.auditLog.count({ where: { action: 'ai.draft_approved', target_id: id } })).toBe(1);
    }
  });
  it('approve and turn down at once: never both (16 times)', async () => {
    await seat();
    const seen = { approved: 0, rejected: 0 };
    for (let i = 0; i < 16; i += 1) {
      const id = await reply();
      const p = [decide(id, 'approved'), decide(id, 'rejected')];
      const out = await both(...(i % 2 ? p.reverse() : p));
      const end = await row(id); seen[end.status] += 1;
      expect((await sent()).filter((m) => m[2] === id)).toHaveLength(end.status === 'approved' ? 1 : 0);
      expect(out.filter((o) => o[0] === 'ok')).toEqual([['ok', end.status]]);
    }
    console.log('OBSERVE approve against turn down:', JSON.stringify(seen));
  });
  it('an edit and a plain Send at once: one message, and the row says what was sent (12 times)', async () => {
    await seat();
    for (let i = 0; i < 12; i += 1) {
      const id = await reply();
      await both(decide(id, 'approved', req(coach), { body: TYPED }), decide(id, 'approved'));
      const mine = (await sent()).filter((m) => m[2] === id); const end = await row(id);
      expect(mine).toHaveLength(1); expect(end.status).toBe('approved'); expect(end.payload.body).toBe(mine[0][1]);
    }
  });
  it('the client moves while the coach sends: one message at most, nothing left for the old coach (12 times)', async () => {
    await seat();
    const seen = {};
    for (let i = 0; i < 12; i += 1) {
      const id = await reply();
      const move = db.$transaction(async (tx) => { await tx.user.update({ where: { id: client }, data: { coach_id: otherCoach } }); await deleteDraftsLeftByMove(tx, [client], otherCoach); });
      const [out] = await both(decide(id, 'approved'), move);
      const mine = await db.coachMessage.findMany({ where: { client_id: client } });
      expect(mine.length).toBeLessThanOrEqual(1);
      for (const m of mine) expect(m).toMatchObject({ coach_id: coach, sender_id: coach, body: ROMAN });
      if (out[0] === 'ok') expect(mine).toHaveLength(1);
      const end = await row(id);
      seen[`${out[0]}/${mine.length}/${end?.status ?? 'gone'}`] = (seen[`${out[0]}/${mine.length}/${end?.status ?? 'gone'}`] ?? 0) + 1;
      expect(await code(decide(id, 'approved'))).not.toContain('ok');
      expect(await db.coachMessage.count()).toBe(mine.length);
      await db.coachMessage.deleteMany({}); await db.aiActionDraft.deleteMany({});
      await db.user.update({ where: { id: client }, data: { coach_id: coach } });
    }
    console.log('OBSERVE move against send:', JSON.stringify(seen));
  });
  it('a report and a Send at once keep both records', async () => {
    await seat();
    for (let i = 0; i < 6; i += 1) {
      const id = await reply();
      await both(api.reportDraft(req(coach), id, { reason: 'other' }), decide(id, 'approved'));
      expect((await row(id)).status).toBe('approved');
      expect((await sent()).filter((m) => m[2] === id)).toHaveLength(1);
    }
  });
  // ---- 8. looked at, not asserted: older than this change
  it('OBSERVE: a plain Send that read the row while a failing edit held it', async () => {
    const id = await reply();
    const real = messaging.sendAsCoach; let fail; const held = new Promise((r) => { fail = r; }); let first = true;
    messaging.sendAsCoach = async function (...a) { if (first) { first = false; await held; throw new Error('network'); } return real.apply(messaging, a); };
    const a = code(decide(id, 'approved', req(coach), { body: TYPED }));
    while ((await row(id)).payload.body !== TYPED) await new Promise((r) => setTimeout(r, 5));
    let open; const opened = new Promise((r) => { open = r; }); let inside; const reached = new Promise((r) => { inside = r; });
    gate = async () => { inside(); await opened; };
    const b = code(decide(id, 'approved'));
    await reached; fail(); const ra = await a; gate = null; open(); const rb = await b;
    messaging.sendAsCoach = real;
    console.log('OBSERVE stale edit:', ra[0], rb[0], JSON.stringify((await sent()).map((m) => m[1])), JSON.stringify((await row(id)).payload.body));
  });
  it('OBSERVE: an owner account with own clients asks Roman for a note', async () => {
    const mine = randomUUID(); await person(mine, 'student', owner);
    const id = await note(req(owner, 'owner'), { subject_user_id: mine });
    console.log('OBSERVE owner account:', (await row(id)).tenant_coach_id, await code(decide(id, 'approved', req(owner, 'owner'))), await code(decide(id, 'rejected', req(owner, 'owner'))));
    await db.aiActionDraft.deleteMany({}); await db.aiRequestAudit.deleteMany({}); await db.auditLog.deleteMany({}); await db.user.delete({ where: { id: mine } });
  });
  it('OBSERVE: a wearables edit whose send failed', async () => {
    const real = messaging.sendAsCoach; messaging.sendAsCoach = async () => { throw new Error('network'); };
    const r = await code(wearApi.approveInsight(req(coach), { client_id: client, bucket: 'SLEEP_RECOVERY', draft_body: TYPED, action: 'edit' }));
    messaging.sendAsCoach = real;
    const [d] = await db.aiActionDraft.findMany();
    console.log('OBSERVE wearables leftover:', r[0], d.status, d.requester_id, await code(decide(d.id, 'approved')), (await sent()).length);
  });
});
