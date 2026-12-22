// RENEWAL-BOX-BE (owner #ALM-E168: "make a small second box to tick right under the first"). The "Before we
// start" agreement no longer says yes to plan renewal offers by itself. consult-consent-v20 (coached) and
// consult-consent-v19-coach-free are v19 / v18-coach-free with the offers sentence taken out of box 1 and put in
// its own optional box right under it. The box is sent on the same save (P0.plan_renewal_offers) and only a tick
// records the yes. Storage and the push provider are fakes; the real save (OnboardingService), the real Settings
// switch and enqueue gate (NotificationsService), the real sweep step (PlanRenewalService) and the real worker run.
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PlanRenewal } from '@prisma/client';
import { PlanRenewalService } from '../src/checkout/plan-renewal/plan-renewal.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import {
  ExpoPushClient,
  PushDeliveryService,
} from '../src/notifications/push/push-delivery.service';
import {
  CONSULT_CONSENT_COPIES,
  CONSULT_CONSENT_COPY_V18_COACH_FREE,
  CONSULT_CONSENT_COPY_V19,
  CONSULT_CONSENT_PLAN_OFFER_VERSIONS,
  consultConsentScreenText,
  consultConsentTextSha256,
} from '../src/onboarding/consult-consent-copy';
import {
  acceptedConsentVersions,
  currentConsentVersionOf,
} from '../src/onboarding/consultation-answers';
import { SaveConsultationDto } from '../src/onboarding/onboarding.dto';
import { OnboardingService } from '../src/onboarding/onboarding.service';
import { pushOutboxWorld } from './utils/push-outbox-fake';
import { stub } from './utils/trial-fakes';

// The sequence is running and the person is in New York, as in test/store-b2-renewal-offer-consent.spec.ts.
jest.mock('../src/checkout/plan-renewal/plan-renewal.state', () => ({
  ...jest.requireActual('../src/checkout/plan-renewal/plan-renewal.state'),
  planRenewalBlock: jest.fn(async () => null),
  planRenewalPushStillDue: jest.fn(async () => true),
}));
jest.mock('../src/notifications/recipient-timezone', () => ({
  ...jest.requireActual('../src/notifications/recipient-timezone'),
  resolveRecipientTimeZone: jest.fn(async () => 'America/New_York'),
}));

const COACHED = 'consult-consent-v20';
const COACH_FREE = 'consult-consent-v19-coach-free';
const NEW_VERSIONS = [COACHED, COACH_FREE];
/** The same two values the phone pins. */
const PINS: Record<string, string> = {
  [COACHED]: '1e6b18f6e480f59692eea6ff0e55e0d402ad6b62d734f8c66e99775f3d03a439',
  [COACH_FREE]: 'afb85fc314b288d1aee81e396d2a8b8bc84e0f641b90fdbc84f9c0c06a0e4935',
};
const OFFERS_SENTENCE =
  'TGP Fitness may send me plan renewal offers, which I can turn off in Settings.';
const OFFERS_BOX = `Optional: ${OFFERS_SENTENCE}`;

type Row = Record<string, unknown>;
const CLIENT = 'client-1';
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-06-02T18:00:00Z'); // 14:00 in New York: outside quiet hours
const LATER = new Date(NOW.getTime() + 60_000);
const LAST = new Date(NOW.getTime() + 120_000);

/** The P0 a phone sends; `box` is the second box: true, false, or absent. */
const p0 = (copy_version: string, box?: unknown) => ({
  agreed: true,
  copy_version,
  agreed_at: '2026-06-02T17:59:00.000Z',
  text_sha256: PINS[copy_version] ?? consultConsentTextSha256(copy_version) ?? '',
  ...(box === undefined ? {} : { plan_renewal_offers: box }),
});

