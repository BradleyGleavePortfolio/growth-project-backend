import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { CommunityMessage, CommunityPost, CommunityResponse, User } from '@prisma/client';
import { CommunityAccessService } from '../community-access.service';
import { memberName } from '../member-display-name';
import { CommunityRealtimeService } from '../realtime/community-realtime.service';
import { CommunityNotificationsService } from '../notifications/community-notifications.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../community-events';
import { NotificationKind } from '../../notifications/notification-kind';
import { CommunityPostsRepository } from './community-posts.repository';
import {
  COMMENT_CONTEXT_TYPE,
  CommunityMessagesRepository,
} from '../messages/community-messages.repository';
import { IDEMPOTENCY_KEY_REUSED, keyedSendId } from '../messages/message-idempotency';
import { CommunityReactionsRepository } from '../reactions/community-reactions.repository';
import { CommunityReactionSummary, summariseReactions } from '../dto/community-reaction.dto';
import {
  CommunityCommentListResponseSchema,
  CommunityCommentResponse,
  CommunityCommentResponseSchema,
  CommunityCommentSchema,
  CommunityCommentView,
  CommunityPostListResponseSchema,
  CommunityPostResponse,
  CommunityPostResponseSchema,
  CommunityPostSchema,
  CommunityPostView,
} from '../dto/community-post.dto';
import { CommunitySafetyService, crisisField } from '../safety/community-safety.service';
import { placeOf } from '../community-space-access';
import { countedReactions } from '../../common/count-rule';
import { z } from 'zod';
import {
  RemovedKeys,
  coachRemoved,
  publishPostChanged,
  removedByOf,
  type Removed,
} from './community-post-removal';

/**
 * FR-1165R3: a post and a reply as sent. A coach's removal of someone else's
 * is a placeholder (no title, words, pin or reactions; removed_at and
 * removed_by added), sent only to a phone that asks (REMOVED_ROWS_HEADER).
 * Kept here: the post DTO file belongs to another lane.
 */
const PostRowSchema = CommunityPostSchema.extend(RemovedKeys).strict();
const PostRowResponseSchema = CommunityPostResponseSchema.extend({ post: PostRowSchema }).strict();
const PostRowListSchema = CommunityPostListResponseSchema.extend({
  posts: z.array(PostRowSchema),
}).strict();
const CommentRowSchema = CommunityCommentSchema.extend({
  body: z.string().nullable(),
  ...RemovedKeys,
}).strict();
const CommentRowListSchema = CommunityCommentListResponseSchema.extend({
  comments: z.array(CommentRowSchema),
}).strict();
type PostRow = z.infer<typeof PostRowSchema>;
type CommentRow = z.infer<typeof CommentRowSchema>;

const DEFAULT_PAGE = 30;
const MAX_PAGE = 100;

const POST_NOT_FOUND = {
  error: 'not_found',
  code: 'community.post.not_found',
} as const;

/** Author name and visible reactions for one post or reply. */
interface ViewExtras {
  authorName: string;
  reactions: CommunityReactionSummary[];
}
type ExtrasFor = (targetId: string, authorId: string, spaceId: string | null) => ViewExtras;

/**
 * Lab posts (longer-form, coach-authored) and their comments.
 *
 * Member posts: there is no per-workspace clientPostsEnabled column, so every
 * active, unbanned member may create a post (B-E2E-1, agent 123 F6; this was
 * coach-only, which dead-ended the client Hall composer). When a coach toggle
 * lands in a future schema PR, canCreatePost() is the single place to gate it;
 * the 403 community.post.client_posts_disabled body stays for that toggle.
 *
 * Comments: stored as CommunityMessage rows tagged with the parent post id (the
 * v1-1 CommunityResponse model has only a 32-char response_kind column and
 * cannot hold a comment body — see the report's deviation list). Any active
 * workspace member may comment (the "client comment permission" test).
 */
@Injectable()
export class CommunityPostsService {
  private readonly logger = new Logger(CommunityPostsService.name);

