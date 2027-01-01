import { Injectable } from '@nestjs/common';
import type {
  Prisma,
  CommunityCohort,
  CommunityPostingPolicy,
  CommunitySpaceKind,
  CommunitySpaceVisibility,
} from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import {
  checkNewParent,
  planLayout,
  planLift,
  triggerRefusal,
  type LayoutEntry,
  type LayoutRow,
} from './community-space-layout';

/**
 * Data access for cohort write operations (create / update / archive).
 *
 * Tenant scoping follows the v1-2 doctrine (community.repository.ts): the app
 * connects as the Supabase service_role (BYPASSRLS), so isolation is enforced
 * at the SERVICE layer via CommunityAccessService (workspace-coach checks),
 * never assumed from Postgres RLS. The methods below take an already-authorised
 * workspace/cohort id; they perform no auth of their own. Postgres RLS
 * (community_cohorts_coach_all, community_memberships_coach_all) remains as
 * defence-in-depth for any non-service-role connection.
 */
/** C6-BVIS: a space with the packages that open it (package visibility only). */
export type CohortWithPackages = CommunityCohort & { packages: { package_id: string }[] };
const PACKAGES = { packages: { select: { package_id: true } } } as const;

/** Who the space opens to; the links are replaced whole. */
export interface SpaceAccessInput {
  visibility: CommunitySpaceVisibility;
  packageIds: string[];
}
const links = (a: SpaceAccessInput) => a.packageIds.map((package_id) => ({ package_id }));
/** COMMUNITY-LAYERS-BE: a live space as the layout sees it, in list order (sort_order, then oldest first). */
const LAYOUT = { id: true, parent_id: true, kind: true, sort_order: true } as const;
const LIST_ORDER = [{ sort_order: 'asc' }, { created_at: 'asc' }] as const;
type Tx = Prisma.TransactionClient;

export interface CreateCohortInput {
  workspaceId: string;
  name: string;
  description: string | null;
  capacity: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  kind: CommunitySpaceKind;
  postingPolicy: CommunityPostingPolicy;
  access: SpaceAccessInput;
  /** COMMUNITY-LAYERS-BE: the section the new space sits in (null: the top level). */
  parentId: string | null;
}

export interface UpdateCohortInput {
  name?: string;
  description?: string | null;
  capacity?: number | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  status?: 'draft' | 'active' | 'archived';
  postingPolicy?: CommunityPostingPolicy;
  /** COACH-SPACE-SETTINGS-BE: Replies in threads. */
  repliesEnabled?: boolean;
  access?: SpaceAccessInput;
}

