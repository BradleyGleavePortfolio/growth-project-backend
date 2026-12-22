/**
 * NAME-SOURCE-BE, FIX ROUND 2 (AUDIT LO 7952076162, DECISION 7952131188). A client with no saved name
 * finishes the consultation and is flagged for extra care. The coach's alert names nobody, and a tap
 * opens GET /coach/clients/:clientId/consultation, whose `client_name` is the only word on the phone's
 * page that says whose answers these are. It reads "Client (the client's email)" for that client, and
 * whoever may not read the answers reads neither.
 */
import 'reflect-metadata';
import { flaggedClientPayload } from '../src/onboarding/flagged-join-alert';
import { OnboardingService } from '../src/onboarding/onboarding.service';
import { AT, db, EMAIL, make, person, stub } from './support/name-doubles';

const SHOWN = `Client (${EMAIL})`;
const NO_NAME = ['', '  ', EMAIL, `Jo ${EMAIL}`];

type Where = { where: Record<string, unknown>; select?: { name?: boolean } };
const coach = (id: string, coach_id: string | null = null) =>
  person(`Kay ${id}`, { id, email: `${id}@example.com`, role: 'coach', coach_id });

/**
 * The page of client `id` as `reader` gets it. co1 is a head coach with two assistant coaches: as1,
 * given cl1, and as2, given only cl2. co2 is another coach. `coach_id` is the client's coach now;
 * `gone`: the client's row is no longer there when the name is read.
 */
async function page(
  name: string,
  { id = 'cl1', email = EMAIL, reader = 'co1', coach_id = 'co1', gone = false } = {},
) {
  const client = person(name, { id, email, coach_id });
  const people = [client, coach('co1'), coach('co2'), coach('as1', 'co1'), coach('as2', 'co1')].map(
    (p) => ({ ...p, deleted_at: null }),
  );
  const given = ['as1', 'as2'].map((sub_coach_id, i) => ({
    ...{ id: `g${i}`, sub_coach_id, head_coach_id: 'co1' },
    ...{ client_id: `cl${i + 1}`, archived_at: null, unassigned_at: null },
  }));
  const first = async (q: unknown) => {
    const asked = Object.entries(stub<Where>(q).where);
    return given.find((row) => asked.every(([k, v]) => Reflect.get(row, k) === v)) ?? null;
  };
  const prisma = db({
    user: {
      findUnique: async (q) => {
        const { where, select } = stub<Where>(q);
        if (gone && select?.name) return null;
        return people.find((p) => p.id === where.id) ?? null;
      },
    },
    teamSubCoachAssignment: { findFirst: first },
    subCoachAssignment: { findFirst: first },
    clientOnboardingIntake: {
      findUnique: async () => ({ id: 'in1', current_revision: 1, completed_at: AT }),
    },
    clientOnboardingIntakeRevision: {
      findUnique: async () => ({
        ...{ version: 'v1', revision: 1, cause: 'complete', answers: { P1: 'yes' } },
        ...{ disclaimer_version: null, disclaimer_accepted_at: null },
        ...{ screening_any_yes: true, created_at: AT },
      }),
    },
  });
  return make(OnboardingService, prisma, {}).getCoachConsultation(reader, id, undefined, AT);
}

describe('the consultation answers of a client with no name say whose they are', () => {
  it('the alert that leads there carries only the id, so the page has to say it', () => {
    expect(flaggedClientPayload('cl1')).toMatchObject({ actionParams: { clientId: 'cl1' } });
    expect(JSON.stringify(flaggedClientPayload('cl1'))).not.toContain('Client (');
  });

  it.each(NO_NAME)('a client saved as %p reads with the email', async (name) => {
    expect((await page(name)).client_name).toBe(SHOWN);
  });

  it('three clients with no name are three different headings', async () => {
    const three = await Promise.all(
      ['jo.smith', 'kim.lee', 'relay7'].map((e, i) =>
        page('', { id: `cl${i + 1}`, email: `${e}@example.com` }),
      ),
    );
    expect(three.map((v) => v.client_name)).toEqual([
      'Client (jo.smith@example.com)',
      'Client (kim.lee@example.com)',
      'Client (relay7@example.com)',
    ]);
  });

  it('a real name reads as it is, trimmed, without the email (control)', async () => {
    expect((await page(' Sam Lee ')).client_name).toBe('Sam Lee');
  });

  it('a client whose row is gone has no heading, as before', async () => {
    expect((await page('', { gone: true })).client_name).toBeNull();
  });

  it.each([
    ['the assistant coach given that client', { reader: 'as1' }],
    ["the head coach of the client's coach", { coach_id: 'as1' }],
    ['the coach the client moved to', { reader: 'co2', coach_id: 'co2' }],
  ])('%s reads it too', async (_who, at) => {
    expect((await page('', at)).client_name).toBe(SHOWN);
  });
});

describe("who never reads the client's email there", () => {
  it.each([
    ['another coach', { reader: 'co2' }],
    ['a coach the client left', { coach_id: 'co2' }],
    ['an assistant coach without that client', { reader: 'as2' }],
    ['an assistant coach of the coach the client left', { reader: 'as1', coach_id: 'co2' }],
    ['the client', { reader: 'cl1' }],
  ])('%s gets the same 404 as for no answers at all', async (_who, at) => {
    for (const name of [...NO_NAME, 'Sam Lee']) {
      const refused = await page(name, at).then((v) => JSON.stringify(v), String);
      expect(refused).toBe('NotFoundException: Consultation not found');
    }
  });

  it('the email is in no other field of the answer and in no log line', async () => {
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((out) =>
      jest.spyOn(out, 'write').mockImplementation((text) => written.push(String(text)) > 0),
    );
    const { client_name, ...rest } = await page('').finally(() =>
      spies.forEach((spy) => spy.mockRestore()),
    );
    expect(client_name).toBe(SHOWN);
    expect(JSON.stringify([rest, written])).not.toContain('jo.smith');
  });
});
