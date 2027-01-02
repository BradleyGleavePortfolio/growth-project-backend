import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { CommunityCohort, CommunityMessage, User } from '@prisma/client';
import { z } from 'zod';
import { CommunityAccessService } from '../community-access.service';
import { CommunityRealtimeService } from '../realtime/community-realtime.service';
import { spacePushOn } from '../space-push/space-push-policy';
import { CommunitySpacePushService } from '../space-push/community-space-push.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../community-events';
import { MessageRemovedPayloadSchema } from '../realtime/community-realtime.types';
import { RemovedBySchema } from '../voice/community-voice.service';
import { type ChatVoiceNote, CommunityMessagesRepository } from './community-messages.repository';
import { PlanContextService, planTagsEnabled } from '../plan-context/plan-context.service';
import { acksEnabled } from '../ack/ack.feature';
import { buildSlaSnapshot } from '../ack/sla';
import type { MessageAckEnvelope } from '../dto/community-message.dto';
import { PlanContextTag, PlanContextTagSchema } from '../plan-context/plan-context.dto';
import {
  CommunityMessageListResponse,
  CommunityMessageListResponseSchema,
  CommunityMessageResponse,
  CommunityMessageResponseSchema,
  CommunityMessageSchema,
  CommunityMessageView,
} from '../dto/community-message.dto';
import {
  type CrisisScreen,
  CommunitySafetyService,
  crisisField,
} from '../safety/community-safety.service';
import { placeOf } from '../community-space-access';
import { assertSpaceTakesReplies, threadOnly } from '../space-replies';
import { memberName } from '../member-display-name';
import { CommunityNotificationsService } from '../notifications/community-notifications.service';
import { NotificationKind } from '../../notifications/notification-kind';
import { describeFailure } from '../../observability/log-pii';
import {
  CommunityImageStore,
  communityImagesEnabled,
  IMAGE_READ_TTL_SEC,
  isOwnImage,
  isPublishableImageKey,
  sentImageKey,
} from '../images/community-image-store';
import { AiEgressService } from '../../ai-egress/ai-egress.service';
import { assertCaptionAllowed, assertPhotoAllowed } from '../images/community-photo-check';
import { IDEMPOTENCY_KEY_REUSED, keyedMessageId } from './message-idempotency';
import {
  type AskedPlace,
  inFirstNames,
  inReadersNames,
  type MessageMention,
  mentionsOn,
} from './community-message-mentions';
import { type MessageExtras, messageExtras } from './community-message-extras';
import {
  type CoachExtras,
  coachExtras,
  pinAuthor,
  pinPlace,
  pinView,
} from './community-space-pin.service';
import { ProfilePictureService } from '../../profile-picture/profile-picture.service';

/** SC-BE3: a photo message as the send route takes it. */
export interface ImageSend {
  key: string;
  width: number;
  height: number;
}
type ChatImage = NonNullable<CommunityMessageView['image']>;
const IMAGE_REJECTED = (code: string) =>
  new UnprocessableEntityException({ error: 'invalid_image', code });

const EDIT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

const NOT_FOUND = {
  error: 'not_found',
  code: 'community.message.not_found',
} as const;

/** SC-BE1: how much of the answered message a reply quotes. */
const QUOTE_CHARS = 120;

/** CHAT-PIN-BE: what the photo check reads of a titled photo: the title above its caption. */
const titled = (title: string | null | undefined, caption: string): string =>
  title ? `${title}\n${caption}` : caption;

/** SC-BE1: a quote of a message the viewer may no longer see says only that. */
const GONE = {
  gone: true,
  kind: null,
  sender_name: null,
  title: null,
  snippet: null,
  voice_duration_ms: null,
} as const;

/**
 * REMOVED-BY-BE (#174-4): a space row may be a coach's removal, kept as a
 * placeholder with `removed_at` and `removed_by` (absent on every other row).
 * Kept here, next to the only code that builds them, as the message DTO file
 * belongs to another lane.
 */
export const MessageRowSchema = CommunityMessageSchema.extend({
  removed_at: z.string().datetime().optional(),
  removed_by: RemovedBySchema.optional(),
}).strict();
type MessageRow = z.infer<typeof MessageRowSchema>;
const MessageRowResponseSchema = CommunityMessageResponseSchema.extend({
  message: MessageRowSchema,
}).strict();
const MessageRowListSchema = CommunityMessageListResponseSchema.extend({
  messages: z.array(MessageRowSchema),
}).strict();
type RemovedBy = z.infer<typeof RemovedBySchema>;

/** A coach's removal of someone else's message (a placeholder), not an author's delete. */
function coachRemoved(
  m: CommunityMessage,
): m is CommunityMessage & { deleted_at: Date; removed_by_user_id: string } {
  return !!m.deleted_at && !!m.removed_by_user_id;
}

/** SC-BE1: the sender and reply quote a space chat read adds to one row (REMOVED-BY-BE: and who removed it). */
type ChatOf = (
  m: CommunityMessage,
) => Pick<CommunityMessageView, 'sender' | 'parent'> & { removed_by?: RemovedBy };

/**
 * Cohort-channel messages (group chat within a cohort).
 *
 * Authorization mirrors the v1-2 doctrine: a caller who is not an active member
 * of the cohort (nor its coach/owner) gets 404 — never 403 — so a foreign
 * cohort id can't be probed for existence (cross-tenant leak gate).
 *
 * Edit/delete rules (brief §Messages):
 *  - PATCH: author only, within 5 minutes of creation.
 *  - DELETE: author, OR the workspace coach (moderator), OR platform owner.
 */
