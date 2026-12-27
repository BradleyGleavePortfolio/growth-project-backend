import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { User } from '@prisma/client';
import { CommunityAccessService } from '../community-access.service';
import { CommunitySafetyService } from '../safety/community-safety.service';
import {
  CohortWithPackages,
  CommunityCohortWriteRepository,
  SpaceAccessInput,
} from './community-cohort-write.repository';
import {
  CommunityCohortAdminResponse,
  CommunityCohortAdminResponseSchema,
  CommunityCohortAdminView,
  CommunityLayoutResponse,
  CommunityLayoutResponseSchema,
  CreateCohortDto,
  SaveLayoutDto,
  SpaceVisibility,
  UpdateCohortDto,
} from './community-cohort.dto';

const NOT_FOUND = {
  error: 'not_found',
  code: 'community.cohort.not_found',
} as const;

const FORBIDDEN = {
  error: 'forbidden',
  code: 'community.cohort.not_coach',
} as const;

const NAME_CONFLICT = {
  error: 'conflict',
  code: 'community.cohort.name_taken',
} as const;

const ARCHIVED = {
  error: 'conflict',
  code: 'community.cohort.archived',
} as const;

const BAD_DATES = {
  error: 'bad_request',
  code: 'community.cohort.invalid_date_range',
} as const;

const BAD_PACKAGES = {
  error: 'bad_request',
  code: 'community.cohort.invalid_packages',
} as const;

/** FIX-1285-1 (OPERATOR RULING 7453251120 item 6): in v1 a space is public from creation only. */
const PUBLIC_ON_CREATE_ONLY = {
  error: 'conflict',
  code: 'community.space.public_on_create_only',
} as const;

/**
 * Cohort write operations (create / update / archive) — coach-owner only.
 *
 * Authorization doctrine (matches CommunityModerationService.assertModerator):
 *  - The platform owner (user.role === 'owner') bypasses workspace ownership.
 *  - Otherwise the caller MUST own the workspace (CommunityAccessService
 *    .isWorkspaceCoach) — derived from the JWT user id, NEVER from the body.
 *  - A foreign workspace / cohort id resolves to 404 (canonical create) or
 *    403 once existence is established for a workspace the caller can read;
 *    cohort writes throw 403 not_coach because the cohort/workspace existence
 *    is already known to the caller via the URL they hold. Cross-workspace and
 *    cross-cohort attacks are both blocked here regardless of URL manipulation.
 */
@Injectable()
export class CommunityCohortWriteService {
  constructor(
    private readonly access: CommunityAccessService,
    private readonly repo: CommunityCohortWriteRepository,
    private readonly safety: CommunitySafetyService,
  ) {}

  private view(c: CohortWithPackages): CommunityCohortAdminView {
    return {
      id: c.id,
      workspace_id: c.workspace_id,
      name: c.name,
      description: c.description,
      status: c.status,
      capacity: c.capacity,
      starts_at: c.starts_at?.toISOString() ?? null,
      ends_at: c.ends_at?.toISOString() ?? null,
      sort_order: c.sort_order,
      kind: c.kind,
      posting_policy: c.posting_policy,
      visibility: c.visibility,
      is_default_space: c.is_default_space,
      replies_enabled: c.replies_enabled,
      package_ids: c.packages.map((l) => l.package_id),
      parent_id: c.parent_id,
      created_at: c.created_at.toISOString(),
      updated_at: c.updated_at.toISOString(),
      archived_at: c.archived_at?.toISOString() ?? null,
    };
  }

  private response(c: CohortWithPackages): CommunityCohortAdminResponse {
    return CommunityCohortAdminResponseSchema.parse({ cohort: this.view(c) });
  }

  /** Platform owner OR the owning coach of the workspace. */
  private async assertWorkspaceCoach(workspaceId: string, user: User): Promise<void> {
    if (user.role === 'owner') return;
    if (await this.access.isWorkspaceCoach(workspaceId, user.id)) return;
    throw new ForbiddenException(FORBIDDEN);
  }

