/**
 * Seat LO, growth-project-backend#1466 round 1, finding B1: the word check refuses the everyday kitchen words "spices"
 * and "spiced", because the ending it allows after a listed word makes another word of it. Until this change a space
 * and a challenge took them; now they are refused with the sentence about abusive or explicit language.
 */
import 'reflect-metadata';
import type { User } from '@prisma/client';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { checkCommunityText } from '../../../src/community/safety/community-content-filter';
import { safetyWithBlocks } from './safety-test-helpers';

const stub = <T>(v: unknown): T => v as T;
const coach = stub<User>({ id: 'coach-1', role: 'coach' });
const WS = '11111111-1111-4111-8111-111111111111';
const SPACE = '22222222-2222-4222-8222-222222222222';
const access = {
  findWorkspace: async () => ({ id: WS, coach_id: coach.id }),
  findCohort: async () => ({ id: SPACE, workspace_id: WS }),
  isWorkspaceCoach: async () => true,
  canAccessCohort: async () => true,
  canAccessWorkspace: async () => true,
};
/** The status of what a write threw, or "written" once it reached the database call. */
const outcome = async (write: Promise<unknown>, stored: jest.Mock) => {
  const status = await write.then(
    () => null,
    (e: { status?: number }) => e.status ?? null,
  );
  return stored.mock.calls.length > 0 ? 'written' : status;
};

describe('everyday words of a kitchen are not abusive words', () => {
  it.each([
    'Spices of the week',
    'Use spices instead of salt',
    'Spiced chicken bowl',
    'Spicing up your meal prep',
  ])('%s', (text) => {
    expect(checkCommunityText(text).allowed).toBe(true);
  });

  it('the listed word itself and its plural stay refused', () => {
    const plain = (s: string) =>
      s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
    for (const word of ['fcvp', 'fcvpf'])
      expect(checkCommunityText(plain(word)).allowed).toBe(false);
  });

  it.each([{ name: 'Spices and sauces' }, { name: 'Recipes', description: 'Meals, spices, prep' }])(
    'a space takes %j, new and on a save',
    async (body) => {
      const repo = {
        findById: jest.fn(async () => ({
          id: SPACE,
          workspace_id: WS,
          name: 'Food',
          packages: [],
        })),
        nameTakenInWorkspace: jest.fn(async () => false),
        create: jest.fn(),
        update: jest.fn(),
      };
      const spaces = new CommunityCohortWriteService(stub(access), stub(repo), safetyWithBlocks());
      expect(await outcome(spaces.create(coach, WS, stub(body)), repo.create)).toBe('written');
      expect(await outcome(spaces.update(coach, SPACE, stub(body)), repo.update)).toBe('written');
    },
  );

  it('a challenge takes them, new and on an edit', async () => {
    const repo = {
      findChallengeById: jest.fn(async () => ({
        id: SPACE,
        workspace_id: WS,
        cohort_id: null,
        archived_at: null,
        created_by_id: coach.id,
      })),
      createChallenge: jest.fn(),
      updateChallenge: jest.fn(),
    };
    const challenges = new CommunityChallengesService(
      stub(access),
      stub(repo),
      stub({}),
      stub({}),
      stub({}),
      safetyWithBlocks(),
    );
    const body = { title: 'Salt free week', description: 'Cook with spices, not salt' };
    expect(await outcome(challenges.create(coach, WS, body), repo.createChallenge)).toBe('written');
    expect(await outcome(challenges.edit(coach, SPACE, body), repo.updateChallenge)).toBe(
      'written',
    );
  });
});