function makeWorld() {
  const push = pushOutboxWorld({ now: () => NOW });
  push.tokens[CLIENT] = 'ExponentPushToken[renewalboxrenewalbox]';
  const intakes: Row[] = [];
  const revisions: Row[] = [];
  const upsert = jest.fn(async (a: { where: { user_id: string }; create: Row; update: Row }) => {
    const row = push.prefs[a.where.user_id];
    return (push.prefs[a.where.user_id] = row ? { ...row, ...a.update } : { ...a.create });
  });
  const db = {
    ...push.db,
    user: {
      ...push.db.user,
      // GET /me/onboarding looks for a live coach; the push worker reads the token.
      findUnique: jest.fn(async (a: { where: { id: string } }) => ({
        ...(await push.db.user.findUnique(a)),
        coach_id: 'coach-1',
      })),
    },
    notification: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async (a: { data: object }) => ({ id: 'n-1', ...a.data })),
    },
    notificationPreferences: {
      ...push.db.notificationPreferences,
      upsert,
      create: jest.fn(async (a: { data: Row }) => (push.prefs[CLIENT] = { ...a.data })),
      update: jest.fn(
        async (a: { data: Row }) => (push.prefs[CLIENT] = { ...push.prefs[CLIENT], ...a.data }),
      ),
    },
    clientOnboardingIntake: {
      findUnique: jest.fn(async (a: { where: Row }) => {
        const row = intakes.find((i) => i.client_id === a.where.client_id);
        return row ? { ...row } : null;
      }),
      create: jest.fn(async (a: { data: Row }) => {
        const row = { id: 'intake-1', completed_at: null, completion_claim_token: null, ...a.data };
        intakes.push(row);
        return { ...row };
      }),
      updateMany: jest.fn(async (a: { where: Row; data: Row }) => {
        const i = intakes.findIndex((r) => Object.entries(a.where).every(([k, v]) => r[k] === v));
        if (i >= 0) intakes[i] = { ...intakes[i], ...a.data };
        return { count: i >= 0 ? 1 : 0 };
      }),
    },
    clientOnboardingIntakeRevision: {
      create: jest.fn(async (a: { data: Row }) => {
        revisions.push(a.data);
        return a.data;
      }),
    },
    planRenewal: { updateMany: jest.fn(async () => ({ count: 1 })) },
    connectAccount: {
      findUnique: jest.fn(async () => ({
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        disabled_reason: null,
        deauthorized_at: null,
      })),
    },
    // All or nothing, as the database: an error puts the three tables back.
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const before = { intakes: [...intakes], revisions: [...revisions], prefs: { ...push.prefs } };
      try {
        return await fn(db);
      } catch (err) {
        intakes.splice(0, intakes.length, ...before.intakes);
        revisions.splice(0, revisions.length, ...before.revisions);
        for (const k of Object.keys(push.prefs)) delete push.prefs[k];
        Object.assign(push.prefs, before.prefs);
        throw err;
      }
    }),
  };
  class Clocked extends PushDeliveryService {
    protected now(): Date {
      return new Date(NOW.getTime());
    }
  }
  const delivery = new Clocked(
    stub<ConstructorParameters<typeof PushDeliveryService>[0]>(db),
    stub<ExpoPushClient>({
      send: jest.fn(async (m: unknown[]) =>
        m.map((_x, i) => ({ status: 'ok', id: `ticket-${i}` })),
      ),
      getReceipts: jest.fn(async () => ({})),
    }),
  );
  delivery.autoDrain = false;
  const notifications = new NotificationsService(
    stub<ConstructorParameters<typeof NotificationsService>[0]>(db),
    undefined,
    undefined,
    delivery,
  );
  const onboarding = new OnboardingService(
    stub<ConstructorParameters<typeof OnboardingService>[0]>(db),
    stub<ConstructorParameters<typeof OnboardingService>[1]>({}),
    stub<ConstructorParameters<typeof OnboardingService>[2]>({}),
  );
  const renewal = new PlanRenewalService(
    stub<ConstructorParameters<typeof PlanRenewalService>[0]>(db),
    notifications,
  );
  const save = (answers: Row, at = NOW) =>
    onboarding.saveConsultation(CLIENT, { version: 'consult-v1', answers }, at);
  /** The time of the yes to renewal offers, or null (no row is no). */
  const yes = () => push.prefs[CLIENT]?.plan_renewal_offers_opt_in_at ?? null;
  const settings = (on: boolean) =>
    notifications.updatePreferences(CLIENT, { plan_renewal_offers: on });
  /** Day `day` of the renewal sequence: the sweep step, then the push worker. */
  const sweep = async (day: number) => {
    const row = stub<PlanRenewal>({
      id: 'r1',
      client_user_id: CLIENT,
      coach_user_id: 'coach-1',
      status: 'active',
      pushed_step: day - 1,
      ended_at: new Date(NOW.getTime() - day * DAY - 2 * 60 * 60 * 1000),
    });
    expect(await renewal['advance'](row, NOW)).toBe('pushed');
    await delivery.drain();
  };
  const sentDays = () =>
    push.rows.filter((r) => r.status === 'sent').map((r) => Number(r.dedupe_key?.split(':').pop()));
  return {
    intakes,
    revisions,
    prefs: push.prefs,
    upsert,
    onboarding,
    save,
    yes,
    settings,
    sweep,
    sentDays,
  };
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'saved',
    (err: { getResponse?: () => unknown }) =>
      (err.getResponse?.() as { code?: string } | undefined)?.code,
  );

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterAll(() => jest.restoreAllMocks());

