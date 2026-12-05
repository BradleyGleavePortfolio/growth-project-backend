import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  CommunityMembership,
  CommunityMessage,
  CommunityWorkspace,
  User,
} from '@prisma/client';
import { CommunityAccessService } from '../community-access.service';
import { CommunityRealtimeService } from '../realtime/community-realtime.service';
import { CommunityNotificationsService } from '../notifications/community-notifications.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../community-events';
import { NotificationKind } from '../../notifications/notification-kind';
import { CommunityDmsRepository } from './community-dms.repository';
import { IDEMPOTENCY_KEY_REUSED, keyedSendId } from '../messages/message-idempotency';
import { memberFirstName } from '../member-display-name';
import {
  CommunityDmMessageListResponse,
  CommunityDmMessageListResponseSchema,
  CommunityDmMessageResponse,
  CommunityDmMessageResponseSchema,
  CommunityDmMessageView,
  CommunityDmParentView,
  CommunityDmReadSchema,
  CommunityDmReadView,
  CommunityDmThreadListResponse,
  CommunityDmThreadListResponseSchema,
  CommunityDmThreadResponse,
  CommunityDmThreadResponseSchema,
} from '../dto/community-dm.dto';
import {
  CommunitySafetyService,
  DM_UNAVAILABLE,
  crisisField,
} from '../safety/community-safety.service';

const DEFAULT_PAGE = 30;
const MAX_PAGE = 100;

// A member who is not there (left, banned, never joined). A block is told
// apart since #169-5 CLOSED-LINE (403 blocked_by_you / blocked_by_them).
const DM_NOT_FOUND = DM_UNAVAILABLE;

const DM_DISABLED = {
  error: 'forbidden',
  code: 'community.dm.disabled',
} as const;

// DM-PARITY-REPLY-BE (203-D67, #ALM-E56 "DM's should be as close to spaces as possible"): a DM message's own
// refusals, quote length and gone quote are space chat's (community-messages.service.ts), word for word.
const MESSAGE_NOT_FOUND = {
  error: 'not_found',
  code: 'community.message.not_found',
} as const;
const NOT_AUTHOR = {
  error: 'forbidden',
  code: 'community.message.not_author',
} as const;
/** How much of the answered message a reply quotes (space chat's QUOTE_CHARS), in characters, not UTF-16 units. */
const QUOTE_CHARS = 120;
/** A quote of a message that is deleted or no longer stored says only that (space chat's GONE). */
const GONE = {
  gone: true,
  kind: null,
  sender_name: null,
  snippet: null,
  voice_duration_ms: null,
} as const;

/** C10RT: the DM rule, for reading a DM (authoriseDm) and for who hears a DM row's reaction pings.
 * Open when both people still hold a membership the rule opens (membershipInWorkspace), or, COACH-DM-BE,
 * when one of them is the workspace's coach (who holds no membership row) and the other is that coach's
 * current client (isCoachWithClient: clientOf) who still holds one. COMMUNITY-DM-RULES-BE (owner #203-E49,
 * 203-D12): or when one is the workspace's coach and the other that coach's former client who is still in
 * the community and already holds a thread with them (formerClientsIn: app.community_dm_former_client, the
 * row policies' own test), so a coach move alone no longer ends their thread; a removal, a ban or leaving
 * the community still does. Neither may have blocked the other (Apple 1.2). Nobody else is let in: a
 * co-coach or assistant row, another coach, the platform owner role and a sub-coach need their own
 * membership as before. Throws the refusal `a` gets; returns a's and b's memberships (null in the coach's
 * slot, which gateDmRead resolves to the workspace's default; a former client's dmSettingRow). */
export async function assertDmOpen(
  access: CommunityAccessService,
  safety: CommunitySafetyService,
  workspaceId: string,
  a: string,
  b: string,
): Promise<Array<CommunityMembership | null>> {
  const [ma, mb] = await Promise.all(
    [a, b].map((p) => access.membershipInWorkspace(workspaceId, p)),
  );
  const open =
    ma && mb
      ? true
      : ma
        ? await access.isCoachWithClient(workspaceId, b, a)
        : mb
          ? await access.isCoachWithClient(workspaceId, a, b)
          : false;
  const former = open
    ? new Set<string>()
    : await access.formerClientsIn(workspaceId, [
        [a, b],
        [b, a],
      ]);
  if (!open && former.size === 0) throw new NotFoundException(DM_NOT_FOUND);
  await safety.assertDmAllowed(a, b);
  if (open) return [ma, mb];
  return Promise.all(
    [a, b].map((p) => (former.has(p) ? access.dmSettingRow(workspaceId, p) : null)),
  );
}