@Injectable()
export class CommunityMessagesService {
  private readonly logger = new Logger(CommunityMessagesService.name);

  // PROFILE-PICTURE-BE: always there in the app (ProfilePictureModule is global); without it: no pictures.
  @Optional() @Inject(ProfilePictureService) private readonly pictures?: ProfilePictureService;

  constructor(
    private readonly access: CommunityAccessService,
    private readonly repo: CommunityMessagesRepository,
    private readonly realtime: CommunityRealtimeService,
    private readonly planContext: PlanContextService,
    private readonly safety: CommunitySafetyService,
    private readonly communityPush: CommunityNotificationsService,
    // SC-BE3: photo storage (optional so the positional test constructions
    // keep working; a photo send without it is 503).
    @Optional() private readonly images?: CommunityImageStore,
    @Optional() private readonly spacePush?: CommunitySpacePushService,
    // PHOTO-CHECK-BE: the photo check's egress. The server always has it (the
    // AI egress module is global; pinned in community-photo-check.e2e.spec.ts);
    // only b#1139's hand-built test services leave it out. Kept after main's
    // spacePush so the positional test constructions keep their slots.
    @Optional() private readonly egress?: AiEgressService,
  ) {}

  /**
   * #172-5 op 2: a photo or caption refused for self-harm intent or
   * instructions alerts the people who lead the space and the sender's own
   * coach, at most once per send or edit (CommunitySafetyService.alertLeaders).
   * It counts for a caption that matched the crisis check too. Rides
   * FEATURE_COMMUNITY_IMAGES; the refusal stands either way.
   */
  private async alertOfPhoto(screen: CrisisScreen): Promise<void> {
    if (!communityImagesEnabled()) return;
    if (await this.safety.alertLeaders('community_photo_safety', screen)) screen.alert = false;
  }

  private view(
    m: CommunityMessage,
    voice?: Map<string, ChatVoiceNote>,
    chat?: ChatOf,
    images?: Map<string, ChatImage>,
    mentions?: Map<string, MessageMention[]>,
  ): MessageRow {
    if (coachRemoved(m) && chat) return this.placeholder(m, chat, true);
    const named = inReadersNames(m.body ?? '', (!m.deleted_at && mentions?.get(m.id)) || []);
    return {
      id: m.id,
      cohort_id: m.cohort_id,
      sender_user_id: m.sender_id,
      title: (!m.deleted_at && m.title) || null, // CHAT-PIN-BE
      body: m.deleted_at || m.body === null ? null : named.body,
      kind: m.kind,
      created_at: m.created_at.toISOString(),
      updated_at: m.updated_at.toISOString(),
      edited: m.updated_at.getTime() - m.created_at.getTime() > 1000,
      deleted: m.deleted_at !== null,
      plan_context: this.viewPlanContext(m.plan_context_payload),
      // v2-2: attach the coach ack envelope ONLY when FEATURE_COMMUNITY_ACKS is
      // on. When off, the key is omitted entirely (spread of undefined adds no
      // key) so the v1-6/v2-1 response shape is preserved byte-for-byte
      // (kill-switch / back-compat invariant).
      ...(acksEnabled() ? { ack: this.viewAck(m) } : {}),
      parent_message_id: m.parent_message_id ?? null,
      voice_note: (!m.deleted_at && voice?.get(m.id)) || null,
      ...(chat ? chat(m) : {}),
      // SC-BE3: only on kind 'image' rows (other shapes are unchanged).
      ...(m.kind === 'image' ? { image: (!m.deleted_at && images?.get(m.id)) || null } : {}),
      // COMMUNITY-MENTIONS-BE (R1): whom it names and where; [] with the switch off (no map) and on a deleted row.
      mentions: named.mentions,
      // THREADS-BE: only on a reply that stands in its thread alone; every other row is as before.
      ...(m.in_space === false ? { also_to_space: false } : {}),
    };
  }

  /**
   * REMOVED-BY-BE (#174-4): a coach-removed row keeps its place: who sent it
   * and when, and when and by whom it was removed. No words, voice note,
   * photo, reply quote, plan tag or ack. `withSender` false = the delete
   * answer, which has no sender today.
   */
  private placeholder(
    m: CommunityMessage & { deleted_at: Date; removed_by_user_id: string },
    chat: ChatOf,
    withSender: boolean,
  ): MessageRow {
    const row = chat(m);
    return {
      id: m.id,
      cohort_id: m.cohort_id,
      sender_user_id: m.sender_id,
      title: null,
      body: null,
      kind: m.kind,
      created_at: m.created_at.toISOString(),
      updated_at: m.updated_at.toISOString(),
      edited: false,
      deleted: true,
      plan_context: null,
      parent_message_id: m.parent_message_id ?? null,
      voice_note: null,
      ...(withSender ? { sender: row.sender, parent: null } : {}),
      ...(m.kind === 'image' ? { image: null } : {}),
      mentions: [],
      removed_at: m.deleted_at.toISOString(),
      removed_by: row.removed_by ?? { role: 'coach', user_id: m.removed_by_user_id, name: '' },
    };
  }