describe('RENEWAL-BOX: the two-box "Before we start" versions', () => {
  it.each([
    [COACHED, CONSULT_CONSENT_COPY_V19],
    [COACH_FREE, CONSULT_CONSENT_COPY_V18_COACH_FREE],
  ])(
    '%s is the one-box screen with the offers sentence moved to its own box under box 1',
    (version, oneBox) => {
      const entry = CONSULT_CONSENT_COPIES[version];
      expect(entry).toBeDefined();
      const box1 = oneBox.box1Label.replace(` ${OFFERS_SENTENCE}`, '');
      expect(box1).not.toBe(oneBox.box1Label);
      expect(entry.copy.box1Label).toBe(box1);
      expect(consultConsentScreenText(entry.copy)).toBe(
        [oneBox.title, ...oneBox.paragraphs, box1, OFFERS_BOX, oneBox.footer].join('\n\n'),
      );
    },
  );

  it.each(NEW_VERSIONS)(
    '%s: the pinned digest is the digest of its text, and equals the phone pin',
    (version) => {
      const entry = CONSULT_CONSENT_COPIES[version];
      expect(entry).toBeDefined();
      const text = consultConsentScreenText(entry.copy);
      expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(PINS[version]);
      expect(entry.text_sha256).toBe(PINS[version]);
      expect(text).not.toMatch(/consent/i); // RCW 19.373.010(6)(b)(i), as the one-box screens
    },
  );

  it.each(NEW_VERSIONS)(
    '%s is accepted by default, only with its own digest, and is no yes by itself',
    (version) => {
      expect(acceptedConsentVersions({})).toContain(version);
      expect(currentConsentVersionOf(p0(version), {})).toBe(version);
      const other = NEW_VERSIONS.find((v) => v !== version) ?? '';
      expect(currentConsentVersionOf({ ...p0(version), text_sha256: PINS[other] }, {})).toBeNull();
      expect(CONSULT_CONSENT_PLAN_OFFER_VERSIONS.has(version)).toBe(false);
    },
  );
});