  /**
   * SPACE-404-CLASS (#168-16): a coach-only change to one space. A caller who
   * cannot read the space (another coach, someone removed or banned) gets the
   * same 404 as a space that does not exist; one who can read it but not manage
   * it keeps the 403.
   */
  private async assertSpaceCoach(
    cohort: Pick<CohortWithPackages, 'id' | 'workspace_id'>,
    user: User,
  ): Promise<void> {
    if (user.role === 'owner') return;
    if (await this.access.isWorkspaceCoach(cohort.workspace_id, user.id)) return;
    if (!(await this.access.canAccessCohort(cohort, user))) throw new NotFoundException(NOT_FOUND);
    throw new ForbiddenException(FORBIDDEN);
  }

  /**
   * C6-BVIS (#COMMUNITY-ACCESS): the coach picks who a space opens to. A package
   * space takes one or more of the workspace coach's own live packages (C6-ACCESS:
   * not archived, not switched off); any other takes none. Every miss is the
   * same 400, so another coach's package id is never confirmed.
   */
  private async spaceAccess(
    workspaceId: string,
    visibility: SpaceVisibility,
    ids: string[],
  ): Promise<SpaceAccessInput> {
    const packageIds = [...new Set(ids)];
    const coachId =
      visibility === 'package' && packageIds.length > 0
        ? (await this.access.findWorkspace(workspaceId))?.coach_id
        : undefined;
    const ok =
      visibility === 'package'
        ? !!coachId &&
          (await this.repo.coachPackageCount(coachId, packageIds)) === packageIds.length
        : packageIds.length === 0;
    if (!ok) throw new BadRequestException(BAD_PACKAGES);
    return { visibility, packageIds };
  }

  private parseDate(value: string | undefined): Date | null | undefined {
    if (value === undefined) return undefined;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw new BadRequestException(BAD_DATES);
    return d;
  }

  private assertDateOrder(start: Date | null, end: Date | null): void {
    if (start && end && end.getTime() < start.getTime()) {
      throw new BadRequestException(BAD_DATES);
    }
  }

  async create(
    user: User,
    workspaceId: string,
    body: CreateCohortDto,
  ): Promise<CommunityCohortAdminResponse> {
    // A non-existent workspace and a workspace the caller does not own are
    // BOTH rejected before any write. Existence is resolved first so a foreign
    // workspace id never produces a phantom cohort.
    const workspace = await this.access.findWorkspace(workspaceId);
    if (!workspace) throw new NotFoundException(NOT_FOUND);
    await this.assertWorkspaceCoach(workspaceId, user);

    const startsAt = this.parseDate(body.starts_at) ?? null;
    const endsAt = this.parseDate(body.ends_at) ?? null;
    this.assertDateOrder(startsAt, endsAt);
    // COMMUNITY-GUARDS-BE: the word check every member text passes (422). A coach's own text alerts nobody.
    this.safety.screenText(user.id, [workspaceId, null], [body.name, body.description]);

    if (await this.repo.nameTakenInWorkspace(workspaceId, body.name, null)) {
      throw new ConflictException(NAME_CONFLICT);
    }

    // C6-B1: an announcement space takes the coach's messages only. C6-BVIS:
    // with no visibility the space keeps the column default, chosen members.
    const kind = body.kind ?? 'chat';
    const access = await this.spaceAccess(
      workspaceId,
      body.visibility ?? 'members',
      body.package_ids ?? [],
    );
    const created = await this.repo.create({
      workspaceId,
      name: body.name,
      description: body.description ?? null,
      capacity: body.capacity ?? null,
      startsAt,
      endsAt,
      kind,
      postingPolicy: kind === 'announcement' ? 'coach' : 'all',
      access,
      // COMMUNITY-LAYERS-BE: inside a live section of this community, at most 3 levels (checked under its lock).
      parentId: body.parent_id ?? null,
    });
    return this.response(created);
  }