/** COMMUNITY-DM-FORMER-REACH-BE: the former-client arm of the DM rule for `userId` in `workspace`, in one place (listThreads
 * and GET /community/me's former_coach_dms). 'none' when userId is the workspace's coach, holds a membership the rule
 * opens (`membership`, membershipInWorkspace's row: the member arm), or formerClientsIn (b#1251) does not hold; 'off' when
 * their DMs resolve off (gateDmRead's rule on dmSettingRow); 'blocked' when a block either way stands between them and
 * the coach (listThreads drops the thread); else 'open'. Reads the rule, never changes it. */
export async function formerClientArm(
  access: CommunityAccessService,
  safety: CommunitySafetyService,
  workspace: Pick<CommunityWorkspace, 'id' | 'coach_id' | 'dm_enabled_default'>,
  userId: string,
  membership: CommunityMembership | null,
): Promise<'none' | 'off' | 'blocked' | 'open'> {
  if (workspace.coach_id === userId || membership) return 'none';
  if (!(await access.formerClientsIn(workspace.id, [[workspace.coach_id, userId]])).has(userId))
    return 'none';
  if (!resolveDmEnabled(await access.dmSettingRow(workspace.id, userId), workspace)) return 'off';
  return (await safety.filterBlocked(userId, [workspace.coach_id], (id) => id)).length > 0
    ? 'open'
    : 'blocked';
}

/**
 * Single source of truth for the per-participant DM gate: a member whose
 * effective DM state (tri-state membership.dm_enabled → workspace
 * dm_enabled_default, on by default since 20270502011600, owner 203-D11) resolves false may neither send
 * NOR read DM data. Throws 403 DM_DISABLED. assertDmReadable (write/thread
 * reads, coach acks on a DM row) and listThreads (the thread-metadata read)
 * route through here so no DM surface can return data to a default-OFF caller.
 */
function gateDmRead(
  membership: Pick<CommunityMembership, 'dm_enabled'> | null,
  workspace: Pick<CommunityWorkspace, 'dm_enabled_default'> | null,
): void {
  if (!resolveDmEnabled(membership, workspace)) {
    throw new ForbiddenException(DM_DISABLED);
  }
}

function resolveDmEnabled(
  membership: Pick<CommunityMembership, 'dm_enabled'> | null,
  workspace: Pick<CommunityWorkspace, 'dm_enabled_default'> | null,
): boolean {
  if (membership && membership.dm_enabled !== null) {
    return membership.dm_enabled;
  }
  return workspace?.dm_enabled_default ?? false;
}

/** FR-1174: the full DM read rule, for `a` reading the DM with `b` (authoriseDm, and the coach ack
 * routes on a DM row): not oneself, assertDmOpen, then DMs effectively on for both. Throws the
 * refusal `a` gets (404 DM_NOT_FOUND, or 403 DM_DISABLED). */
export async function assertDmReadable(
  access: CommunityAccessService,
  safety: CommunitySafetyService,
  workspace: Pick<CommunityWorkspace, 'id' | 'dm_enabled_default'>,
  a: string,
  b: string,
): Promise<void> {
  if (a === b) throw new NotFoundException(DM_NOT_FOUND);
  for (const m of await assertDmOpen(access, safety, workspace.id, a, b)) gateDmRead(m, workspace);
}

/** DM-PARITY-READ-BE (203-D67): listThreads' rule in one place, for the DM list and for GET /community/me's dm_messages
 * (dmListUnread), so the badge adds up exactly the threads the list shows: the latest row of each thread of `userId`'s
 * DM list in `workspace` (at most `limit`), and whether they read it as the workspace's coach; 'not_found' when they
 * are not in the community (listThreads' 404), 'off' when their DMs are off (its 403). Moved here from listThreads
 * unchanged (COACH-DM-BE, COMMUNITY-DM-RULES-BE, COMMUNITY-DM-FORMER-REACH-BE, #168-4). */
