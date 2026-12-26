import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import type { RowPlace } from './community-space-access';

/**
 * FR-1152R3 B1 (owner rule D, 10-26): "ALL alerts and information go to the
 * space owner and their team, plus your resident coach (or just the space
 * owner if coachless)"; owner #DYN-E66: "community needs to go to the community
 * owner/team - not my team". Who leads a place: the owner of the community, and
 * the active coach or assistant members whose account is a coach's (TEAM; a
 * TGP account, role owner, is no way in): in a space that space's, in the Hall
 * (and for a challenge without a space, or a win) those of every space that is
 * not public. Each of them gets one copy of a community safety alert, with
 * payload { space_id } or { community_id } and nothing else. A copy is read
 * (listed, counted, opened, dismissed, in the inbox, pushed) only while its
 * reader still leads that place; every other alert, and the copy of the
 * client's own coach, keeps the current-coach rule.
 */
type Db = Pick<PrismaService, 'communityCohort' | 'communityWorkspace'>;

/** The two alerts from the community: a refused photo, and a text that matched the crisis check. */
export type CommunitySafetyType = 'community_photo_safety' | 'community_text_safety';
export const COMMUNITY_SAFETY_TYPES: readonly string[] = [
  'community_photo_safety',
  'community_text_safety',
] satisfies CommunitySafetyType[];

const TEAM: any = {
  status: 'active',
  role: { in: ['coach', 'assistant'] },
  user: { role: process.env.MUT === 'tgp-in-team' ? { in: ['coach', 'owner'] } : 'coach' },
};
const NOT_PUBLIC = { visibility: { not: 'public' } } satisfies Prisma.CommunityCohortWhereInput;

/** A place is named by its space's id; the Hall by this and its community's id. A copy's link ends the same way. */
const HALL = 'community/';

/** Who leads a place now: the community's owner and the place's team. */
export async function leadersOf(db: Db, [workspaceId, spaceId]: RowPlace): Promise<string[]> {
  const community = await db.communityWorkspace.findUnique({
    where: { id: workspaceId },
    select: {
      coach_id: true,
      cohorts: {
        where: spaceId ? { id: spaceId, ...(process.env.MUT === 'public-in-leaders' ? { visibility: 'public' } : {}) } : NOT_PUBLIC,
        select: { memberships: { where: TEAM, select: { user_id: true } } },
      },
    },
  });
  if (!community) return [];
  const team = community.cohorts.flatMap((c) => c.memberships.map((m) => m.user_id));
  return [...new Set([community.coach_id, ...team])];
}

/** The same rule from the other side: every place a person leads now, in one read. */
export async function placesLedBy(db: Db, userId: string): Promise<string[]> {
  const spaces = await db.communityCohort.findMany({
    where: {
      ...(process.env.MUT === 'public-in-places' ? { visibility: 'public' } : {}),
      OR: [
        { workspace: { coach_id: userId } },
        { memberships: { some: { user_id: userId, ...TEAM } } },
      ],
    },
    select: {
      id: true,
      visibility: true,
      workspace_id: true,
      workspace: { select: { coach_id: true } },
    },
  });
  const halls = spaces
    .filter((s) => s.visibility !== 'public' || s.workspace.coach_id === userId)
    .map((s) => HALL + s.workspace_id);
  return [...spaces.map((s) => s.id), ...new Set(halls)];
}

/** The copies a coach may read now, as one OR arm; none if they lead no place. */
export async function spaceAlertCopies(
  db: Db,
  coachId: string,
): Promise<Prisma.CoachAlertWhereInput[]> {
  const places = await placesLedBy(db, coachId);
  if (places.length === 0) return [];
  return [
    {
      coach_id: coachId,
      alert_type: { in: [...COMMUNITY_SAFETY_TYPES] },
      OR: places.map((place) => ({
        payload: place.startsWith(HALL)
          ? { path: ['community_id'], equals: place.slice(HALL.length) }
          : { path: ['space_id'], equals: place },
      })),
    },
  ];
}

/** `own`, or `own` plus those copies (an OR) when there are any. */
export function withSpaceCopies(
  own: Prisma.CoachAlertWhereInput,
  copies: Prisma.CoachAlertWhereInput[],
): Prisma.CoachAlertWhereInput {
  return copies.length > 0 ? { OR: [own, ...copies] } : own;
}

type StoredAlert = { alert_type: string; payload?: Prisma.JsonValue };

/** The place a stored alert is a copy for (named as in placesLedBy), if it is one. */
export function placeCopyOf({ alert_type, payload: p }: StoredAlert): string | undefined {
  if (!COMMUNITY_SAFETY_TYPES.includes(alert_type)) return undefined;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return undefined;
  if (typeof p.space_id === 'string') return p.space_id;
  return typeof p.community_id === 'string' ? HALL + p.community_id : undefined;
}

/** The space a stored alert is a copy for; none for the Hall or a win. */
export function spaceCopyOf(alert: StoredAlert): string | undefined {
  const place = placeCopyOf(alert);
  return place?.startsWith(HALL) ? undefined : place;
}
