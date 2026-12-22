/**
 * LO lens, round 2 of #1325. A client with no saved name finishes the consultation and is flagged for
 * extra care. The coach's alert names nobody, and a tap opens GET /coach/clients/:clientId/consultation,
 * whose `client_name` is the only word on the phone's page that says whose answers these are
 * (ClientConsultationScreen: "Client" when it is null). Rule 1 of DECISION 7947519213: where the row
 * does not show the email, a client with no name reads "Client (the client's email)".
 */
import 'reflect-metadata';
import { OnboardingService } from '../src/onboarding/onboarding.service';
import { flaggedClientPayload } from '../src/onboarding/flagged-join-alert';
import { AT, db, make, person } from './support/name-doubles';

const NOW = new Date('2026-12-22T09:00:00Z');

/** What the consultation page of client `id` is told its client is called, for the coach `reader`. */
async function heading(id: string, name: string, email: string, reader = 'co1') {
  const people = [
    person(name, { id, email, deleted_at: null }),
    { id: 'co1', name: 'Kay Coach', email: 'kay@example.com', role: 'coach', coach_id: null },
    { id: 'co2', name: 'Max Coach', email: 'max@example.com', role: 'coach', coach_id: null },
  ];
  const prisma = db({
    user: {
      findUnique: async (q) =>
        people.find((p) => p.id === (q as { where: { id: string } }).where.id) ?? null,
    },
    clientOnboardingIntake: {
      findUnique: async () => ({ id: 'in1', current_revision: 1, completed_at: AT }),
    },
    clientOnboardingIntakeRevision: {
      findUnique: async () => ({
        version: 'v1',
        revision: 1,
        cause: 'complete',
        answers: { P1: 'yes' },
        disclaimer_version: null,
        disclaimer_accepted_at: null,
        screening_any_yes: true,
        created_at: AT,
      }),
    },
  });
  const view = await make(OnboardingService, prisma, {}).getCoachConsultation(
    reader,
    id,
    undefined,
    NOW,
  );
  return view.client_name;
}

describe('the consultation answers of a client with no name say whose they are', () => {
  it('the alert that leads there carries only the id, so the page has to say it', () => {
    expect(flaggedClientPayload('cl1')).toMatchObject({ actionParams: { clientId: 'cl1' } });
  });

  it.each(['', '  ', 'jo.smith@example.com'])('saved name %p', async (name) => {
    expect(await heading('cl1', name, 'jo.smith@example.com')).toBe(
      'Client (jo.smith@example.com)',
    );
  });

  it('three clients with no name are three different headings', async () => {
    const three = await Promise.all(
      ['jo.smith', 'kim.lee', 'relay7'].map((e, i) => heading(`cl${i}`, '', `${e}@example.com`)),
    );
    expect(new Set(three).size).toBe(3);
  });

  it('a real name reads as it is, and a coach without the client reads nothing', async () => {
    expect(await heading('cl1', ' Sam Lee ', 'jo.smith@example.com')).toBe('Sam Lee');
    await expect(heading('cl1', '', 'jo.smith@example.com', 'co2')).rejects.toThrow(
      'Consultation not found',
    );
  });
});