  /** SC-BE3: this page's live photos, each with a short-lived signed read URL. */
  private async imagesOf(rows: CommunityMessage[]): Promise<Map<string, ChatImage>> {
    const live = new Map(
      rows.filter((m) => m.kind === 'image' && !m.deleted_at).map((m) => [m.id, m]),
    );
    if (live.size === 0) return new Map();
    const expires_at = new Date(Date.now() + IMAGE_READ_TTL_SEC * 1000).toISOString();
    // FX-1139 B2: only the message's own photo (its sender, its space) is signed.
    const found = (await this.repo.imagesFor([...live.keys()])).filter((i) =>
      isOwnImage(live.get(i.message_id), i),
    );
    const sign = async (key: string, owner: string) =>
      (await this.images?.createSignedDownload(key, IMAGE_READ_TTL_SEC, owner)) ?? null;
    return new Map(
      await Promise.all(
        found.map(
          async (i) =>
            [
              i.message_id,
              {
                url: await sign(i.storage_key, i.author_id),
                width: i.width,
                height: i.height,
                expires_at,
              },
            ] as const,
        ),
      ),
    );
  }

  /**
   * SC-BE3: write a photo message. Flag off is 422. The key must be one this
   * server minted for this sender in this space (10 minutes); the object must
   * be at that key, JPEG and within 10 MB, else 422. Storage down is 503.
   * FX-1139: the rows and the copy to the sent key commit together.
   * FR-1139 (Sol C): a validated plan tag is stored, as on a text message.
   * PHOTO-GPS: a photo that carries a location is 422 community.image.has_location,
   * nothing is written and its upload is erased now; if that erase fails, the
   * upload's erasure row (recorded when its link was signed) erases it at link death.
   */
  private async createImage(
    user: User,
    cohort: CommunityCohort,
    body: string,
    parent: { id: string; at: Date } | null,
    image: ImageSend,
    planContext: PlanContextTag | null,
    keyedId: string | null,
    screen: CrisisScreen,
    mentions: readonly AskedPlace[] | undefined,
    extras: { title?: string | null; pin?: boolean; inSpace?: false },
  ): Promise<{ row: CommunityMessage; replayed: boolean }> {
    if (!communityImagesEnabled()) throw IMAGE_REJECTED('community.image.disabled');
    if (!isPublishableImageKey(image.key, user.id, cohort.id))
      throw IMAGE_REJECTED('community.image.key_invalid');
    const images = this.images;
    if (!images)
      throw new ServiceUnavailableException({
        error: 'unavailable',
        code: 'community.image.storage_unavailable',
      });
    const { result, size } = await images.check(image.key, user.id);
    if (result === 'unavailable') {
      throw new ServiceUnavailableException({
        error: 'unavailable',
        code: 'community.image.storage_unavailable',
      });
    }
    if (
      result === 'has_location' &&
      (await images.removeObjects([image.key]).catch(() => ({ failed: true }))).failed
    ) {
      this.logger.warn('community.image outcome=has_location erase=deferred_to_link_expiry');
    }
    if (result !== 'ok') throw IMAGE_REJECTED(`community.image.${result}`);
    if (this.egress) {
      const egress = this.egress;
      await this.safety.crisisOnPhotoRefusal(screen, () =>
        assertPhotoAllowed(
          egress,
          images,
          image.key,
          user.id,
          size,
          titled(extras.title, body),
          () => this.alertOfPhoto(screen),
        ),
      );
    }
    const params = {
      workspaceId: cohort.workspace_id,
      cohortId: cohort.id,
      senderId: user.id,
      body,
      planContext,
      parent,
      mentions,
      ...extras,
      image: { key: image.key, width: image.width, height: image.height, sizeBytes: size },
      publish: () => images.publish(image.key),
    };
    try {
      // FR-1144B (Sol B1): a keyed photo is written by the text rule (a racing resend gets the first message).
      if (keyedId) return await this.repo.createKeyedImageMessage(keyedId, params);
      return { row: await this.repo.createImageMessage(params), replayed: false };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw IMAGE_REJECTED('community.image.key_used');
      throw e;
    }
  }

  /**
   * COMMUNITY-MENTIONS-BE: whom these rows name and where, as `user` may see them now (community-message-mentions.ts);
   * no map with the switch off (each row answers []). A deleted or removed row, or any row read from `outside` the
   * space (Rule D), names nobody.
   */
  private async mentionsOf(
    user: User,
    cohort: CommunityCohort,
    rows: CommunityMessage[],
    outside = false,
  ): Promise<Map<string, MessageMention[]> | undefined> {
    if (!mentionsOn()) return undefined;
    const live = outside ? [] : rows.filter((m) => !m.deleted_at).map((m) => m.id);
    return this.repo.mentionsFor(user.id, cohort.workspace_id, live);
  }