export async function dmListOf(
  access: CommunityAccessService,
  safety: CommunitySafetyService,
  dms: CommunityDmsRepository,
  workspace: CommunityWorkspace,
  userId: string,
  limit: number,
): Promise<{ coach: boolean; rows: CommunityMessage[] } | 'not_found' | 'off'> {
  const workspaceId = workspace.id;
  const membership = await access.membershipInWorkspace(workspaceId, userId);
  // COACH-DM-BE: the workspace's coach holds no membership row; they list only their threads with their own
  // current clients (assertDmOpen's coach pair), kept before the page is cut. COMMUNITY-DM-RULES-BE (203-D12):
  // and with their former clients who keep a thread (formerClientsIn); such a former client lists that one thread.
  // COMMUNITY-DM-FORMER-REACH-BE: the former-client arm is formerClientArm, which GET /community/me asks too.
  const coach = workspace.coach_id === userId;
  const arm = await formerClientArm(access, safety, workspace, userId, membership);
  const former = arm !== 'none';
  if (!(membership || coach || former)) return 'not_found';
  // Reading thread metadata is a DM surface too: gate on the caller's
  // effective DM state before returning any rows (the former-client arm's gate is its 'off').
  if (arm === 'off') return 'off';
  if (!former && !resolveDmEnabled(membership, workspace)) return 'off';
  // The other people whose thread the coach and former-client arms keep: asked once, before the page is cut.
  // A block between a former client and the coach ('blocked') keeps nobody, so that thread is not listed.
  const kept = new Set<string>(arm === 'open' ? [workspace.coach_id] : []);
  const keep = coach
    ? async (others: string[]) => {
        const [clients, formers] = await Promise.all([
          dms.clientsAmong(userId, others),
          access.formerClientsIn(
            workspaceId,
            others.map((o) => [userId, o] as const),
          ),
        ]);
        for (const o of formers) kept.add(o);
        return new Set([...clients, ...formers]);
      }
    : former
      ? async () => kept
      : undefined;
  const rows = await dms.listThreadsForUser({
    workspaceId,
    userId,
    limit,
    keep,
  });
  // #168-4: the other member's place in this community too (left, or banned). Owner 10-23
  // "Dissapear": a block either way drops the thread from both lists (no row, no name, no time);
  // unblock brings it back. Opening it another way answers 403 blocked_by_you / blocked_by_them.
  // A coach and former client's thread (203-D12) gets the block alone: their test already holds the rest.
  const other = (m: CommunityMessage) =>
    m.sender_id === userId ? m.recipient_user_id : m.sender_id;
  const [placed, pairs] = await Promise.all([
    safety.filterBlocked(
      userId,
      rows.filter((m) => !kept.has(other(m) ?? '')),
      other,
      (m) => [m.workspace_id, null],
    ),
    safety.filterBlocked(
      userId,
      rows.filter((m) => kept.has(other(m) ?? '')),
      other,
    ),
  ]);
  const shown = new Set([...placed, ...pairs]);
  const visible = rows.filter((m) => shown.has(m));
  return { coach, rows: visible };
}

/** DM-PARITY-READ-BE: GET /community/me's unread.dm_messages for one community: the sum of the unread_count listThreads
 *  gives each thread of `userId`'s DM list in `workspace`, every thread (not one page); 0 where the list answers 404 or
 *  403. */
export async function dmListUnread(
  access: CommunityAccessService,
  safety: CommunitySafetyService,
  dms: CommunityDmsRepository,
  workspace: CommunityWorkspace,
  userId: string,
): Promise<number> {
  const list = await dmListOf(access, safety, dms, workspace, userId, Number.POSITIVE_INFINITY);
  if (typeof list === 'string') return 0;
  const counts = await dms.unreadCounts(
    userId,
    list.rows.map((m) => m.dm_key ?? ''),
  );
  return [...counts.values()].reduce((sum, n) => sum + n, 0);
}