  constructor(
    private readonly access: CommunityAccessService,
    private readonly posts: CommunityPostsRepository,
    private readonly messages: CommunityMessagesRepository,
    private readonly realtime: CommunityRealtimeService,
    private readonly communityPush: CommunityNotificationsService,
    private readonly safety: CommunitySafetyService,
    private readonly reactions: CommunityReactionsRepository,
  ) {}

  private postView(p: CommunityPost, extras: ViewExtras): CommunityPostView {
    return {
      id: p.id,
      workspace_id: p.workspace_id,
      cohort_id: p.cohort_id,
      author_user_id: p.author_id,
      author_name: extras.authorName,
      title: p.title,
      body: p.deleted_at ? null : p.body,
      scope: p.scope,
      type: p.type,
      pinned: p.pinned_at !== null,
      created_at: p.created_at.toISOString(),
      updated_at: p.updated_at.toISOString(),
      deleted: p.deleted_at !== null,
      reactions: extras.reactions,
    };
  }

  private commentView(m: CommunityMessage, extras: ViewExtras): CommunityCommentView {
    return {
      id: m.id,
      post_id: m.plan_context_id ?? '',
      author_user_id: m.sender_id,
      author_name: extras.authorName,
      body: m.body ?? '',
      created_at: m.created_at.toISOString(),
      reactions: extras.reactions,
    };
  }

  /**
   * What the app shows with each post or reply (FW-COMM-128 U1/U2): the
   * author's first name (owner default 10-07, the same rule as wins), the full
   * name where #C6-NAMES-EVERYWHERE allows (fullNamesFor), and the reactions
   * the viewer may see in the reaction endpoints' own shape, so counts and the
   * viewer's own reaction match before and after a tap. Batched reads per
   * page (one workspace), never one per row.
   */
  private async viewExtras(
    viewer: User,
    targetType: 'post' | 'comment',
    workspaceId: string | null,
    items: Array<{ id: string; authorId: string; spaceId: string | null }>,
  ): Promise<ExtrasFor> {
    const [names, rows, fullName] = await Promise.all([
      this.posts.namesByUserId(items.map((i) => i.authorId)),
      this.reactions.listForTargets(
        targetType,
        items.map((i) => i.id),
      ),
      this.access.fullNamesFor(
        viewer.id,
        workspaceId,
        items.map((i) => [i.spaceId, i.authorId] as const),
      ),
    ]);
    // The count rule (COUNT-DELETED-BE, common/count-rule.ts), as in
    // CommunityReactionsService.visibleReactions: no reaction by anyone in a
    // block with the viewer either way, banned from the community, or gone
    // from the item's space is counted.
    const spaceOf = new Map(items.map((i) => [i.id, i.spaceId]));
    const visible = await countedReactions(this.safety, viewer.id, rows, (r) => [
      r.workspace_id,
      spaceOf.get(r.target_id) ?? null,
    ]);
    const byTarget = new Map<string, CommunityResponse[]>();
    for (const r of visible) {
      const forTarget = byTarget.get(r.target_id);
      if (forTarget) forTarget.push(r);
      else byTarget.set(r.target_id, [r]);
    }
    return (targetId, authorId, spaceId) => ({
      authorName: memberName(names.get(authorId), fullName(spaceId, authorId)),
      reactions: summariseReactions(byTarget.get(targetId) ?? [], viewer.id),
    });
  }

  /** FR-1165R3: who removed each coach-removed row, only for a phone that asked (`shown`). */
  private removedOf<T extends CommunityPost | CommunityMessage>(
    viewer: User,
    rows: T[],
    shown: boolean,
  ): Promise<(r: T) => Removed | undefined> {
    if (!shown) return Promise.resolve(() => undefined);
    return removedByOf(this.access, (ids) => this.posts.namesByUserId(ids), viewer.id, rows);
  }

