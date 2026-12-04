import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { liveAccessWhere } from '../../checkout/dunning-v2/dunning-grace';
import { PrismaService } from '../../prisma.service';
import { CommunityAccessService } from '../community-access.service';
import { CommunityCohortWriteRepository } from './community-cohort-write.repository';

// The bodies the create route answers (community-cohort-write.service.ts), so this route confirms nothing
// about a workspace or a package that create does not.
const NOT_FOUND = { error: 'not_found', code: 'community.cohort.not_found' } as const;
const FORBIDDEN = { error: 'forbidden', code: 'community.cohort.not_coach' } as const;
const BAD_PACKAGES = { error: 'bad_request', code: 'community.cohort.invalid_packages' } as const;
/** As many packages as a space takes (CreateCohortDto package_ids, ArrayMaxSize). */
const MAX_PACKAGES = 50;

export const PackageReachResponseSchema = z
  .object({ client_count: z.number().int().nonnegative() })
  .strict();
export type PackageReachResponse = z.infer<typeof PackageReachResponseSchema>;

/** ?package_ids=a,b or repeated keys, trimmed and without repeats; null for anything else. */
function packageIdsOf(raw: unknown): string[] | null {
  const parts = Array.isArray(raw) ? raw : [raw];
  if (!parts.every((p): p is string => typeof p === 'string')) return null;
  return [
    ...new Set(
      parts
        .flatMap((p) => p.split(','))
        .map((id) => id.trim())
        .filter((id) => id !== ''),
    ),
  ];
}

/**
 * COMMUNITY-PACKAGE-REACH-BE (203-D62): the number behind S2_v3_packages' "{n} clients get access now". How many
 * different clients of this coach a package space would open to for a set of his packages, counted with the
 * package part of app.community_can_access (20270502010000) through its TS mirror liveAccessWhere: a client of
 * this coach, not banned from his community, holding a purchase of one of the packages that is entitled, not
 * under its own Day-10 lock, and inside its paid window or its failed-payment grace. A client counts once
 * however many purchases match. Only the workspace's own coach may ask, only with his own live packages
 * (the create route's rule and 400), and the answer is the number alone.
 */
@Injectable()
export class CommunityPackageReachService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CommunityAccessService,
    private readonly packages: CommunityCohortWriteRepository,
  ) {}

  async reach(user: User, workspaceId: string, raw: unknown): Promise<PackageReachResponse> {
    const workspace = await this.access.findWorkspace(workspaceId);
    if (!workspace) throw new NotFoundException(NOT_FOUND);
    const coachId = workspace.coach_id;
    if (user.id !== coachId) throw new ForbiddenException(FORBIDDEN);
    const ids = packageIdsOf(raw);
    if (
      !ids ||
      ids.length === 0 ||
      ids.length > MAX_PACKAGES ||
      (await this.packages.coachPackageCount(coachId, ids)) !== ids.length
    ) {
      throw new BadRequestException(BAD_PACKAGES);
    }
    const client_count = await this.prisma.user.count({
      where: {
        coach_id: coachId,
        community_workspace_bans: { none: { workspace_id: workspace.id, lifted_at: null } },
        purchases_as_client: {
          some: { coach_user_id: coachId, package_id: { in: ids }, ...liveAccessWhere() },
        },
      },
    });
    return PackageReachResponseSchema.parse({ client_count });
  }
}