/**
 * 1:1 direct messages within a workspace.
 *
 * DM eligibility follows the established v1-2 tri-state contract. The
 * resolveDmEnabled above is a local mirror of the community.service.ts resolver,
 * kept byte-for-byte in sync; a future refactor will share a single
 * implementation. A membership's dm_enabled is nullable — null inherits the
 * workspace's dm_enabled_default, an explicit boolean overrides. The default
 * is ON (owner 203-D11, #203-E49: dm_enabled_default defaults true, and
 * 20270502011600 set every existing community true); an explicit false on a
 * membership is that person's own off, and a community set false is off.
 *
 * DEVIATION (surfaced as a blocker in the report): the brief specifies a
 * tri-state dm_policy (coach_only | members | disabled) on the workspace. No
 * such column exists in the v1-1 schema (only dm_enabled_default:boolean and the
 * per-membership dm_enabled:boolean?). Adding it would violate R69. This module
 * therefore enforces the boolean gate that DOES exist: the pair must be open by
 * assertDmOpen (both active members of the same workspace, or the workspace's
 * coach with their own current client who is one) AND have DMs effectively
 * enabled (the coach, who has no membership row, by the workspace default). The
 * coach_only/members distinction is the single thing that cannot be honoured
 * until the column lands; assertDmReadable() is the one place to relax this.
 *
 * A pair assertDmOpen does not open gets 404 (cross-tenant non-leak posture). The
 * workspace coach's thread list holds only their threads with their own current
 * clients. A disabled recipient yields 403 with an explicit code so the client
 * can render "this member has DMs off".
 */
@Injectable()
export class CommunityDmsService {
  constructor(
    private readonly access: CommunityAccessService,
    private readonly dms: CommunityDmsRepository,
    private readonly realtime: CommunityRealtimeService,
    private readonly communityPush: CommunityNotificationsService,
    private readonly safety: CommunitySafetyService,
  ) {}

  private messageView(
    m: CommunityMessage,
    parent: CommunityDmParentView | null,
  ): CommunityDmMessageView {
    return {
      id: m.id,
      thread_id: m.dm_key ?? '',
      sender_user_id: m.sender_id,
      recipient_user_id: m.recipient_user_id ?? '',
      body: m.deleted_at ? null : m.body,
      created_at: m.created_at.toISOString(),
      deleted: m.deleted_at !== null,
      parent,
    };
  }

  /**
   * DM-PARITY-REPLY-BE (plan row 5): each row's `parent`, built as space chat's chatOf builds it, inside the one DM:
   * the quoted message when it is live (quoteParents: this dm_key, not deleted), its sender's first name (no DM is
   * a space open to all clients, memberName's one full-name place) and its first QUOTE_CHARS characters (none for a
   * voice message); else the id and `gone` alone. Null for a row that answers nothing, and for a deleted row.
   */
  private async quotesFor(
    dmKey: string,
    rows: CommunityMessage[],
  ): Promise<(m: CommunityMessage) => CommunityDmParentView | null> {
    const ids = [
      ...new Set(
        rows.flatMap((m) => (m.parent_message_id && !m.deleted_at ? [m.parent_message_id] : [])),
      ),
    ];
    // A page or answer with no reply reads nothing more than before this row (no parent or name lookup).
    if (ids.length === 0) return () => null;
    const live = await this.dms.quoteParents(dmKey, ids);
    const parents = new Map(live.map((p) => [p.id, p]));
    const names = await this.dms.namesOf(live.map((p) => p.sender_id));
    return (m) => {
      if (!m.parent_message_id || m.deleted_at) return null;
      const p = parents.get(m.parent_message_id);
      if (!p) return { id: m.parent_message_id, ...GONE };
      const voice = p.kind === 'voice';
      return {
        id: p.id,
        gone: false,
        kind: p.kind,
        sender_name: memberFirstName(names.get(p.sender_id)),
        snippet: voice
          ? null
          : Array.from(p.body ?? '')
              .slice(0, QUOTE_CHARS)
              .join(''),
        voice_duration_ms: voice ? p.voice_duration_ms : null,
      };
    };
  }

  /** One row's answer, its quote included. */
  private async viewOne(dmKey: string, m: CommunityMessage): Promise<CommunityDmMessageView> {
    return this.messageView(m, (await this.quotesFor(dmKey, [m]))(m));
  }