  private async postViews(viewer: User, rows: CommunityPost[], shown = false): Promise<PostRow[]> {
    const [extras, removed] = await Promise.all([
      this.viewExtras(
        viewer,
        'post',
        rows[0]?.workspace_id ?? null,
        rows.map((p) => ({ id: p.id, authorId: p.author_id, spaceId: p.cohort_id })),
      ),
      this.removedOf(viewer, rows, shown),
    ]);
    return rows.map((p) => {
      const view = this.postView(p, extras(p.id, p.author_id, p.cohort_id));
      const gone = removed(p);
      return gone
        ? { ...view, title: null, body: null, pinned: false, reactions: [], ...gone }
        : view;
    });
  }

  private async postResponse(viewer: User, post: CommunityPost, shown = false) {
    return PostRowResponseSchema.parse({ post: (await this.postViews(viewer, [post], shown))[0] });
  }

  private async commentViews(
    viewer: User,
    rows: CommunityMessage[],
    shown = false,
  ): Promise<CommentRow[]> {
    const [extras, removed] = await Promise.all([
      this.viewExtras(
        viewer,
        'comment',
        rows[0]?.workspace_id ?? null,
        rows.map((m) => ({ id: m.id, authorId: m.sender_id, spaceId: m.cohort_id })),
      ),
      this.removedOf(viewer, rows, shown),
    ]);
    return rows.map((m) => {
      const view = this.commentView(m, extras(m.id, m.sender_id, m.cohort_id));
      const gone = removed(m);
      return gone ? { ...view, body: null, reactions: [], ...gone } : view;
    });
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
   * The owner, the workspace coach and any active, unbanned member may author
   * posts (B-E2E-1: the Hall's "Be the first to post" is a member action). The
   * content filter, report and block apply to every post as they do to comments.
   */
  private async canCreatePost(workspaceId: string, user: User): Promise<boolean> {
    if (user.role === 'owner') return true;
    if (await this.access.isWorkspaceCoach(workspaceId, user.id)) return true;
    return (await this.access.membershipInWorkspace(workspaceId, user.id)) !== null;
  }

  async create(
    user: User,
    workspaceId: string,
    input: { title: string; body: string },
    idempotencyKey?: string | null,
  ): Promise<CommunityPostResponse & { crisis_flag?: true }> {
    const workspace = await this.access.findWorkspace(workspaceId);
    // Non-members can't see the workspace exists (404); members who aren't
    // permitted to author get an explicit 403.
    if (!workspace || !(await this.access.canAccessWorkspace(workspaceId, user))) {
      throw new NotFoundException(POST_NOT_FOUND);
    }
    if (!(await this.canCreatePost(workspaceId, user))) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.post.client_posts_disabled',
      });
    }
    // Apple 1.2: objectionable-content filter before publication; #200-S1: and the crisis check, each field alone.
    const screen = this.safety.screenText('post', user.id, [input.title, input.body]);
    // SEND-ONCE-SERVER: a resend with the same Idempotency-Key (same author, same workspace) answers with the first
    // post and repeats no Hall ping; the same key on another title or body is refused (409).
    const keyedId = idempotencyKey
      ? keyedSendId('post', user.id, workspaceId, idempotencyKey)
      : null;
    const sentBefore = keyedId ? await this.posts.findById(keyedId) : null;
    if (sentBefore)
      return {
        ...(await this.replayPost(sentBefore, user, workspaceId, input)),
        ...crisisField(screen),
      };
    const params = { workspaceId, authorId: user.id, title: input.title, body: input.body };
    const { row: created, replayed } = keyedId
      ? await this.posts.createKeyed(keyedId, params)
      : { row: await this.posts.create(params), replayed: false };
    if (replayed)
      return {
        ...(await this.replayPost(created, user, workspaceId, input)),
        ...crisisField(screen),
      };
    // #200-S1 / FIX-1232R1 C1: staff are told right after the write, before any later step that can throw.
    void this.safety.alertStaff(screen, created.id);
    // v1-4 post-write tail — best-effort realtime ping (IDs only, #24/#36) to
    // everyone who may read the Hall now (readablePost: canAccessWorkspace).
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: created.workspace_id, cohortId: null },
      COMMUNITY_BROADCAST_EVENTS.postCreated,
      {
        id: created.id,
        workspaceId: created.workspace_id,
        authorId: created.author_id,
        createdAt: created.created_at.toISOString(),
      },
      { distinctId: created.author_id, channelKind: 'workspace' },
    );
    return { ...(await this.postResponse(user, created)), ...crisisField(screen) };
  }

  /** SEND-ONCE-SERVER: the first post under a key, answered again only for the same author, workspace and words. */
  private async replayPost(
    row: CommunityPost,
    user: User,
    workspaceId: string,
    input: { title: string; body: string },
  ): Promise<CommunityPostResponse> {
    const same =
      row.author_id === user.id &&
      row.workspace_id === workspaceId &&
      row.title === input.title &&
      row.body === input.body;
    if (!same) throw new ConflictException(IDEMPOTENCY_KEY_REUSED);
    return this.postResponse(user, row);
  }

  async list(
    user: User,
    workspaceId: string,
    query: { before?: string; limit?: string },
    shown = false, // FR-1165R3: the phone asked for placeholders (REMOVED_ROWS_HEADER)
  ) {
    const workspace = await this.access.findWorkspace(workspaceId);
    if (!workspace || !(await this.access.canAccessWorkspace(workspaceId, user))) {
      throw new NotFoundException(POST_NOT_FOUND);
    }
    const limit = this.parsePage(query.limit);
    const rows = await this.posts.listByWorkspace({
      workspaceId,
      before: this.parseBefore(query.before),
      limit,
      withRemoved: shown,
    });
    const next = rows.length === limit ? rows[rows.length - 1].created_at.toISOString() : null;
    // C6-BVIS: a post of a space shows only to whoever the rule lets into that space.
    const open =
      user.role !== 'owner' && rows.some((p) => p.cohort_id)
        ? new Set(await this.access.listAccessibleCohortIds(workspaceId, user.id))
        : null;
    const inSpace = open ? rows.filter((p) => !p.cohort_id || open.has(p.cohort_id)) : rows;
    // Block filter after the cursor is taken from the unfiltered page. C6-WINS-MOVE: and a client who left.
    const visible = await this.safety.filterBlocked(user.id, inSpace, (p) => p.author_id, placeOf);
    return PostRowListSchema.parse({
      posts: await this.postViews(user, visible, shown),
      next_before: next,
    });
  }

  /** Resolve a readable post for the caller, or throw 404 (FR-1165R3: `removed` lets a coach's removal through). */
  private async readablePost(user: User, postId: string, removed = false): Promise<CommunityPost> {
    const { post, outside } = await this.findReadable(user, postId, removed);
    if (outside) throw new NotFoundException(POST_NOT_FOUND);
    return post;
  }

  /**
   * The post and how the caller reads it. C6-BVIS: a post of a space opens by the rule for that space, its
   * comments with it. Rule D (FR-1173, LS-INBOX2 B2): a public space's post by the caller's own client opens to
   * that coach too, `outside` the space: read only, that post and that client's own comments on it.
   */
  private async findReadable(
    user: User,
    postId: string,
    removed: boolean,
  ): Promise<{ post: CommunityPost; outside: boolean }> {
    const post = await this.posts.findById(postId);
    if (!post || (post.deleted_at && !(removed && coachRemoved(post))))
      throw new NotFoundException(POST_NOT_FOUND);
    const open = post.cohort_id
      ? await this.access.canAccessCohort(
          { id: post.cohort_id, workspace_id: post.workspace_id },
          user,
        )
      : await this.access.canAccessWorkspace(post.workspace_id, user);
    if (open) return { post, outside: false };
    if (
      post.cohort_id &&
      (await this.posts.isPublicRowOfMyClient(post.cohort_id, user.id, post.author_id))
    ) {
      return { post, outside: true };
    }
    throw new NotFoundException(POST_NOT_FOUND);
  }

  /**
   * A readable post that is also not hidden by a block in either direction
   * (404, same body). Used by every read of a single post and its thread;
   * edit/remove stay on readablePost (author-only / coach paths), and a reply
   * needs a way into the space (addComment refuses `outside`).
   */
  private async visiblePost(
    user: User,
    postId: string,
    removed = false,
  ): Promise<{ post: CommunityPost; outside: boolean }> {
    const read = await this.findReadable(user, postId, removed);
    await this.safety.assertVisibleTo(
      user.id,
      read.post.author_id,
      POST_NOT_FOUND,
      placeOf(read.post),
    );
    return read;
  }

  async getOne(user: User, postId: string, shown = false) {
    const { post, outside } = await this.visiblePost(user, postId, shown);
    const res = await this.postResponse(user, post, shown);
    // Rule D: the own coach reads the post, not the space's reactions to it (other people's rows).
    return outside ? { post: { ...res.post, reactions: [] } } : res;
  }

  async edit(
    user: User,
    postId: string,
    input: { title?: string; body?: string },
  ): Promise<CommunityPostResponse & { crisis_flag?: true }> {
    const post = await this.readablePost(user, postId);
    if (post.author_id !== user.id) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.post.not_author',
      });
    }
    // The word list reads what was sent; the crisis check reads the post as it will be stored.
    const screen = this.safety.screenText('post_edit', user.id, [input.title, input.body], {
      asStored: [input.title ?? post.title, input.body ?? post.body],
      before: [post.title, post.body],
    });
    const updated = await this.posts.update(postId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
    // #200-S1 / FIX-1232R1 C1: staff are told right after the write, before any later step that can throw.
    void this.safety.alertStaff(screen, updated.id);
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: updated.workspace_id, cohortId: updated.cohort_id ?? null }, // C6-BVIS: a space post pings its space
      COMMUNITY_BROADCAST_EVENTS.postUpdated,
      {
        id: updated.id,
        workspaceId: updated.workspace_id,
        updatedAt: updated.updated_at.toISOString(),
      },
      { distinctId: updated.author_id, channelKind: 'workspace' },
    );
    return { ...(await this.postResponse(user, updated)), ...crisisField(screen) };
  }

  async remove(user: User, postId: string, shown = false) {
    const post = await this.readablePost(user, postId);
    const isAuthor = post.author_id === user.id;
    const isModerator =
      user.role === 'owner' || (await this.access.isWorkspaceCoach(post.workspace_id, user.id));
    if (!isAuthor && !isModerator) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.post.not_author',
      });
    }
    if (isAuthor) return this.postResponse(user, await this.posts.softDelete(postId), shown);
    // FR-1165R3: a coach's removal of someone else's post stays as a placeholder;
    // the author is told once, and the post's readers get the edit's ping.
    const removed = await this.posts.removeByCoach(post, user.id);
    if (coachRemoved(removed)) {
      const place = {
        id: removed.id,
        workspaceId: removed.workspace_id,
        cohortId: removed.cohort_id,
      };
      void publishPostChanged(this.realtime, place, user.id, removed.deleted_at).catch(() =>
        this.logger.warn(`post ${removed.id}: removal ping not sent`),
      );
    }
    return this.postResponse(user, removed, shown);
  }

  // ── Comments ───────────────────────────────────────────────────────────────

  async addComment(
    user: User,
    postId: string,
    body: string,
    idempotencyKey?: string | null,
  ): Promise<CommunityCommentResponse & { crisis_flag?: true }> {
    // A blocked pair can neither see nor reply to each other's posts, so the
    // reply push below can never reach the other side of a block.
    const { post, outside } = await this.visiblePost(user, postId);
    // Any active workspace member (client or coach) may comment; rule D's own coach reads only (FR-1173).
    if (outside) throw new NotFoundException(POST_NOT_FOUND);
    const screen = this.safety.screenText('post_comment', user.id, [body]);
    // SEND-ONCE-SERVER: a resend with the same Idempotency-Key (same author, same post) answers with the first
    // comment and repeats neither the ping nor the author's "replied" push; another body under the key is a 409.
    const keyedId = idempotencyKey
      ? keyedSendId('comment', user.id, post.id, idempotencyKey)
      : null;
    const sentBefore = keyedId ? await this.messages.findById(keyedId) : null;
    if (sentBefore)
      return {
        ...(await this.replayComment(sentBefore, user, post, body)),
        ...crisisField(screen),
      };
    const params = {
      workspaceId: post.workspace_id,
      cohortId: post.cohort_id,
      senderId: user.id,
      postId: post.id,
      body,
    };
    const { row: created, replayed } = keyedId
      ? await this.messages.createKeyedComment(keyedId, params)
      : { row: await this.messages.createComment(params), replayed: false };
    if (replayed)
      return { ...(await this.replayComment(created, user, post, body)), ...crisisField(screen) };
    // #200-S1 / FIX-1232R1 C1: staff are told right after the write, before any later step that can throw.
    void this.safety.alertStaff(screen, created.id);
    // v1-4 post-write tail — realtime ping to the post's readers: its space, or
    // the Hall (a comment is a CommunityMessage; the author refetches via REST).
    void this.realtime.broadcastCommunityEvent(
      { workspaceId: post.workspace_id, cohortId: post.cohort_id ?? null },
      COMMUNITY_BROADCAST_EVENTS.messageCreated,
      {
        id: created.id,
        cohortId: created.cohort_id ?? post.id,
        authorId: created.sender_id,
        createdAt: created.created_at.toISOString(),
      },
      { distinctId: created.sender_id, channelKind: post.cohort_id ? 'cohort' : 'workspace' },
    );
    // Push the post author (not the commenter) that their post got a reply.
    // Fire-and-forget; gated behind FEATURE_COMMUNITY_PUSH inside the service.
    if (
      post.author_id !== user.id &&
      (await this.access.readersOf(post.workspace_id, post.cohort_id ?? null, [post.author_id]))
        .length
    ) {
      void this.communityPush.sendCommunityPush({
        recipientId: post.author_id,
        kind: NotificationKind.COMMUNITY_POST_REPLIED,
        targetType: 'post',
        targetId: post.id,
        // COMMUNITY-LINKS-BE (F1): the form the phone resolves (resolveAppLink: CommunityThread {postId}).
        deepLink: `tgp://community/thread/${post.id}`,
        otherUserId: created.sender_id,
        workspaceId: post.workspace_id,
      });
    }
    const answer = CommunityCommentResponseSchema.parse({
      comment: (await this.commentViews(user, [created]))[0],
    });
    return { ...answer, ...crisisField(screen) };
  }

  /** SEND-ONCE-SERVER: the first comment under a key, answered again only for the same author, post and words. */
  private async replayComment(
    row: CommunityMessage,
    user: User,
    post: CommunityPost,
    body: string,
  ): Promise<CommunityCommentResponse> {
    const same =
      row.sender_id === user.id &&
      row.plan_context_type === COMMENT_CONTEXT_TYPE &&
      row.plan_context_id === post.id &&
      row.body === body;
    if (!same) throw new ConflictException(IDEMPOTENCY_KEY_REUSED);
    return CommunityCommentResponseSchema.parse({
      comment: (await this.commentViews(user, [row]))[0],
    });
  }

  async listComments(user: User, postId: string, shown = false) {
    const { post, outside } = await this.visiblePost(user, postId, shown);
    // FR-1165R3: a removed post's placeholder shows no replies.
    let rows = post.deleted_at ? [] : await this.messages.listComments(post.id, shown);
    // Rule D (FR-1173): outside the space, the own coach reads their own clients' replies, no one else's.
    if (outside) {
      const mine = await this.posts.clientsAmong(user.id, [
        ...new Set(rows.map((m) => m.sender_id)),
      ]);
      rows = rows.filter((m) => mine.has(m.sender_id));
    }
    const visible = await this.safety.filterBlocked(user.id, rows, (m) => m.sender_id, placeOf);
    const comments = await this.commentViews(user, visible, shown);
    return CommentRowListSchema.parse({
      comments: outside ? comments.map((c) => ({ ...c, reactions: [] })) : comments,
    });
  }
}
