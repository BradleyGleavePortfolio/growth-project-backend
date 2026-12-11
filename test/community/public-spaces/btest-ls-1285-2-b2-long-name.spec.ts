/**
 * LS-1285-2 B2 (B-TEST, red at bb0da5df): one long stored name takes the coach's public link down for everyone.
 *
 * The name list is now everyone the coach's community knows, link joiners included, and the matcher is built from it
 * on every request with a function that calls itself once per character of a name (namesPattern, service :94-121).
 * Sign-up takes a name of any length (RegisterDto: MinLength(1), no upper bound). With one stored name of a few
 * thousand characters the build throws RangeError (call stack), find() rejects, and GET /api/public/spaces/:token and
 * GET /s/:token answer 500 on every public space of that coach until somebody edits that account.
 *
 * The row goes through the real find(). The double answers the list read by its `where`, as the fix round's does.
 */
import { JwksVerifierService } from '../../../src/auth/jwks.service';
import { CommunityPublicPreviewService } from '../../../src/community/public-spaces/community-public-preview.service';
import { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const TOKEN = 'Tok_en-0123456789abcde';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const SPACE = {
  id: '00000000-0000-4000-8000-0000000000b1',
  workspace_id: WORKSPACE,
  name: 'Everyone',
  description: null,
  coach_id: 'coach-1',
};
const COACH = { id: 'coach-1', name: 'Sam Rivera' };
const POST = 'Welcome, everyone. First session is on Monday.';

/** Two words of 3,000 letters each: far past the depth the build survives, far under any request size limit. */
const LONG_NAME = `A${'a'.repeat(2999)} B${'b'.repeat(2999)}`;

function serviceOver(joinerName: string): CommunityPublicPreviewService {
  // A link joiner: one membership row in this space, nothing else.
  const joiner = { id: 'joiner-1', name: joinerName };
  const prisma = stub<PrismaService>({
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('community_space_invites') ? [SPACE] : [],
    user: {
      findUniqueOrThrow: async () => ({ name: COACH.name, profile: null, coach_profile: null }),
      findUnique: async () => null,
      // Every list read the service makes excludes the coach and reaches a joiner through the membership row.
      findMany: async () => [joiner],
    },
    communityMembership: {
      findMany: async () => [
        {
          workspace_id: WORKSPACE,
          cohort_id: SPACE.id,
          status: 'active',
          user_id: joiner.id,
          user: { name: joiner.name },
        },
      ],
    },
    communityMessage: {
      findMany: async () => [
        {
          id: '00000000-0000-4000-8000-000000000001',
          body: POST,
          created_at: new Date(Date.UTC(2026, 10, 1, 7)),
        },
      ],
    },
    communitySpaceRead: { findMany: async () => [] },
  });
  return new CommunityPublicPreviewService(prisma, stub<JwksVerifierService>({}));
}

describe('LS-1285-2 B2: a long stored name never takes the public link down', () => {
  it('the preview still answers when one person in the community has a very long name', async () => {
    const view = await serviceOver(LONG_NAME).find(TOKEN);
    expect(view).not.toBeNull();
    expect(view?.posts[0]?.text).toBe(POST);
  });
});