  /**
   * DM-PARITY-REPLY-BE (plan row 5): a reply's parent, space chat's replyParent for one DM. The tapped message and
   * its thread's first message are each a live message of this DM (findInThread: the same dm_key, scope 'dm'); a
   * reply to a reply joins the first message's thread (one level). A missing, deleted or other place's message is
   * the message 404 (no new words). Asked after the DM rule (authoriseDm), so a block is refused first.
   */
  private async replyParent(
    dmKey: string,
    parentId: string | undefined,
  ): Promise<{ id: string; at: Date } | null> {
    if (!parentId) return null;
    const tapped = await this.liveParent(dmKey, parentId);
    const root = tapped.parent_message_id
      ? await this.liveParent(dmKey, tapped.parent_message_id)
      : tapped;
    return { id: root.id, at: root.created_at };
  }

  private async liveParent(dmKey: string, messageId: string): Promise<CommunityMessage> {
    const m = await this.dms.findInThread(dmKey, messageId);
    if (!m || m.deleted_at) throw new NotFoundException(MESSAGE_NOT_FOUND);
    return m;
  }

  private parsePage(limit: string | undefined): number {
    if (!limit) return DEFAULT_PAGE;
    const n = parseInt(limit, 10);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_PAGE;
    return Math.min(n, MAX_PAGE);
  }

