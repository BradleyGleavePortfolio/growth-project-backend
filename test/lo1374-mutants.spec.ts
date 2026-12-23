// @ts-nocheck
/**
 * ROMAN-REPLY-DECIDE-BE: a coach with an assistant sends, edits, turns down and
 * reports every message Roman wrote for a client on the coach's own roster. The
 * proof is the gateway's own mark on a `draft.coach_message` row, never the
 * shape of the payload and never something a caller sends.
 *
 * The real controllers, gateway, approval service, materialisers and messaging
 * service on real PostgreSQL. Only the model, the AI consent reader, the
 * coach-sharing answer, the stored wearable suggestion and the push are
 * stand-ins. Every word in here is made up.
 */
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CoachAIExecutionController } from '../src/ai/coach/coach-ai-execution.controller';
import { AiApprovalService as HeadApprovals } from '../src/ai/gateway/ai-approval.service';
import type { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import { AiGatewayController } from '../src/ai/gateway/ai-gateway.controller';
import { AiGatewayService as HeadGateway } from '../src/ai/gateway/ai-gateway.service';
import { AiRedactionService } from '../src/ai/gateway/ai-redaction.service';
import { CapabilityMaterializerRegistry } from '../src/ai/gateway/materialisers/capability-materialiser.registry';
import { CoachMessageMaterializer } from '../src/ai/gateway/materialisers/coach-message.materialiser';
import { CoachWearableMessageMaterializer } from '../src/ai/gateway/materialisers/coach-wearable-message.materialiser';
import { PrivateContextService } from '../src/ai/gateway/private-context.service';
import { AiProviderRegistry } from '../src/ai/gateway/providers/provider-registry';
import { StubProviderAdapter } from '../src/ai/gateway/providers/stub-provider.adapter';
import { ROMAN_MESSAGE_SOURCE } from '../src/ai/gateway/roman-message-draft';
import { AuditService } from '../src/audit/audit.service';
import type { AuthedRequest } from '../src/auth/auth-request';
import { MessagingService } from '../src/messaging/messaging.service';
import { WearableInsightsController } from '../src/wearables/insights/wearable-insights.controller';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';
import { ls1197Database } from './ls-1197-live-fixture';
import { stub } from './utils/trial-fakes';

const REPLY = 'draft.coach_message';
const WEARABLE = 'draft.coach_wearable_message';
const NOTIFICATION = 'draft.send_notification';
const ROMAN = 'Thanks for checking in. What helped you make time this week?';
const TYPED = 'Two sessions left this week. You have this.';
const MARK = { source: ROMAN_MESSAGE_SOURCE, count: 1 };
const REQUESTER_RULE = {
  status: 403,
  message: 'A draft cannot be decided by its requester',
};
const OUTSIDE = { status: 403, message: 'Draft is outside your tenant' };
const GONE = { status: 404, message: 'AI draft not found' };
const DECISIONS = ['approved', 'rejected'] as const;

let shared: any;
const VARIANTS = [
 [
  "head",
  "the change as it is",
  null,
  null
 ],
 [
  "base",
  "the tests-only state",
  "../src/ai/gateway/lo1374-base",
  null
 ],
 [
  "capabilityOff",
  "mark alone, any capability",
  "../src/ai/gateway/lo1374-capabilityOff",
  null
 ],
 [
  "markOff",
  "capability alone, no mark",
  "../src/ai/gateway/lo1374-markOff",
  null
 ],
 [
  "checkInOnly",
  "only a reply to a check-in, not a note",
  "../src/ai/gateway/lo1374-checkInOnly",
  null
 ],
 [
  "shape",
  "the shape of the payload in place of the mark",
  "../src/ai/gateway/lo1374-shape",
  null
 ],
 [
  "aheadOfTenant",
  "the line above the coach-of-this-tenant line",
  "../src/ai/gateway/lo1374-aheadOfTenant",
  null
 ],
 [
  "skipChecks",
  "decide skips every check for a marked reply",
  "../src/ai/gateway/lo1374-skipChecks",
  null
 ],
 [
  "noRoster",
  "the roster of the subject is not read",
  "../src/ai/gateway/lo1374-noRoster",
  null
 ],
 [
  "noNamed",
  "clients named in the payload are not read",
  "../src/ai/gateway/lo1374-noNamed",
  null
 ],
 [
  "oneSeatOnly",
  "works only with one assistant",
  "../src/ai/gateway/lo1374-oneSeatOnly",
  null
 ],
 [
  "archivedCounts",
  "an ended seat still counts",
  "../src/ai/gateway/lo1374-archivedCounts",
  null
 ],
 [
  "everyTyped",
  "the requester rule is gone for a coach",
  "../src/ai/gateway/lo1374-everyTyped",
  null
 ],
 [
  "gwNoMark",
  "the gateway sets no mark",
  null,
  "../src/ai/gateway/lo1374-gwNoMark"
 ],
 [
  "gwTakesTyped",
  "the gateway takes a typed reply",
  null,
  "../src/ai/gateway/lo1374-gwTakesTyped"
 ]
];
afterAll(async () => { await (await shared)?.stop(); });
describe.each(VARIANTS)('[%s] %s', (_k, _d, approvalPath, gatewayPath) => {
  const AiApprovalService = approvalPath ? require(approvalPath).AiApprovalService : HeadApprovals;
  const AiGatewayService = gatewayPath ? require(gatewayPath).AiGatewayService : HeadGateway;
  let fixture: Awaited<ReturnType<typeof ls1197Database>>;
  let gateway: AiGatewayService;
  let api: AiGatewayController;
  let typedApi: CoachAIExecutionController;
  let wearableApi: WearableInsightsController;
  let day = 0;

  const coach = randomUUID();
  const assistant = randomUUID();
  const otherCoach = randomUUID();
  const owner = randomUUID();
  const client = randomUUID();
  const otherClient = randomUUID();

  const req = (id: string, role = 'coach') =>
    stub<AuthedRequest>({ user: { id, role, coach_id: null }, headers: {} });
  const row = (id: string) => fixture.prisma.aiActionDraft.findUniqueOrThrow({ where: { id } });
  const sent = async () =>
    (await fixture.prisma.coachMessage.findMany()).map((m) => [m.client_id, m.body, m.ai_draft_id]);

  /** `count` people with an open seat in the coach's team; the first is `assistant`. */
  const seat = async (count = 1, archived_at: Date | null = null) => {
    for (let i = 0; i < count; i += 1) {
      const sub_coach_id = i === 0 ? assistant : randomUUID();
      if (i > 0) await person(sub_coach_id, 'coach');
      await fixture.prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: coach, sub_coach_id, archived_at },
      });
    }
  };
  const person = (
    id: string,
    role: 'coach' | 'owner' | 'student',
    coach_id: string | null = null,
  ) =>
    fixture.prisma.user.create({
      data: {
        id,
        role,
        coach_id,
        name: 'Sample Person',
        email: `${id}@example.test`,
        supabase_id: randomUUID(),
      },
    });

  /** The coach asks Roman to answer a check-in of `subject`; the id of the stored draft. */
  const romanReply = async (who = coach, subject = client) => {
    const checkIn = await fixture.prisma.checkIn.create({
      data: {
        user_id: subject,
        notes: 'Busy week, but I made time.',
        soreness: 3,
        date: new Date(Date.UTC(2026, 0, 1 + day++)),
      },
    });
    const out = await api.invoke(req(who), {
      capability: REPLY,
      subject_user_id: subject,
      message: '',
      check_in_id: checkIn.id,
    });
    return String(out.approval.draft_id);
  };
  /** The Home's notes and the win-back: the same capability, no check-in. */
  const romanNote = async (as = req(coach)) => {
    const ask = { capability: REPLY, subject_user_id: client, message: 'Write a short hello.' };
    return String((await api.invoke(as, ask)).approval.draft_id);
  };
  /** A notification in the coach's own words, on the coach's own route. */
  const typed = async () => {
    const out = await typedApi.draftSendNotification(req(coach), {
      clientId: client,
      kind: 'coach_nudge',
      body: TYPED,
      prompt: 'Why this helps.',
    });
    return String(out.approval.draft_id);
  };
  /** A row no route writes today, asked for by the coach. */
  const byHand = async (capability: string, provenance: Prisma.InputJsonValue, clientId = client) =>
    (
      await fixture.prisma.aiActionDraft.create({
        data: {
          capability,
          status: 'pending',
          requester_id: coach,
          tenant_coach_id: coach,
          subject_user_id: client,
          payload: { clientId, body: ROMAN },
          rationale: ROMAN,
          redacted_inputs: {},
          provenance,
          expires_at: new Date(Date.now() + 86_400_000),
        },
      })
    ).id;

  const decide = (id: string, decision: 'approved' | 'rejected', as = req(coach), body?: string) =>
    api.decide(as, id, { decision, ...(body === undefined ? {} : { payload: { body } }) });
  const report = (id: string, as = req(coach)) => api.reportDraft(as, id, { reason: 'other' });
  const refusal = async (call: Promise<unknown>) => {
    const err: unknown = await call.then(
      () => new Error('expected a refusal'),
      (e: unknown) => e,
    );
    if (!(err instanceof HttpException)) throw err;
    return { status: err.getStatus(), message: err.message };
  };
  /** Both decisions are refused with `why`, the row still waits and nobody was written to. */
  const expectUndecided = async (id: string, why: object, as = req(coach)) => {
    for (const decision of DECISIONS) expect(await refusal(decide(id, decision, as))).toEqual(why);
    expect(await row(id)).toMatchObject({ status: 'pending', decided_by_id: null });
    expect(await sent()).toEqual([]);
  };

  beforeAll(async () => {
    fixture = await (shared ??= ls1197Database());
    const db = fixture.db;
    for (const id of [coach, assistant, otherCoach]) await person(id, 'coach');
    await person(owner, 'owner');
    await person(client, 'student', coach);
    await person(otherClient, 'student', otherCoach);

    const quiet = async () => undefined;
    const messaging = new MessagingService(
      db,
      stub({ pingChat: quiet }),
      stub({ capture: quiet }),
      stub({ emit: quiet }),
      stub({ emit: quiet }),
      stub({ write: quiet }),
      stub({ invalidateForUser: quiet }),
    );
    const shares = {
      coachCanAccess: async () => true,
      grantedScopesByClient: async (_coach: string, ids: string[], scopes: string[]) =>
        new Map(ids.map((id) => [id, new Set(scopes)])),
    };
    const approvals = new AiApprovalService(
      db,
      new AuditService(db),
      new CapabilityMaterializerRegistry([
        new CoachMessageMaterializer(db, messaging),
        new CoachWearableMessageMaterializer(db, messaging),
      ]),
      stub(shares),
    );
    const model = {
      name: 'anthropic',
      complete: async () => ({
        text: ROMAN,
        provider: 'anthropic',
        model: 'fixture',
        enabled: true,
      }),
    };
    const live = {
      enabled: true,
      provider: 'anthropic',
      capabilityAllowed: true,
      requireApproval: true,
    };
    gateway = new AiGatewayService(
      db,
      stub<AiGatewayConfig>({ resolve: () => live }),
      new AiRedactionService(),
      new AiProviderRegistry(new StubProviderAdapter(), stub(model)),
      grantAllEgress(),
    );
    api = new AiGatewayController(gateway, approvals, new PrivateContextService(db, stub(shares)));
    typedApi = new CoachAIExecutionController(gateway);
    const insights = { assertCoachOwnsClient: quiet, romanSuggestion: async () => ROMAN };
    wearableApi = new WearableInsightsController(stub(insights), approvals, db);
  }, 240_000);

  afterEach(async () => {
    const { prisma } = fixture;
    await prisma.coachMessage.deleteMany({});
    await prisma.aiRequestAudit.deleteMany({});
    await prisma.aiActionDraft.deleteMany({});
    await prisma.auditLog.deleteMany({});
    await prisma.checkIn.deleteMany({});
    await prisma.teamSubCoachAssignment.deleteMany({});
    await prisma.subCoachAssignment.deleteMany({});
    await prisma.user.update({ where: { id: client }, data: { coach_id: coach } });
  });


  describe("Roman wrote it, for a client on the coach's roster", () => {
    it.each([1, 3])(
      '%i with a seat: the coach sends the reply as Roman wrote it',
      async (seats) => {
        await seat(seats);
        const id = await romanReply();
        expect(await decide(id, 'approved')).toMatchObject({
          status: 'approved',
          decided_by_id: coach,
        });
        expect(await sent()).toEqual([[client, ROMAN, id]]);
      },
    );

    it('the coach edits the reply and sends it', async () => {
      await seat();
      const id = await romanReply();
      const out = await decide(id, 'approved', req(coach), 'My own words.');
      expect(out).toMatchObject({ status: 'approved', payload: { body: 'My own words.' } });
      expect(await sent()).toEqual([[client, 'My own words.', id]]);
    });

    it('the coach turns the reply down and nothing is sent', async () => {
      await seat();
      const id = await romanReply();
      expect((await decide(id, 'rejected')).status).toBe('rejected');
      expect(await sent()).toEqual([]);
    });

    it('the coach reports the reply; it still waits and can still be sent', async () => {
      await seat();
      const id = await romanReply();
      expect(await report(id)).toEqual({ reportId: id, status: 'received' });
      expect((await row(id)).status).toBe('pending');
      expect((await decide(id, 'approved')).status).toBe('approved');
    });

    it.each(DECISIONS)('a note with no check-in (Home, win-back): %s', async (decision) => {
      await seat();
      const id = await romanNote();
      expect((await decide(id, decision)).status).toBe(decision);
      expect(await sent()).toEqual(decision === 'approved' ? [[client, ROMAN, id]] : []);
    });
  });

  describe('what stays refused with an assistant in the team', () => {
    it('a notification the coach typed', async () => {
      await seat();
      const id = await typed();
      expect(await row(id)).toMatchObject({ requester_id: coach, payload: { body: TYPED } });
      await expectUndecided(id, REQUESTER_RULE);
    });

    it("a source sent by hand is taken out, and the coach's own reply is never stored", async () => {
      await seat();
      const ask = {
        requester: { id: coach, role: 'coach' },
        subjectUserId: client,
        tenantCoachId: coach,
        userMessage: 'x',
        systemPrompt: 'x',
        provenance: [MARK],
      };
      const out = await gateway.invoke({
        ...ask,
        capability: NOTIFICATION,
        proposedActionPayload: { clientId: client, kind: 'coach_nudge', body: TYPED },
      });
      const id = String(out.approvalDraftId);
      expect(JSON.stringify((await row(id)).provenance)).not.toContain(ROMAN_MESSAGE_SOURCE);
      await expectUndecided(id, REQUESTER_RULE);
      const own = {
        ...ask,
        capability: REPLY,
        proposedActionPayload: { clientId: client, body: TYPED },
      };
      expect((await refusal(gateway.invoke(own))).status).toBe(400);
      expect(await fixture.prisma.aiActionDraft.count()).toBe(1);
    });

    it.each<[string, string, Prisma.InputJsonValue]>([
      ["the shape of Roman's reply without the mark", REPLY, [{ source: 'user', count: 1 }]],
      ['the mark on a wearable message, which can hold typed words', WEARABLE, [MARK]],
      ['the mark on a notification', NOTIFICATION, [MARK]],
    ])('%s', async (_label, capability, provenance) => {
      await seat();
      await expectUndecided(await byHand(capability, provenance), REQUESTER_RULE);
    });

    it('a reply that names a client of another coach', async () => {
      await seat();
      await expectUndecided(await byHand(REPLY, [MARK], otherClient), OUTSIDE);
    });

    it("another coach's reply", async () => {
      await seat();
      const id = await romanReply(otherCoach, otherClient);
      await expectUndecided(id, OUTSIDE);
      expect(await refusal(report(id))).toEqual(GONE);
    });

    it.each([
      ['has no coach now', null],
      ['is with another coach now', otherCoach],
    ])('a client who %s', async (_label, coach_id) => {
      await seat();
      const id = await romanReply();
      await fixture.prisma.user.update({ where: { id: client }, data: { coach_id } });
      await expectUndecided(id, OUTSIDE);
      expect(await refusal(report(id))).toEqual(GONE);
    });

    it('the assistant, even for a client the coach handed over', async () => {
      await seat();
      await fixture.prisma.subCoachAssignment.create({
        data: { head_coach_id: coach, sub_coach_id: assistant, client_id: client },
      });
      const id = await romanReply();
      await expectUndecided(id, OUTSIDE, req(assistant));
      expect(await refusal(report(id, req(assistant)))).toEqual(GONE);
      expect((await row(id)).status).toBe('pending');
    });

    it('an owner account that asked Roman itself', async () => {
      const id = await romanNote(req(owner, 'owner'));
      await expectUndecided(id, REQUESTER_RULE, req(owner, 'owner'));
    });
  });

  describe('what already worked', () => {
    it('an archived assistant counts as none: the coach decides both kinds', async () => {
      await seat(1, new Date());
      expect((await decide(await typed(), 'rejected')).status).toBe('rejected');
      const id = await romanReply();
      expect((await decide(id, 'approved')).status).toBe('approved');
      expect(await sent()).toEqual([[client, ROMAN, id]]);
    });

    it('the wearables route names no requester and decides in the same call', async () => {
      await seat();
      const out = await wearableApi.approveInsight(req(coach), {
        client_id: client,
        bucket: 'SLEEP_RECOVERY',
        draft_body: TYPED,
        action: 'edit',
      });
      const saved = await row(out.draft_id);
      expect(saved).toMatchObject({ requester_id: null, status: 'approved', decided_by_id: coach });
      expect(saved.provenance).toEqual([
        { source: 'wearable_insight_approve', bucket: 'SLEEP_RECOVERY', action: 'edit' },
        MARK,
      ]);
      expect(await sent()).toEqual([[client, TYPED, out.draft_id]]);
    });
  });
});
