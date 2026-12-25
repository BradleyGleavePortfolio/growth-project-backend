// LO lens: a break, expected red
jest.mock('../src/auth/auth.service', () => jest.requireActual('../src/auth/m9-google-first-join.service'));
// LOCK-HOLDS-BE - a client who is in already and signs in with a code is
// told so by every door, as POST /auth/attach-invite-code always did: `already_attached: true`. The
// phone reads that field and shows no package page to somebody who has joined. A first join, a join
// that is still to be paid and a refused one answer as before, without the field. The real
// AuthService and the real attach over the stateful double; only the providers are stand-ins.
import 'reflect-metadata';
import type { JoinOutcome } from '../src/invite-codes/join-package';
import {
  COACH_A,
  COACH_B,
  addUser,
  attachServices,
  buildAttachDb,
  fakeVerifier,
} from './support/attach-fixture';

const provider: { user: Record<string, unknown> } = { user: {} };
jest.mock('@supabase/supabase-js', () => ({
  ...jest.requireActual('@supabase/supabase-js'),
  createClient: jest.fn(() => ({
    auth: {
      getUser: async () => ({ data: { user: provider.user }, error: null }),
      signInWithIdToken: async () => ({
        data: {
          session: { access_token: 'a-at', refresh_token: 'a-rt' },
          user: provider.user,
        },
        error: null,
      }),
    },
  })),
}));

const CLIENT = 'client-1';
const EMAIL = `${CLIENT}@example.test`;
const LINK_A = 'GP-AAAAAA';

async function build(coachId: string | null) {
  const db = buildAttachDb();
  db.relations.profile = () => null;
  addUser(db, { id: CLIENT, coach_id: coachId, email: EMAIL });
  Object.assign(
    db.state.user.find((u) => u.id === CLIENT)!,
    { supabase_id: 'sup-1' }, // a returning account of either provider
  );
  provider.user = {
    id: 'sup-1',
    email: EMAIL,
    email_confirmed_at: '2026-12-01T00:00:00Z',
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: {},
    identities: [{ provider: 'google', identity_data: { email_verified: true } }],
  };
  const verifier = fakeVerifier();
  verifier.isConfigured.mockReturnValue(true);
  verifier.verify.mockResolvedValue({ sub: 'apple-1', email: EMAIL });
  const { auth, invites } = await attachServices(db, { verifier });
  const doors: Record<string, () => Promise<object>> = {
    google: () => auth.googleAuth('g-tok', LINK_A),
    apple: () => auth.appleAuth('a-tok', undefined, LINK_A),
    'role step': () => auth.selectRole(CLIENT, 'student', LINK_A),
  };
  return { invites, enter: (door: string) => doors[door]() };
}

/** The whole answer of a door for this client, but the fields under test. */
const base = (door: string, coachId: string | null) => {
  if (door === 'role step') return { role: 'student', coach_id: coachId };
  return {
    ...(door === 'apple'
      ? { access_token: 'a-at', refresh_token: 'a-rt' }
      : { access_token: 'g-tok' }),
    is_new_user: false,
    user: {
      id: CLIENT,
      email: EMAIL,
      name: CLIENT,
      role: 'student',
      coach_id: coachId,
      profile: null,
    },
  };
};
const joined = (door: string, yes: boolean) =>
  door === 'role step' ? {} : { invite_attached: yes };
const DOORS = ['google', 'apple', 'role step'];
const joinOf = (status: JoinOutcome['status']): JoinOutcome => ({
  status,
  grant_mode: 'none',
  package: {
    id: 'p-1',
    name: 'Monthly plan',
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'recurring',
    interval: 'month',
    interval_count: 1,
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    duration_periods: null,
    trial_days: 0,
    is_free: false,
    quote: null,
  },
  coach: { id: COACH_A, first_name: 'Coach' },
  code: LINK_A,
});

describe('LOCK-HOLDS-BE - the answers of sign-in say that a client is in already', () => {
  it.each(DOORS)('b1 %s: in already: the field is true, and nothing else moves', async (door) => {
    const w = await build(COACH_A);
    expect(await w.enter(door)).toEqual({
      ...base(door, COACH_A),
      ...joined(door, true),
      already_attached: true,
    });
  });

  it.each(DOORS)('b2 %s: a first join answers as before', async (door) => {
    const w = await build(null);
    const answer = await w.enter(door);
    expect(answer).toEqual({ ...base(door, COACH_A), ...joined(door, true) });
    expect(answer).not.toHaveProperty('already_attached');
    // The same person a second time.
    expect(await w.enter(door)).toMatchObject({ already_attached: true });
  });

  it.each(DOORS)('b3 %s: the package travels with the field, as attach sends it', async (door) => {
    const w = await build(COACH_A);
    const grant = { purchase_id: 'cp-1', package_id: 'p-1', status: 'already_active' as const };
    const join = joinOf('granted');
    jest.spyOn(w.invites, 'attachUserToCoachByCode').mockResolvedValueOnce({
      role: 'student',
      coach_id: COACH_A,
      already_attached: true,
      grant,
      join,
    });
    expect(await w.enter(door)).toEqual({
      ...base(door, COACH_A),
      ...joined(door, true),
      already_attached: true,
      invite_grant: grant,
      invite_join: join,
    });
  });

  it.each(DOORS)('b4 %s: a join that is still to be paid does not carry it', async (door) => {
    const w = await build(null);
    const join = joinOf('checkout_required');
    jest.spyOn(w.invites, 'attachUserToCoachByCode').mockResolvedValueOnce({
      role: 'student',
      coach_id: null,
      already_attached: false,
      join,
    });
    const answer = await w.enter(door);
    expect(answer).toEqual({ ...base(door, null), ...joined(door, false), invite_join: join });
  });

  it('b5 a client of another coach is refused as before, without the field', async () => {
    for (const door of ['google', 'apple']) {
      const w = await build(COACH_B);
      expect(await w.enter(door)).toEqual({
        ...base(door, COACH_B),
        invite_attached: false,
        invite_attach_error: 'already_attached_to_different_coach',
      });
    }
    const w = await build(COACH_B);
    await expect(w.enter('role step')).rejects.toMatchObject({ status: 409 });
  });
});