  /**
   * COMMUNITY-LAYERS-BE: PATCH /community/workspaces/:workspaceId/layout. The coach of the community (or the
   * platform owner) saves a new order and nesting in one transaction; a space not sent keeps its place, and the whole
   * resulting layout is checked before any write (community-space-layout.ts).
   */
  async saveLayout(
    user: User,
    workspaceId: string,
    body: SaveLayoutDto,
  ): Promise<CommunityLayoutResponse> {
    if (!(await this.access.findWorkspace(workspaceId))) throw new NotFoundException(NOT_FOUND);
    await this.assertWorkspaceCoach(workspaceId, user);
    const saved = await this.repo.saveLayout(
      workspaceId,
      body.spaces.map((s) => ({ id: s.id, parent_id: s.parent_id, sort_order: s.sort_order })),
    );
    return CommunityLayoutResponseSchema.parse({
      spaces: saved.map((s) => ({ id: s.id, parent_id: s.parent_id, sort_order: s.sort_order })),
    });
  }

  async update(
    user: User,
    cohortId: string,
    body: UpdateCohortDto,
  ): Promise<CommunityCohortAdminResponse> {
    const cohort = await this.repo.findById(cohortId);
    if (!cohort) throw new NotFoundException(NOT_FOUND);
    // Cross-workspace / cross-cohort attack gate: the caller must own THIS
    // cohort's workspace, resolved from the persisted row (never the URL or
    // body), so a coach of workspace A cannot mutate a cohort of workspace B.
    await this.assertSpaceCoach(cohort, user);
    // C6-BVIS: a deleted space stays deleted; PATCH cannot reopen or reshape it.
    if (cohort.archived_at) throw new ConflictException(ARCHIVED);
    // A space open to clients or a package needs no rows, and its posts name clients in full: it never turns public.
    if (body.visibility === 'public' && cohort.visibility !== 'public') {
      throw new ConflictException(PUBLIC_ON_CREATE_ONLY);
    }

    const startsAt = this.parseDate(body.starts_at);
    const endsAt = this.parseDate(body.ends_at);
    // Validate the resulting date window against existing values when only one
    // side is supplied.
    const effectiveStart = startsAt !== undefined ? startsAt : cohort.starts_at;
    const effectiveEnd = endsAt !== undefined ? endsAt : cohort.ends_at;
    this.assertDateOrder(effectiveStart, effectiveEnd);
    this.safety.screenText(user.id, [cohort.workspace_id, cohortId], [body.name, body.description]);

    if (
      body.name !== undefined &&
      body.name !== cohort.name &&
      (await this.repo.nameTakenInWorkspace(cohort.workspace_id, body.name, cohort.id))
    ) {
      throw new ConflictException(NAME_CONFLICT);
    }

    // C6-BVIS: a package space keeps its packages unless new ones come.
    const visibility = body.visibility ?? cohort.visibility;
    const linked = cohort.packages.map((l) => l.package_id);
    const access =
      body.visibility === undefined && body.package_ids === undefined
        ? undefined
        : await this.spaceAccess(
            cohort.workspace_id,
            visibility,
            body.package_ids ?? (visibility === 'package' ? linked : []),
          );

    const updated = await this.repo.update(cohortId, {
      name: body.name,
      description: body.description !== undefined ? body.description : undefined,
      capacity: body.capacity,
      startsAt,
      endsAt,
      status: body.status,
      postingPolicy: body.posting_policy,
      repliesEnabled: body.replies_enabled,
      access,
    });
    return this.response(updated);
  }

  async archive(user: User, cohortId: string): Promise<CommunityCohortAdminResponse> {
    const cohort = await this.repo.findById(cohortId);
    if (!cohort) throw new NotFoundException(NOT_FOUND);
    await this.assertSpaceCoach(cohort, user);

    // Idempotent: archiving an already-archived cohort is a no-op success.
    if (cohort.status === 'archived' && cohort.archived_at) {
      return this.response(cohort);
    }
    // COMMUNITY-LAYERS-BE: a section's spaces move up into its place in the same transaction.
    const archived =
      cohort.kind === 'section'
        ? await this.repo.archiveSection(cohort)
        : await this.repo.archive(cohortId);
    return this.response(archived);
  }
}