  private parseBefore(before: string | undefined): Date | null {
    if (!before) return null;
    const d = new Date(before);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  /**
   * Authorise a DM between the caller and a recipient in a workspace. Throws 404
   * when assertDmOpen does not open the pair (non-leak), 403 if either side has
   * DMs disabled. Returns the stored id and the deterministic thread key.
   * DM-WS-ID-BE (LS-1253R1 C1): the route's id is only the lookup; the database reads other spellings of a uuid
   * (upper case, no hyphens, braces, urn:uuid:) as the same community, so everything after uses the stored row's id.
   */
  private async authoriseDm(
    workspaceId: string,
    sender: User,
    recipientId: string,
  ): Promise<{ workspaceId: string; dmKey: string }> {
    const workspace = await this.access.findWorkspace(workspaceId);
    if (!workspace) throw new NotFoundException(DM_NOT_FOUND);
    await assertDmReadable(this.access, this.safety, workspace, sender.id, recipientId);
    return {
      workspaceId: workspace.id,
      dmKey: CommunityDmsRepository.dmKey(workspace.id, sender.id, recipientId),
    };
  }

  async openThread(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
  ): Promise<CommunityDmThreadResponse> {
    const { workspaceId, dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    return CommunityDmThreadResponseSchema.parse({
      thread: {
        thread_id: dmKey,
        workspace_id: workspaceId,
        other_user_id: recipientId,
        other_display_name: null,
        created_at: null,
        last_message_at: null,
      },
    });
  }

  async send(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
    body: string,
    idempotencyKey?: string | null,
    parentId?: string,
  ): Promise<CommunityDmMessageResponse & { crisis_flag?: true }> {
    const { workspaceId, dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    // DM-PARITY-REPLY-BE: a reply stores its thread's first message (replyParent), as space chat does.
    const parent = await this.replyParent(dmKey, parentId);
    const screen = this.safety.screenText('dm', user.id, [body]);
    // SEND-ONCE-SERVER: a resend with the same Idempotency-Key (same author, same thread) answers with the first
    // message and repeats neither the realtime ping nor the push; the same key on other words is refused (409).
    const keyedId = idempotencyKey ? keyedSendId('dm', user.id, dmKey, idempotencyKey) : null;
    const sentBefore = keyedId ? await this.dms.findById(keyedId) : null;
    if (sentBefore)
      return {
        ...(await this.replay(sentBefore, user, dmKey, body, parent)),
        ...crisisField(screen),
      };
    const params = { workspaceId, dmKey, senderId: user.id, recipientId, body, parent };
    const { row: created, replayed } = keyedId
      ? await this.dms.createKeyedDm(keyedId, params)
      : { row: await this.dms.createDm(params), replayed: false };
    if (replayed)
      return {
        ...(await this.replay(created, user, dmKey, body, parent)),
        ...crisisField(screen),
      };
    // #200-S1 / FIX-1232R1 C1: staff are told right after the write, before any later step that can throw.
    void this.safety.alertStaff(screen, created.id);
    // v1-4 post-write tail (after gateDmRead, inside authoriseDm). Best-effort
    // realtime refetch ping to the RECIPIENT's private topic only — IDs only,
    // never the DM body (#24/#36). DMs have no dedicated broadcast event in the
    // v1-4 channel/event contract, so we reuse the message-created refetch
    // signal: the recipient pings → refetches the thread via authenticated REST.
    void this.realtime.broadcastCommunityEvent(
      { people: [recipientId] },
      COMMUNITY_BROADCAST_EVENTS.messageCreated,
      {
        id: created.id,
        cohortId: created.dm_key ?? dmKey,
        authorId: created.sender_id,
        createdAt: created.created_at.toISOString(),
      },
      { distinctId: recipientId, channelKind: 'user' },
    );
    // Push the recipient that they have a new DM. Gated behind
    // FEATURE_COMMUNITY_PUSH inside the service; idempotent per (kind,
    // recipient, thread, message).
    void this.communityPush.sendCommunityPush({
      recipientId,
      kind: NotificationKind.COMMUNITY_DM_RECEIVED,
      targetType: 'dm',
      targetId: created.id,
      deepLink: `tgp://community/dm/${user.id}?workspace=${workspaceId}`,
      otherUserId: created.sender_id,
      workspaceId,
    });
    const answer = CommunityDmMessageResponseSchema.parse({
      message: await this.viewOne(dmKey, created),
    });
    return { ...answer, ...crisisField(screen) };
  }

  /** SEND-ONCE-SERVER: the first DM under a key, answered again only for the same author, thread and words;
   *  DM-PARITY-REPLY-BE: and the same quoted message (space chat's replay rule). */
  private async replay(
    row: CommunityMessage,
    user: User,
    dmKey: string,
    body: string,
    parent: { id: string; at: Date } | null,
  ): Promise<CommunityDmMessageResponse> {
    const same =
      row.sender_id === user.id &&
      row.scope === 'dm' &&
      row.dm_key === dmKey &&
      row.body === body &&
      row.parent_message_id === (parent?.id ?? null);
    if (!same) throw new ConflictException(IDEMPOTENCY_KEY_REUSED);
    return CommunityDmMessageResponseSchema.parse({ message: await this.viewOne(dmKey, row) });
  }

  /**
   * DM-PARITY-REPLY-BE (203-D67, plan row 8): each person deletes their own DM message, as space chat's remove does
   * for its author: deleted_at set and hidden (softDelete), removed_by stays null, so the message drops from both
   * people's lists (listThread). The DM rule first (authoriseDm: a block either way is its 403); then a message of
   * this DM (findInThread), else the message 404; the other person's message is 403 not_author. One already
   * deleted answers the same again and does nothing else. Both people get one ids-only refetch ping (the DM's
   * message-created signal, as send), never the words.
   */
  async remove(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
    messageId: string,
  ): Promise<CommunityDmMessageResponse> {
    const { dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    const m = await this.dms.findInThread(dmKey, messageId);
    if (!m) throw new NotFoundException(MESSAGE_NOT_FOUND);
    if (m.sender_id !== user.id) throw new ForbiddenException(NOT_AUTHOR);
    if (m.deleted_at) {
      return CommunityDmMessageResponseSchema.parse({ message: this.messageView(m, null) });
    }
    const deleted = await this.dms.softDelete(m);
    void this.realtime.broadcastCommunityEvent(
      { people: [user.id, recipientId] },
      COMMUNITY_BROADCAST_EVENTS.messageCreated,
      {
        id: deleted.id,
        cohortId: deleted.dm_key ?? dmKey,
        authorId: deleted.sender_id,
        createdAt: deleted.created_at.toISOString(),
      },
      { distinctId: user.id, channelKind: 'user' },
    );
    return CommunityDmMessageResponseSchema.parse({ message: this.messageView(deleted, null) });
  }

  /** DM-PARITY-READ-BE (203-D67): GET .../dms/:recipientId/read, space chat's getRead for one DM: the caller's read
   *  line, nulls before their first read. The DM rule first (authoriseDm: 404 when it does not open the pair, 403 DMs
   *  off, 403 blocked_by_you / blocked_by_them). */
  async getRead(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
  ): Promise<CommunityDmReadView> {
    const { dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    return this.readView(user.id, dmKey);
  }

  /** DM-PARITY-READ-BE: POST .../dms/:recipientId/read { message_id }, space chat's markRead for one DM: moves the
   *  caller's line to a live message of this DM, either person's (findInThread and not deleted; a deleted or removed
   *  message, another place's or an unknown id is the message 404), never backwards (the repository's SQL). The DM rule
   *  first, as getRead. Answers the line as it stands. */
  async markRead(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
    messageId: string,
  ): Promise<CommunityDmReadView> {
    const { dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    const m = await this.dms.findInThread(dmKey, messageId);
    if (!m || m.deleted_at) throw new NotFoundException(MESSAGE_NOT_FOUND);
    await this.dms.markRead(user.id, dmKey, m.id);
    return this.readView(user.id, dmKey);
  }

  private async readView(userId: string, dmKey: string): Promise<CommunityDmReadView> {
    const row = await this.dms.readOf(userId, dmKey);
    return CommunityDmReadSchema.parse({
      last_read_at: row?.last_read_at?.toISOString() ?? null,
      last_read_message_id: row?.last_read_message_id ?? null,
    });
  }

  async listThread(
    user: User,
    typedWorkspaceId: string,
    recipientId: string,
    query: { before?: string; limit?: string },
  ): Promise<CommunityDmMessageListResponse> {
    const { dmKey } = await this.authoriseDm(typedWorkspaceId, user, recipientId);
    const rows = await this.dms.listThread({
      dmKey,
      before: this.parseBefore(query.before),
      limit: this.parsePage(query.limit),
    });
    const quote = await this.quotesFor(dmKey, rows);
    return CommunityDmMessageListResponseSchema.parse({
      messages: rows.map((m) => this.messageView(m, quote(m))),
    });
  }

  async listThreads(
    user: User,
    typedWorkspaceId: string,
    query: { limit?: string },
  ): Promise<CommunityDmThreadListResponse> {
    // DM-WS-ID-BE: the route's id is only the lookup; every read below takes the stored id (authoriseDm's rule).
    const workspace = await this.access.findWorkspace(typedWorkspaceId);
    if (!workspace) throw new NotFoundException(DM_NOT_FOUND);
    const list = await dmListOf(
      this.access,
      this.safety,
      this.dms,
      workspace,
      user.id,
      this.parsePage(query.limit),
    );
    if (list === 'not_found') throw new NotFoundException(DM_NOT_FOUND);
    if (list === 'off') throw new ForbiddenException(DM_DISABLED);
    const { coach, rows: visible } = list;
    const other = (m: CommunityMessage) =>
      m.sender_id === user.id ? m.recipient_user_id : m.sender_id;
    // COMMUNITY-DM-FORMER-REACH-BE: the workspace coach's own list names each row's other person (their stored name,
    // trimmed; null when blank or absent), former clients included; nobody else's list carries a name.
    // DM-PARITY-READ-BE: each listed thread's unread count for the caller, asked once for the listed threads only.
    const [names, unread] = await Promise.all([
      coach
        ? this.dms.namesOf(visible.map((m) => other(m) ?? ''))
        : Promise.resolve(new Map<string, string>()),
      this.dms.unreadCounts(
        user.id,
        visible.map((m) => m.dm_key ?? ''),
      ),
    ]);
    return CommunityDmThreadListResponseSchema.parse({
      threads: visible.map((m) => ({
        thread_id: m.dm_key ?? '',
        workspace_id: m.workspace_id,
        other_user_id: m.sender_id === user.id ? (m.recipient_user_id ?? '') : m.sender_id,
        other_display_name: names.get(other(m) ?? '') ?? null,
        created_at: null,
        last_message_at: m.created_at.toISOString(),
        unread_count: unread.get(m.dm_key ?? '') ?? 0,
      })),
    });
  }
}