describe('RENEWAL-BOX: one save records the agreement and the second box', () => {
  it.each(NEW_VERSIONS)(
    '%s, box ticked: the yes is saved with the agreement, at the same time',
    async (version) => {
      const w = makeWorld();
      await w.save({ P0: p0(version, true) });
      expect(w.intakes[0]).toMatchObject({
        disclaimer_version: version,
        disclaimer_accepted_at: NOW,
      });
      expect(w.prefs[CLIENT]).toEqual({ user_id: CLIENT, plan_renewal_offers_opt_in_at: NOW });
      // The proof: the kept revision holds the version, the digest of the words shown (box 2 included) and the choice.
      expect(w.revisions[0]).toMatchObject({
        disclaimer_version: version,
        disclaimer_accepted_at: NOW,
        answers: {
          P0: { copy_version: version, text_sha256: PINS[version], plan_renewal_offers: true },
        },
      });
      expect((await w.onboarding.getOnboarding(CLIENT)).answers.P0).toMatchObject({
        plan_renewal_offers: true,
      });
    },
  );

  it.each([
    [COACHED, 'empty', false],
    [COACHED, 'missing', undefined],
    [COACH_FREE, 'empty', false],
    [COACH_FREE, 'missing', undefined],
  ])('%s, box %s: the agreement counts and no yes is saved', async (version, _box, value) => {
    const w = makeWorld();
    await w.save({ P0: p0(version, value) });
    expect(w.intakes[0]).toMatchObject({
      disclaimer_version: version,
      disclaimer_accepted_at: NOW,
    });
    expect(w.prefs).toEqual({});
    await expect(w.save({ P0: p0(version, value), L2: '7_8' }, LATER)).resolves.toMatchObject({
      revision: 2,
    });
    expect(w.yes()).toBeNull();
  });

  it('the answer to the first save is lost and the phone sends it again: one yes, at the first time', async () => {
    const w = makeWorld();
    await w.save({ P0: p0(COACHED, true) });
    await w.save({ P0: p0(COACHED, true) }, LATER);
    expect(w.yes()).toBe(NOW);
    expect(w.intakes[0]).toMatchObject({ disclaimer_accepted_at: NOW });
  });

  it('both or neither: when the yes cannot be written the agreement is not either, and a retry saves both', async () => {
    const w = makeWorld();
    w.upsert.mockRejectedValueOnce(new Error('connection dropped'));
    await expect(w.save({ P0: p0(COACHED, true) })).rejects.toThrow('connection dropped');
    expect([w.intakes, w.revisions, w.prefs]).toEqual([[], [], {}]);
    await w.save({ P0: p0(COACHED, true) }, LATER);
    expect(w.intakes[0]).toMatchObject({
      disclaimer_version: COACHED,
      disclaimer_accepted_at: LATER,
    });
    expect(w.yes()).toBe(LATER);
  });

  it('turned off in Settings stays off through later saves that carry the same agreement', async () => {
    const w = makeWorld();
    await w.save({ P0: p0(COACHED, true) });
    await w.settings(false);
    await w.save({ P0: p0(COACHED, true), L2: '7_8' }, LATER);
    await w.save({ L2: '6_7' }, LAST);
    expect(w.yes()).toBeNull();
  });
});

describe('RENEWAL-BOX: the client goes back and changes the box', () => {
  it('empty, then ticked: the yes is saved then, and the time of the agreement does not move', async () => {
    const w = makeWorld();
    await w.save({ P0: p0(COACHED, false) });
    await w.save({ P0: p0(COACHED, true) }, LATER);
    expect(w.yes()).toBe(LATER);
    expect(w.intakes[0]).toMatchObject({
      disclaimer_version: COACHED,
      disclaimer_accepted_at: NOW,
    });
  });

  it.each([
    ['empty', false],
    ['missing', undefined],
  ])('ticked, then %s: the yes is taken back', async (_box, value) => {
    const w = makeWorld();
    await w.save({ P0: p0(COACHED, true) });
    await w.save({ P0: p0(COACHED, value) }, LATER);
    expect(w.yes()).toBeNull();
    expect(w.intakes[0]).toMatchObject({ disclaimer_accepted_at: NOW });
  });

  it('ticked, then an older screen that has no second box: that is no choice, the yes stays', async () => {
    const w = makeWorld();
    await w.save({ P0: p0(COACHED, true) });
    await w.save({ P0: p0('consult-consent-v18') }, LATER);
    expect(w.yes()).toBe(NOW);
  });
});

