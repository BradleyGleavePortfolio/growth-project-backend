import type { PrismaService } from '../prisma.service';
import { winModerationWorkspaceId } from './community-wins.policy';

/** True when two people meet in a community: in a common workspace, or in the wins of one coach. */
export async function sharesCommunity(
  prisma: PrismaService,
  a: string,
  b: string,
): Promise<boolean> {
  return (await sharesWorkspace(prisma, a, b)) || (await sharesWinsCircle(prisma, a, b));
}

/** True when both users hold (or own) a membership in a common workspace. */
async function sharesWorkspace(prisma: PrismaService, a: string, b: string): Promise<boolean> {
  const workspacesOf = async (userId: string): Promise<Set<string>> => {
    const [memberships, owned] = await Promise.all([
      prisma.communityMembership.findMany({
        where: { user_id: userId },
        select: { workspace_id: true },
      }),
      prisma.communityWorkspace.findMany({
        where: { coach_id: userId },
        select: { id: true },
      }),
    ]);
    return new Set([...memberships.map((m) => m.workspace_id), ...owned.map((w) => w.id)]);
  };
  const [wa, wb] = await Promise.all([workspacesOf(a), workspacesOf(b)]);
  for (const w of wa) if (wb.has(w)) return true;
  return false;
}

/**
 * B-610-1: true when the target's wins can appear in the viewer's wins
 * feed (or the other way round): both are clients of the same coach, that
 * coach runs a community workspace (the wins audience). Wins are shown
 * without any cohort membership, so this is what lets a never-joined member
 * block a teammate they can see.
 */
async function sharesWinsCircle(prisma: PrismaService, a: string, b: string): Promise<boolean> {
  const users = await prisma.user.findMany({
    where: { id: { in: [a, b] } },
    select: { id: true, role: true, coach_id: true, deleted_at: true },
  });
  const ua = users.find((u) => u.id === a);
  const ub = users.find((u) => u.id === b);
  if (!ua || !ub || ua.deleted_at || ub.deleted_at) return false;
  if (ua.role !== 'student' || ub.role !== 'student') return false;
  if (!ua.coach_id || ua.coach_id !== ub.coach_id) return false;
  // Blocking only ever reduces contact, so a ban on either side does not
  // take this safety control away.
  return (await winModerationWorkspaceId(prisma, ua.coach_id)) !== null;
}