@Injectable()
export class CommunityCohortWriteRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Next sort_order for a workspace's cohorts: append after the current max so
   * a new cohort sorts last in the coach's list. A workspace with no cohorts
   * yet starts at 0.
   */
  private async nextSortOrder(workspaceId: string, db: Tx = this.prisma): Promise<number> {
    const top = await db.communityCohort.findFirst({
      where: { workspace_id: workspaceId },
      orderBy: { sort_order: 'desc' },
      select: { sort_order: true },
    });
    return top ? top.sort_order + 1 : 0;
  }

  async create(input: CreateCohortInput): Promise<CohortWithPackages> {
    const write = async (db: Tx) =>
      db.communityCohort.create({
        data: {
          workspace_id: input.workspaceId,
          name: input.name,
          description: input.description,
          capacity: input.capacity,
          starts_at: input.startsAt,
          ends_at: input.endsAt,
          status: 'active',
          kind: input.kind,
          posting_policy: input.postingPolicy,
          visibility: input.access.visibility,
          packages: { create: links(input.access) },
          parent_id: input.parentId,
          sort_order: await this.nextSortOrder(input.workspaceId, db),
        },
        include: PACKAGES,
      });
    // COMMUNITY-LAYERS-BE: a space inside a section is placed under the community's layout lock.
    const parentId = input.parentId;
    if (parentId === null) return write(this.prisma);
    return this.inLayoutLock(input.workspaceId, async (tx, rows) => {
      checkNewParent(rows, parentId);
      return write(tx);
    });
  }

  /**
   * COMMUNITY-LAYERS-BE: the community's live (not archived) spaces as a layout, read and changed in one transaction
   * that holds the community row (FOR NO KEY UPDATE: new messages, posts and memberships still insert), the lock the
   * trigger app.community_space_layout_check also takes, so two layout changes of one community never interleave.
   * The trigger's deferred check fires last inside the transaction (SET CONSTRAINTS ... IMMEDIATE): at COMMIT its
   * refusal reaches Prisma with no SQLSTATE and would answer 500; here it is 400 community.layout.invalid_parent
   * (triggerRefusal) and nothing of the transaction is kept.
   */
  private async inLayoutLock<T>(
    workspaceId: string,
    work: (tx: Tx, rows: LayoutRow[]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "community_workspaces" WHERE "id" = ${workspaceId}::uuid FOR NO KEY UPDATE`;
          const rows = await tx.communityCohort.findMany({
            where: { workspace_id: workspaceId, archived_at: null },
            select: LAYOUT,
            orderBy: [...LIST_ORDER],
          });
          const done = await work(tx, rows);
          await tx.$executeRaw`SET CONSTRAINTS "community_cohorts_layout_insert", "community_cohorts_layout_update" IMMEDIATE`;
          return done;
        },
        { timeout: 15_000 },
      );
    } catch (e) {
      throw triggerRefusal(e) ?? e;
    }
  }

  /** PATCH /community/workspaces/:id/layout: every changed place in one transaction; returns the saved layout. */
  async saveLayout(workspaceId: string, entries: LayoutEntry[]): Promise<LayoutRow[]> {
    return this.inLayoutLock(workspaceId, async (tx, rows) => {
      const changed = planLayout(rows, entries);
      for (const r of changed) {
        await tx.communityCohort.update({
          where: { id: r.id },
          data: { parent_id: r.parent_id, sort_order: r.sort_order },
        });
      }
      const placed = new Map(changed.map((r) => [r.id, r]));
      return rows.map((r) => placed.get(r.id) ?? r).sort((a, b) => a.sort_order - b.sort_order);
    });
  }

  async findById(cohortId: string): Promise<CohortWithPackages | null> {
    return this.prisma.communityCohort.findUnique({ where: { id: cohortId }, include: PACKAGES });
  }

  /** True when another cohort in the same workspace already uses `name`. */
  async nameTakenInWorkspace(
    workspaceId: string,
    name: string,
    excludeCohortId: string | null,
  ): Promise<boolean> {
    const existing = await this.prisma.communityCohort.findFirst({
      where: {
        workspace_id: workspaceId,
        name,
        ...(excludeCohortId ? { id: { not: excludeCohortId } } : {}),
      },
      select: { id: true },
    });
    return existing !== null;
  }

  async update(cohortId: string, input: UpdateCohortInput): Promise<CohortWithPackages> {
    return this.prisma.communityCohort.update({
      where: { id: cohortId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.capacity !== undefined ? { capacity: input.capacity } : {}),
        ...(input.startsAt !== undefined ? { starts_at: input.startsAt } : {}),
        ...(input.endsAt !== undefined ? { ends_at: input.endsAt } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.postingPolicy !== undefined ? { posting_policy: input.postingPolicy } : {}),
        ...(input.repliesEnabled !== undefined ? { replies_enabled: input.repliesEnabled } : {}),
        ...(input.access
          ? {
              visibility: input.access.visibility,
              packages: { deleteMany: {}, create: links(input.access) },
            }
          : {}),
      },
      include: PACKAGES,
    });
  }

  /** How many of `ids` are live packages of this coach (C6-ACCESS: not archived, not switched off). */
  async coachPackageCount(coachId: string, ids: string[]): Promise<number> {
    return this.prisma.coachPackage.count({
      where: { coach_id: coachId, id: { in: ids }, is_active: true, archived_at: null },
    });
  }

  /**
   * Soft-archive a cohort and cascade its memberships to `removed`. Done in a
   * single transaction so a cohort is never left half-archived with live
   * members. Messages and posts are intentionally left intact (still readable);
   * only membership status changes. Sets archived_at + status='archived' (archiveOnce).
   */
  async archive(cohortId: string): Promise<CohortWithPackages> {
    return this.prisma.$transaction((tx) => this.archiveOnce(tx, cohortId));
  }

  /**
   * One moment on the space and on the rows it closes: who took part is read from the two being equal
   * (community-challenge-people.ts). So only the one who finds archived_at empty writes it. A second request at the same
   * moment waits for the first (the row of the space), finds the date and closes nothing.
   */
  private async archiveOnce(tx: Tx, cohortId: string): Promise<CohortWithPackages> {
    const now = new Date();
    const { count } = await tx.communityCohort.updateMany({
      where: { id: cohortId, archived_at: null },
      data: { status: 'archived', archived_at: now },
    });
    if (count > 0) {
      await tx.communityMembership.updateMany({
        where: { cohort_id: cohortId, status: { not: 'removed' } },
        data: { status: 'removed', removed_at: now },
      });
    }
    // Also the space whose status a change at the same moment set back: archived again, under its first date.
    return tx.communityCohort.update({
      where: { id: cohortId },
      data: { status: 'archived' },
      include: PACKAGES,
    });
  }

  /** COMMUNITY-LAYERS-BE: archive a section as archive() does, and in the same transaction move the spaces inside it
   *  up into its place (planLift), so none is left inside a deleted section. */
  async archiveSection(
    section: Pick<CommunityCohort, 'id' | 'workspace_id'>,
  ): Promise<CohortWithPackages> {
    return this.inLayoutLock(section.workspace_id, async (tx, rows) => {
      for (const r of planLift(rows, section.id)) {
        await tx.communityCohort.update({
          where: { id: r.id },
          data: { parent_id: r.parent_id, sort_order: r.sort_order },
        });
      }
      return this.archiveOnce(tx, section.id);
    });
  }
}