  /**
   * SC-BE1: who sent each row and what each reply answers, as this viewer may
   * see them, in one batch per page. Names follow the voice note rule
   * (memberName with fullNamesFor). A parent that is deleted or removed, whose
   * author is blocked either way, or whose author left reads `gone` and nothing
   * else: no words, name or length.
   */
  private async chatOf(
    user: User,
    cohort: CommunityCohort,
    rows: CommunityMessage[],
    outside = false,
  ): Promise<ChatOf> {
    const [x, pictures] = await Promise.all([
      this.repo.chatExtras(user.id, cohort.workspace_id, cohort.id, rows),
      this.pictures?.linksFor(
        user.id,
        rows.map((m) => m.sender_id),
        true,
      ),
    ]);
    // Rule D (FR-1173R2): a reader `outside` the space sees a quoted message only when it is also a row of theirs to
    // read (its author their client too); anyone else's words and photo read as gone.
    const mine = outside
      ? await this.repo.clientsAmong(
          user.id,
          x.parents.map((p) => p.sender_id),
        )
      : null;
    const live = x.parents.filter(
      (p) => !p.deleted_at && p.plan_context_type === null && (!mine || mine.has(p.sender_id)),
    );
    const parents = new Map(
      (await this.safety.filterBlocked(user.id, live, (p) => p.sender_id, placeOf)).map((p) => [
        p.id,
        p,
      ]),
    );
    const parentImages = await this.imagesOf([...parents.values()]); // FR-1139 (Opus C2): a quoted photo, signed
    const nameOf = (space: string | null, id: string) =>
      memberName(x.people.get(id)?.name, x.fullName(space, id));
    const name = (m: CommunityMessage) => nameOf(m.cohort_id, m.sender_id);
    return (m) => {
      const p = m.parent_message_id ? parents.get(m.parent_message_id) : undefined;
      const voice = p?.kind === 'voice';
      return {
        ...(coachRemoved(m)
          ? {
              removed_by: {
                role: 'coach' as const,
                user_id: m.removed_by_user_id,
                name: nameOf(m.cohort_id, m.removed_by_user_id),
              },
            }
          : {}),
        sender: {
          id: m.sender_id,
          name: name(m),
          avatar_url: pictures?.get(m.sender_id) ?? null,
          is_coach: m.sender_id === x.coachId,
        },
        parent: !m.parent_message_id
          ? null
          : p
            ? {
                id: p.id,
                gone: false,
                kind: p.kind,
                sender_name: name(p),
                title: p.title ?? null, // the announcement a reply answers, by its title
                snippet: voice
                  ? null
                  : Array.from(p.body ?? '')
                      .slice(0, QUOTE_CHARS)
                      .join(''),
                voice_duration_ms: voice ? p.voice_duration_ms : null,
                ...(p.kind === 'image' ? { image: parentImages.get(p.id) ?? null } : {}),
              }
            : { id: m.parent_message_id, ...GONE },
      };
    };
  }

  /**
   * SC-BE1: a text reply. The tapped message and its thread's first message are
   * each a live plain chat message in the same space whose author the caller can
   * see (blocks and bans, #168-4); a reply to a reply joins the first message's
   * thread (one level). A missing or hidden one is the message 404 (no new
   * words). In a coach-only space a member answers only a thread the coach
   * started (plan §3); any other thread needs the start right (403).
   * app.community_voice_reply (20270502009000) holds direct writes to the same.
   */
  private async replyParent(
    user: User,
    cohort: CommunityCohort,
    parentId: string | undefined,
  ): Promise<{ id: string; at: Date } | null> {
    if (!parentId) return null;
    // COACH-SPACE-SETTINGS-BE: a space with Replies in threads off takes no reply (403), whoever sends it.
    assertSpaceTakesReplies(cohort);
    const tapped = await this.liveParent(user, cohort.id, parentId);
    const root = tapped.parent_message_id
      ? await this.liveParent(user, cohort.id, tapped.parent_message_id)
      : tapped;
    const open =
      cohort.posting_policy !== 'coach' ||
      (await this.access.isWorkspaceCoach(cohort.workspace_id, root.sender_id, true));
    if (!open) await this.access.assertCanPost(cohort, user);
    return { id: root.id, at: root.created_at };
  }

  private async liveParent(
    user: User,
    cohortId: string,
    messageId: string,
  ): Promise<CommunityMessage> {
    const m = await this.repo.findById(messageId);
    if (
      !m ||
      m.scope !== 'cohort' ||
      m.cohort_id !== cohortId ||
      m.deleted_at ||
      m.plan_context_type !== null
    ) {
      throw new NotFoundException(NOT_FOUND);
    }
    await this.safety.assertVisibleTo(user.id, m.sender_id, NOT_FOUND, placeOf(m));
    return m;
  }

  /** VOICE-BE: the voice notes behind this page's live voice messages (one read; none for text). */
  private async voiceOf(user: User, rows: CommunityMessage[]): Promise<Map<string, ChatVoiceNote>> {
    const ids = rows.filter((m) => m.kind === 'voice' && !m.deleted_at).map((m) => m.id);
    return ids.length > 0 ? this.repo.voiceNotesFor(ids, user.id) : new Map();
  }

  /**
   * v2-2: project the persisted coach_*_at columns into the optional ack
   * envelope shown TO the client. The SLA state is derived at read time from
   * the message receipt (created_at) vs the configured thresholds; the
   * timestamps mirror the existing columns (null when un-stamped). Read-only —
   * a read NEVER mutates ack state.
   */
  private viewAck(m: CommunityMessage): MessageAckEnvelope {
    return {
      seen_at: m.coach_seen_at ? m.coach_seen_at.toISOString() : null,
      acked_at: m.coach_acked_at ? m.coach_acked_at.toISOString() : null,
      replied_at: m.coach_replied_at ? m.coach_replied_at.toISOString() : null,
      sla_state: buildSlaSnapshot({ receivedAt: m.created_at }).sla_state,
    };
  }