describe('RENEWAL-BOX: a yes given before is not taken away by a box left empty', () => {
  it.each([
    ['empty', false],
    ['missing', undefined],
  ])(
    'a yes from Settings stays when the agreement is saved with the box %s',
    async (_box, value) => {
      const w = makeWorld();
      await w.settings(true);
      const first = w.yes();
      expect(first).toBeInstanceOf(Date);
      await w.save({ P0: p0(COACHED, value) });
      await w.save({ P0: p0(COACHED, value), L2: '7_8' }, LATER);
      expect(w.yes()).toBe(first);
    },
  );

  it.each(['consult-consent-v19', 'consult-consent-v18-coach-free'])(
    '%s from an older app still records the yes, and keeps it when a new version follows with the box empty',
    async (version) => {
      const w = makeWorld();
      await w.save({ P0: p0(version) });
      expect(w.yes()).toBe(NOW);
      expect((await w.onboarding.getOnboarding(CLIENT)).consent_recorded).toBe(true);
      await w.save({ P0: p0(COACHED, false) }, LATER);
      expect(w.yes()).toBe(NOW);
    },
  );

  it('the other notification choices on the row are left alone', async () => {
    const w = makeWorld();
    w.prefs[CLIENT] = { user_id: CLIENT, digest_push: true, plan_renewal_offers_opt_in_at: null };
    await w.save({ P0: p0(COACHED, true) });
    expect(w.prefs[CLIENT]).toEqual({
      user_id: CLIENT,
      digest_push: true,
      plan_renewal_offers_opt_in_at: NOW,
    });
  });
});

describe('RENEWAL-BOX: the field is checked before anything is stored', () => {
  it.each([
    ['a word', p0(COACHED, 'yes')],
    ['a number', p0(COACHED, 1)],
    ['null', p0(COACHED, null)],
    ['v19, whose one box already holds the offers', p0('consult-consent-v19', false)],
    ['v18-coach-free, the same with no coach', p0('consult-consent-v18-coach-free', true)],
    ['v18, which never showed the offers', p0('consult-consent-v18', true)],
  ])('400 invalid_answers for %s', async (_case, P0) => {
    const w = makeWorld();
    expect(await codeOf(w.save({ P0 }))).toBe('invalid_answers');
    expect([w.intakes, w.revisions, w.prefs]).toEqual([[], [], {}]);
  });

  it('a ticked box with the digest of another text is 409 consent_missing and records no yes', async () => {
    const w = makeWorld();
    const P0 = { ...p0(COACHED, true), text_sha256: PINS[COACH_FREE] };
    expect(await codeOf(w.save({ P0 }))).toBe('consent_missing');
    expect([w.intakes, w.revisions, w.prefs]).toEqual([[], [], {}]);
  });

  it('the route body passes the field through (whitelist and forbidNonWhitelisted)', async () => {
    const body = plainToInstance(SaveConsultationDto, {
      version: 'consult-v1',
      answers: { P0: p0(COACHED, true) },
    });
    expect(await validate(body, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    expect(body.answers.P0).toEqual(p0(COACHED, true));
  });
});

describe('RENEWAL-BOX: the sweep sends the Day 1 and Day 7 offers only after a tick', () => {
  it.each([
    [COACHED, 'ticked', true, [0, 1, 7]],
    [COACH_FREE, 'ticked', true, [0, 1, 7]],
    [COACHED, 'empty', false, [0]],
    [COACHED, 'missing', undefined, [0]],
    [COACH_FREE, 'empty', false, [0]],
    ['consult-consent-v19', 'part of the one box', undefined, [0, 1, 7]],
    ['consult-consent-v18', 'never shown', undefined, [0]],
  ])('%s, box %s', async (version, _box, value, days) => {
    const w = makeWorld();
    await w.save({ P0: p0(version, value) });
    for (const day of [0, 1, 7]) await w.sweep(day);
    expect(w.sentDays()).toEqual(days);
  });
});