  /**
   * Project the persisted plan_context_payload JsonB back into the typed tag
   * for the response. A row written before v2-1, or with the flag off, has a
   * null payload. We re-validate through PlanContextTagSchema so a row that
   * somehow holds a malformed payload surfaces as null rather than leaking an
   * unvalidated shape (defence-in-depth at the read boundary).
   */
  private viewPlanContext(payload: unknown): PlanContextTag | null {
    if (payload == null) return null;
    const parsed = PlanContextTagSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Resolve an incoming raw plan_context field into a validated tag to persist.
   *
   * Flag OFF: every incoming tag is dropped (returns null) with an INFO log
   *   carrying reason "flag_off_drop" — the send still succeeds (brief contract).
   * Flag ON, no field: returns null (untagged message).
   * Flag ON, field present: parsed by Zod (malformed → 422), then
   *   PlanContextService.validate() applies the existence + ownership gate
   *   (missing → 422, foreign coach → 403).
   */
  private async resolveIncomingPlanContext(
    user: User,
    raw: unknown,
  ): Promise<PlanContextTag | null> {
    if (raw == null) return null;
    if (!planTagsEnabled()) {
      this.logger.log(`dropping plan_context on send reason=flag_off_drop sender=${user.id}`);
      return null;
    }
    const parsed = PlanContextTagSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UnprocessableEntityException({
        error: 'unprocessable_entity',
        code: 'community.plan_context.malformed',
        message: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    return this.planContext.validate(user, parsed.data);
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

  async send(
    user: User,
    cohortId: string,
    typed: string,
    planContextRaw?: unknown,
    parentId?: string,
    image?: ImageSend,
    highAlert?: boolean,
    idempotencyKey?: string | null,
    mentioned?: readonly AskedPlace[],
    asked?: CoachExtras & { also_to_space?: boolean | null },
  ): Promise<CommunityMessageResponse & { high_alert_reach?: number; crisis_flag?: true }> {
    const cohort = await this.access.findCohort(cohortId);
    // Treat a missing cohort and an unauthorised cohort identically (404).
    if (!cohort || !(await this.access.canAccessCohort(cohort, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    // C6-B1: a section takes no messages; a coach-only space only the coach's.
    // SC-BE1: there a member may still reply to the coach's thread.
    if (!parentId || cohort.kind === 'section') await this.access.assertCanPost(cohort, user);
    // CHAT-PIN-BE: a title and a pin are the space's coach's, on a first message; null when neither is asked for.
    const coach = await coachExtras(this.access, cohort, user.id, !!parentId, asked);
    const title = coach?.title ?? null;
    // THREADS-BE: a reply that stands in its thread alone; the row says so only then.
    const alone = threadOnly(asked?.also_to_space, !!parentId);
    const extras = { ...coach, ...(alone ? { inSpace: false as const } : {}) };
    const parent = await this.replyParent(user, cohort, parentId);
    // From here on the words as they are stored: checked, compared on a resend and written alike.
    const { body, places } = inFirstNames(typed, mentioned);
    // Apple 1.2: objectionable-content filter before anything is written; #200-S1: and the crisis check. The title
    // is words like the body's.
    const screen = this.safety.screenText(user.id, [cohort.workspace_id, cohort.id], [title, body]);
    // v2-1: validate + authorize any attached plan-context tag BEFORE the write
    // (flag-off drops it; malformed → 422; missing entity → 422; foreign → 403).
    const planContext = await this.resolveIncomingPlanContext(user, planContextRaw);
    // SC-PUSH: a High alert only from the space's coach, at most 3 there a day. Opus C-6: with the space
    // switch off it does nothing (no mark, no count against the 3, no reach). FR-1168R2 C1: a reply's reach
    // is its thread's (who left that thread is not rung).
    const alert =
      highAlert && this.spacePush && spacePushOn()
        ? await this.spacePush.highAlertAllowance(user.id, cohort, parent?.id ?? null)
        : null;
    // FX-IDEM: a resend with the same Idempotency-Key (same author, same space; text, photo, reply or High alert)
    // answers with the first message and repeats none of the side effects below (High alert mark, coach-replied
    // stamp, realtime ping, push); the same key on a different message is refused. FR-1144B (Sol B1, B2): the first
    // message is looked up before the daily High alert limit and before the photo's upload is checked again, so
    // only a new message counts against the 3 and an upload is used once.
    const keyedId = idempotencyKey ? keyedMessageId(user.id, cohort.id, idempotencyKey) : null;
    const sentBefore = keyedId ? await this.repo.findById(keyedId) : null;
    if (sentBefore)
      return this.replay(
        sentBefore,
        user,
        cohort,
        title,
        body,
        parent,
        image,
        alert,
        screen,
        alone,
      );
    if (alert && alert.used_today >= alert.limit) {
      throw new HttpException(
        { code: 'community.high_alert.limit', limit: alert.limit },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // COMMUNITY-MENTIONS-BE (R1): only after the replay check (a resend answers what was stored, never these
    // places); with the switch off they are ignored and nothing is stored.
    const mentions = mentionsOn() && places?.length ? places : undefined;
    const data = {
      workspaceId: cohort.workspace_id,
      cohortId: cohort.id,
      senderId: user.id,
      body,
      planContext,
      parent,
      mentions,
      ...extras,
    };
    const { row: created, replayed } = image
      ? await this.createImage(
          user,
          cohort,
          body,
          parent,
          image,
          planContext,
          keyedId,
          screen,
          mentions,
          extras,
        )
      : keyedId
        ? await this.repo.createKeyedCohortMessage(keyedId, data)
        : { row: await this.repo.createCohortMessage(data), replayed: false };
    if (replayed)
      return this.replay(created, user, cohort, title, body, parent, image, alert, screen, alone);
    // #200-S1 / FIX-1232R1 C1: the alert goes right after the write, before any later step that can throw.
    this.safety.alertOfText(screen);
    if (alert) await this.spacePush?.markHighAlert(created.id);
    // v1-6 coach-inbox producer: a coach/owner message into the cohort answers
    // the cohort's outstanding client messages, so stamp coach_replied_at on
    // them (the inbox message arm keys "unanswered" off that column). Bounded to
    // the write result's cohort_id (never request params), to client senders and
    // to rows this sender can read.
    if (user.role === 'coach' || user.role === 'owner') {
      await this.repo.markCohortClientMessagesReplied({
        cohortId: created.cohort_id ?? cohort.id,
        repliedAt: created.created_at,
        viewerId: user.id,
      });
    }
    // v1-4 post-write tail: best-effort realtime ping (IDs only) to everyone who
    // may read the space now. The space comes from the WRITE RESULT's cohort_id
    // (never request params) so a foreign cohortId cannot mis-route it (#5 IDOR).
    // void-prefixed fire-and-forget — never blocks or fails the write (#24).
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: created.workspace_id, cohortId: created.cohort_id ?? cohort.id },
      COMMUNITY_BROADCAST_EVENTS.messageCreated,
      {
        id: created.id,
        cohortId: created.cohort_id ?? cohort.id,
        authorId: created.sender_id,
        createdAt: created.created_at.toISOString(),
      },
      { distinctId: created.sender_id, channelKind: 'cohort' },
    );
    // C-S-PUSH-4: tell the other members about the new group message. Fire-and-
    // forget after the write; never blocks or fails the send.
    void this.pushCohortMessage(created, cohort.workspace_id, created.cohort_id ?? cohort.id);
    const sent = CommunityMessageResponseSchema.parse({
      message: this.view(
        created,
        undefined,
        undefined,
        await this.imagesOf([created]),
        await this.mentionsOf(user, cohort, [created]),
      ),
    });
    return { ...sent, ...(alert ? { high_alert_reach: alert.reach } : {}), ...crisisField(screen) };
  }

  /** FX-IDEM: the answer to a resend; its first message if it is that message (author, space, kind, title, words,
   * thread, also to the space or not and, for a photo, the same upload), else 409 idempotency_key_reused. CHAT-PIN-BE: a resend pins nothing (the
   * first write did, and the coach may have pinned another message since). A deleted message keeps no title. */
  private async replay(
    row: CommunityMessage,
    user: User,
    cohort: CommunityCohort,
    title: string | null,
    body: string,
    parent: { id: string; at: Date } | null,
    image: ImageSend | undefined,
    alert: { reach: number } | null,
    screen: CrisisScreen,
    alone: boolean,
  ): Promise<CommunityMessageResponse & { high_alert_reach?: number; crisis_flag?: true }> {
    const photo =
      !image || (await this.repo.imagesFor([row.id]))[0]?.storage_key === sentImageKey(image.key);
    const same =
      row.sender_id === user.id &&
      row.cohort_id === cohort.id &&
      row.kind === (image ? 'image' : 'text') &&
      (!!row.deleted_at || (row.title ?? null) === title) &&
      row.body === body &&
      row.parent_message_id === (parent?.id ?? null) &&
      (row.in_space === false) === alone &&
      photo;
    if (!same) throw new ConflictException(IDEMPOTENCY_KEY_REUSED);
    const first = CommunityMessageResponseSchema.parse({
      message: this.view(
        row,
        undefined,
        undefined,
        await this.imagesOf([row]),
        await this.mentionsOf(user, cohort, [row]),
      ),
    });
    return {
      ...first,
      ...(alert && row.high_alert ? { high_alert_reach: alert.reach } : {}),
      ...crisisField(screen),
    };
  }

  /**
   * Group chat push (C-S-PUSH-4): one COMMUNITY_MESSAGE_RECEIVED push per
   * other active, unbanned member of the cohort, through the existing
   * sendCommunityPush (flag, "Mute all notifications", token and lock-screen
   * privacy gates live there; the body is the fixed safe string, never the
   * message text). Skips both sides of a block with the sender and members
   * whose cohort notify level is "quiet". Recipients come from the write
   * result's cohort, never request params.
   */
  private async pushCohortMessage(
    created: CommunityMessage,
    workspaceId: string,
    cohortId: string,
  ): Promise<void> {
    try {
      // SC-PUSH: with the space push on, it alone tells the space (one collapsing notification).
      if (!this.communityPush.pushEnabled() || spacePushOn()) return;
      const members = await this.repo.listCohortPushRecipients({
        workspaceId,
        cohortId,
        senderId: created.sender_id,
      });
      if (members.length === 0) return;
      const hidden = await this.safety.hiddenFromViewer(created.sender_id);
      for (const m of members) {
        if (hidden.has(m.user_id) || m.notify_level === 'quiet') continue;
        void this.communityPush.sendCommunityPush({
          recipientId: m.user_id,
          kind: NotificationKind.COMMUNITY_MESSAGE_RECEIVED,
          targetType: 'message',
          targetId: created.id,
          deepLink: `tgp://community/cohorts/${cohortId}`,
          otherUserId: created.sender_id,
          workspaceId,
        });
      }
    } catch (err) {
      this.logger.warn(
        `cohort message push skipped: message=${created.id} cohort=${cohortId}: ${describeFailure(err)}`,
      );
    }
  }

  async list(
    user: User,
    cohortId: string,
    query: { before?: string; limit?: string; view?: 'channel' },
  ): Promise<CommunityMessageListResponse> {
    const cohort = await this.access.findCohort(cohortId);
    if (!cohort || !(await this.access.canAccessCohort(cohort, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    const limit = this.parsePage(query.limit);
    const before = this.parseBefore(query.before);
    // THREADS-BE: `channel` leaves out the replies that stand in their thread alone, while its first message shows.
    const channel = query.view === 'channel' ? { channelFor: user.id } : {};
    const rows = await this.repo.listCohortMessages({
      cohortId: cohort.id,
      before,
      limit,
      ...channel,
    });
    const next = rows.length === limit ? rows[rows.length - 1].created_at.toISOString() : null;
    // Block filter AFTER the cursor is computed from the unfiltered page, so
    // pagination stays stable and a hidden row never becomes the cursor.
    const visible = await this.safety.filterBlocked(user.id, rows, (m) => m.sender_id, placeOf);
    const [messages, pin] = await Promise.all([
      this.chatRows(user, cohort, visible),
      before ? null : this.repo.pinOf(cohort.id),
    ]);
    // CHAT-PIN-BE: the space's pin, with the first page only and filtered by its author as the rows are.
    const [pinned] = pin
      ? await this.safety.filterBlocked(user.id, [pin], pinAuthor, pinPlace)
      : [];
    return MessageRowListSchema.parse({
      messages,
      next_before: next,
      ...(before ? {} : { pinned: pinView(pinned) }),
    });
  }

  /**
   * One page of a space's chat as this person reads it; the caller checked that they may enter the space and filtered
   * the rows (filterBlocked). The page of a thread (THREADS-BE) shows its rows through this too, so a reply is the
   * same in both.
   */
  async chatRows(
    user: User,
    cohort: CommunityCohort,
    rows: CommunityMessage[],
  ): Promise<Array<MessageRow & Partial<MessageExtras>>> {
    const [voice, chat, images, mentions, extras] = await Promise.all([
      this.voiceOf(user, rows),
      this.chatOf(user, cohort, rows),
      this.imagesOf(rows),
      this.mentionsOf(user, cohort, rows),
      messageExtras(this.repo, this.safety, user.id, cohort, rows),
    ]);
    return rows.map((m) => ({ ...this.view(m, voice, chat, images, mentions), ...extras(m) }));
  }

  async getOne(user: User, messageId: string): Promise<CommunityMessageResponse> {
    const m = await this.repo.findById(messageId);
    // Cross-surface containment: the cohort chat surface only owns plain
    // messages (plan_context_type === null). Any row carrying a non-null
    // discriminator is a sub-surface row — a post comment (v2-2) or a v3-1
    // challenge comment / leaderboard opt-in sentinel — and MUST be invisible
    // here so it can't be read/edited/deleted through the message endpoints.
    if (!m || m.scope !== 'cohort' || !m.cohort_id || m.plan_context_type !== null) {
      throw new NotFoundException(NOT_FOUND);
    }
    const cohort = await this.access.findCohort(m.cohort_id);
    if (!cohort) throw new NotFoundException(NOT_FOUND);
    // Rule D (FR-1173R2, LS-1173R2 B2): a public space's live row by the caller's own client opens to that coach
    // too, `outside` the space: this row, read only (community-public-row.ts, the row layer's
    // app.community_public_row_of_my_client). Anyone else outside the space gets the same 404.
    const member = await this.access.canAccessCohort(cohort, user);
    const outside =
      !member &&
      !m.deleted_at &&
      (await this.repo.isPublicRowOfMyClient(cohort.id, user.id, m.sender_id));
    if (!member && !outside) throw new NotFoundException(NOT_FOUND);
    // Two-way block: a direct id read cannot go around the list filter.
    await this.safety.assertVisibleTo(user.id, m.sender_id, NOT_FOUND, placeOf(m));
    const [voice, chat, images, mentions, extras] = await Promise.all([
      this.voiceOf(user, [m]),
      this.chatOf(user, cohort, [m], outside),
      this.imagesOf([m]),
      this.mentionsOf(user, cohort, [m], outside),
      // Rule D: from `outside` the space only the row itself is theirs to read, not who reacted or replied.
      outside ? undefined : messageExtras(this.repo, this.safety, user.id, cohort, [m]),
    ]);
    return MessageRowResponseSchema.parse({
      message: { ...this.view(m, voice, chat, images, mentions), ...extras?.(m) },
    });
  }

  async edit(
    user: User,
    messageId: string,
    typed: string,
    mentioned?: readonly AskedPlace[],
    askedTitle?: string | null,
  ): Promise<CommunityMessageResponse & { crisis_flag?: true }> {
    const m = await this.repo.findById(messageId);
    // See getOne: any non-null plan_context_type row is a sub-surface row and
    // is not editable through the cohort chat message endpoint.
    if (
      !m ||
      m.scope !== 'cohort' ||
      !m.cohort_id ||
      m.deleted_at ||
      m.plan_context_type !== null ||
      m.kind === 'voice'
    ) {
      throw new NotFoundException(NOT_FOUND);
    }
    // Reads must be authorised before any author/edit-window check leaks state.
    const cohort = await this.access.findCohort(m.cohort_id);
    if (!cohort || !(await this.access.canAccessCohort(cohort, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    if (m.sender_id !== user.id) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.message.not_author',
      });
    }
    // CHAT-PIN-BE: the title goes with the words: one sent is the coach's (and never on a reply), null takes it off,
    // none leaves the stored one.
    await coachExtras(this.access, cohort, user.id, !!m.parent_message_id, { title: askedTitle });
    const title = askedTitle === undefined ? m.title : askedTitle;
    const { body, places } = inFirstNames(typed, mentioned);
    const screen = this.safety.screenText(
      user.id,
      [cohort.workspace_id, cohort.id],
      [askedTitle, body],
      { asStored: [title, body], before: [m.title, m.body] },
    );
    if (Date.now() - m.created_at.getTime() > EDIT_WINDOW_MS) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.message.edit_window_closed',
      });
    }
    // FR-1152 (Sol B1): a photo's caption passes the photo check on every
    // write, the edit as well as the send. Refused or unavailable: nothing is
    // written, the old caption stays, the sent photo is never touched.
    if (m.kind === 'image' && this.egress) {
      const egress = this.egress;
      await this.safety.crisisOnPhotoRefusal(screen, () =>
        assertCaptionAllowed(egress, titled(askedTitle, body), () => this.alertOfPhoto(screen)),
      );
    }
    // COMMUNITY-MENTIONS-BE (R1): the new body's places; no field (an older build) or the switch off: places [].
    const ask = (mentionsOn() && places) || null;
    const updated = await this.repo.updateBody(m, body, cohort.id, ask, askedTitle);
    // #200-S1 / FIX-1232R1 C1: the alert goes right after the write, before any later step that can throw.
    this.safety.alertOfText(screen);
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: cohort.workspace_id, cohortId: cohort.id },
      COMMUNITY_BROADCAST_EVENTS.messageUpdated,
      {
        id: updated.id,
        cohortId: updated.cohort_id ?? m.cohort_id,
        updatedAt: updated.updated_at.toISOString(),
      },
      { distinctId: updated.sender_id, channelKind: 'cohort' },
    );
    // FX-1139 (C-2): a live photo keeps its `image` on the edit answer, as on GET.
    const edited = CommunityMessageResponseSchema.parse({
      message: this.view(
        updated,
        undefined,
        undefined,
        await this.imagesOf([updated]),
        await this.mentionsOf(user, cohort, [updated]),
      ),
    });
    return { ...edited, ...crisisField(screen) };
  }

  async remove(user: User, messageId: string): Promise<CommunityMessageResponse> {
    const m = await this.repo.findById(messageId);
    // See getOne: any non-null plan_context_type row is a sub-surface row and
    // is not deletable through the cohort chat message endpoint. VOICE-BE: nor
    // is a voice message, and it is not editable either: DELETE
    // /community/voice-notes/:id (same id) also erases the recording.
    if (
      !m ||
      m.scope !== 'cohort' ||
      !m.cohort_id ||
      m.plan_context_type !== null ||
      m.kind === 'voice'
    ) {
      throw new NotFoundException(NOT_FOUND);
    }
    const cohort = await this.access.findCohort(m.cohort_id);
    if (!cohort || !(await this.access.canAccessCohort(cohort, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    const isAuthor = m.sender_id === user.id;
    const isModerator =
      user.role === 'owner' || (await this.access.isWorkspaceCoach(cohort.workspace_id, user.id));
    if (!isAuthor && !isModerator) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.message.not_author',
      });
    }
    if (m.deleted_at) {
      // Idempotent: already deleted is a no-op success (a coach's removal answers its placeholder again).
      return this.removedAnswer(user, cohort, m);
    }
    // REMOVED-BY-BE (#174-4): the coach (or TGP owner) removing someone else's
    // message keeps who and when (a placeholder for the space), erases the
    // words, files it as moderation and tells the author. The author's own
    // delete is unchanged (the row drops from the space).
    const removerId = isAuthor ? null : user.id;
    const deleted =
      m.kind === 'image'
        ? await this.removeImage(m, isAuthor, removerId)
        : removerId
          ? await this.repo.removeByCoach(m, removerId)
          : await this.repo.softDelete(m);
    if (removerId && coachRemoved(deleted)) this.publishRemoved(cohort, deleted);
    return this.removedAnswer(user, cohort, deleted);
  }

  /** The delete answer: a coach's removal is its placeholder (no sender); anything else as before. */
  private async removedAnswer(
    user: User,
    cohort: CommunityCohort,
    m: CommunityMessage,
  ): Promise<CommunityMessageResponse> {
    const message = coachRemoved(m)
      ? this.placeholder(m, await this.chatOf(user, cohort, [m]), false)
      : this.view(m, undefined, undefined, undefined, await this.mentionsOf(user, cohort, [m]));
    return MessageRowResponseSchema.parse({ message });
  }

  /**
   * REMOVED-BY-BE: the removal's live update to everyone who may read the
   * space (same event name and audience as an edit), so an open screen swaps
   * the row for its placeholder. Ids and times only.
   */
  private publishRemoved(
    cohort: CommunityCohort,
    m: CommunityMessage & { deleted_at: Date; removed_by_user_id: string },
  ): void {
    const payload = MessageRemovedPayloadSchema.parse({
      id: m.id,
      cohortId: cohort.id,
      updatedAt: m.updated_at.toISOString(),
      removedAt: m.deleted_at.toISOString(),
      createdAt: m.created_at.toISOString(),
      kind: m.kind,
      authorId: m.sender_id,
      removedBy: { role: 'coach', userId: m.removed_by_user_id },
    });
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: cohort.workspace_id, cohortId: cohort.id },
      COMMUNITY_BROADCAST_EVENTS.messageUpdated,
      payload,
      { distinctId: m.removed_by_user_id, channelKind: 'cohort' },
    );
  }

  /** SC-BE3: delete a photo message and erase its object (the voice erasure path and cron). */
  private async removeImage(
    m: CommunityMessage,
    isAuthor: boolean,
    removerId: string | null,
  ): Promise<CommunityMessage> {
    const { deleted, work } = await this.repo.softDeleteImage(
      m,
      isAuthor ? 'author_delete' : 'moderation',
      removerId,
    );
    if (work.length > 0) {
      await this.repo
        .attemptImageErasure(this.images, work, this.logger)
        .catch(() => this.logger.warn('community image erasure left to the cron'));
    }
    return deleted;
  }
}
