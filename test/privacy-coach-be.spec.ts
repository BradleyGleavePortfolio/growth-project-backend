// PRIVACY-COACH-BE (#ALM-E168, #ALM-E174): the privacy pages say what we keep about
// coaches and the people they invite, and what "delete" does to one post, message,
// photo, voice note or win. Words on the text a visitor sees; where the server's code
// makes a sentence true, a case reads that code, so the day it changes the page must too.
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CoachMessageMaterializer } from '../src/ai/gateway/materialisers/coach-message.materialiser';
import { CheckoutService } from '../src/checkout/checkout.service';
import { buildActionItems } from '../src/coach/brief/coach-brief.service';
import { CoachEffectivenessService } from '../src/coach/coach-effectiveness.service';
import { CommunityMessagesRepository } from '../src/community/messages/community-messages.repository';
import { CommunityPostsRepository } from '../src/community/posts/community-posts.repository';
import { PDF_MIME_TYPES } from '../src/coach-media/coach-media.dto';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { ERASURE_MANIFEST } from '../src/account-deletion/account-deletion.manifest';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import { MessageActionsService } from '../src/messaging/message-actions.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma.service';
import { renderHelpPage } from '../src/public-pages/help-pages.html';
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';
import { GuestCheckoutPiiScrubService } from '../src/storefront/guest-checkout-pii-scrub.service';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { renderPayPage } from '../src/storefront/pay-page.html';
import { GuestCheckoutDto } from '../src/storefront/storefront.dto';
import { SupabaseService } from '../src/supabase/supabase.service';

const ROOT = join(__dirname, '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** The list items and paragraphs of one section, as the reader sees them. */
function lines(page: TrustPage, heading: string): string[] {
  const html = renderTrustPage(page);
  const start = html.indexOf(`<h2>${heading}</h2>`);
  expect(start).toBeGreaterThan(0);
  const body = html.slice(start, html.indexOf('</section>', start));
  return [...body.matchAll(/<(li|p)>([\s\S]*?)<\/\1>/g)].map((m) =>
    m[2]
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}
const SHARED: Array<[TrustPage, string]> = [
  ['privacy', 'Who can see your data'],
  ['consumer-health', 'Categories we share'],
];

describe('1 to 3: what we keep about a coach', () => {
  const coach = () => lines('privacy', 'What we collect').filter((l) => /^If you coach/.test(l));

  it('one line names the setup answers, the addresses of invited people, the files and the nightly score', () => {
    expect(coach()).toEqual([
      'If you coach — your answers to the coach setup questions, such as your business name, bio and specialties (anyone with your invite link or a link to one of your packages can see your name, photo, business name, headline, bio and specialties); the email addresses of people you invite, so we can send the invitation and check that the right person uses it; and the videos and PDF files you upload for your clients. We also work out a score each night from how your clients stay, finish their first 90 days and message with you. The app does not show it; the TGP team can see it, and you can ask us for yours.',
    ]);
  });

  it('the invite page shows the name and business name, and a package page the name, photo and bio', () => {
    const landing: InviteLandingService = Reflect.construct(InviteLandingService, [null]);
    const invite = landing.renderValid({
      code: 'TGP-1',
      coach_name: 'Made Up Coach',
      business_name: 'Made Up Gym',
      accent_color: null,
      logo_url: null,
      deep_link_url: 'https://example.com/join/TGP-1',
      app_store_url: 'https://example.com/ios',
      play_store_url: 'https://example.com/android',
      android_package: 'com.example.app',
      platform: 'ios',
      nonce: 'n',
    });
    for (const shown of ['Made Up Coach', 'Made Up Gym']) expect(invite).toContain(shown);
    const pack = renderPayPage(
      {
        package_id: 'p',
        package_name: 'Monthly coaching',
        description: null,
        price_cents: 100,
        currency: 'usd',
        billing_cycle: 'one_time',
        trial_days: null,
        features: [],
        coach: {
          display_name: 'Made Up Coach',
          bio: 'Made up bio',
          avatar_url: 'https://example.com/me.png',
          verified: true,
        },
        stripe_publishable_key: '',
        share_link_enabled: true,
        due_today_cents: 100,
        recurring: null,
      },
      { token: 't', lp: null, onBehalfOf: 'a', nonce: 'n', returnUrl: 'https://example.com/p/t' },
    );
    for (const shown of ['Made Up Coach', 'Made up bio', 'https://example.com/me.png'])
      expect(pack).toContain(shown);
    // The setup answers the line gives as examples.
    const setup = read('src/coach/consultation/coach-consultation.service.ts');
    for (const answer of ['business_name', 'bio', 'specialties'])
      expect(setup).toContain(`${answer}: a.${answer},`);
  });

  it('the card behind an invite code shows the headline and specialties too, and the line names all it shows', async () => {
    const service: InviteCodesService = Reflect.construct(InviteCodesService, [
      {
        coachProfile: {
          findUnique: async () => ({
            business_name: 'Made Up Gym',
            headline: 'Strength after forty',
            bio: 'A made up bio.',
            specialties: ['strength'],
            user: { id: 'coach', name: 'Made Up Coach', role: 'coach' },
          }),
        },
      },
      { capture: () => undefined },
    ]);
    expect(await service.previewCode('TGP-ABCDEFG')).toEqual({
      valid: true,
      coach_id: 'coach',
      coach_name: 'Made Up Coach',
      business_name: 'Made Up Gym',
      branding: { accent_color: undefined, logo_url: undefined },
      headline: 'Strength after forty',
      specialties: ['strength'],
    });
    const [, seen] = /\(anyone with ([^)]*)\)/.exec(coach()[0]) ?? [];
    for (const shown of ['name', 'photo', 'business name', 'headline', 'bio', 'specialties'])
      expect(seen).toContain(shown);
  });

  it('the score still runs nightly on those three things, and the coach library takes PDFs and videos only', () => {
    const service = read('src/coach/coach-effectiveness.service.ts');
    expect(service).toContain('components: [completion, retention, engagement]');
    expect(read('src/coach/coach-effectiveness.scheduler.ts')).toContain(
      "COACH_EFFECTIVENESS_CRON_DEFAULT = '0 5 * * *'",
    );
    expect(PDF_MIME_TYPES).toEqual(['application/pdf']);
  });
});

/** The coach's score for one client of 61 days whose own score goes from `first` to `last`. */
async function coachScore(first: number, last: number): Promise<number> {
  const DAY = 24 * 60 * 60 * 1000;
  const joined = new Date(Date.now() - 61 * DAY);
  const row = (score: number, day: number) => ({
    user_id: 'client',
    risk_score: score,
    computed_at: new Date(joined.getTime() + day * DAY),
  });
  const db = {
    user: {
      findMany: async () => [{ id: 'client', created_at: joined, archived_at: null }],
      count: async () => 0,
    },
    clientOutcome: { count: async () => 0 },
    coachMessage: { groupBy: async () => [] },
    ptmPrediction: { findMany: async () => [row(first, 1), row(last, 50)] },
    coachEffectivenessScore: { create: async ({ data }: { data: { score: number } }) => data },
  };
  const service: CoachEffectivenessService = Reflect.construct(CoachEffectivenessService, [
    db,
    { getAuthorizedClientIds: async () => ['client'] },
  ]);
  return (await service.score('coach')).score;
}

describe("the health page: a client's score serves the client's own coaching only", () => {
  it.each([
    [
      'the line that lists the score',
      'It also includes a score that helps your coach see who may need a check-in. Used to coach you.',
    ],
    [
      'the sentence that says "only"',
      'We use consumer health data only to provide the personal training you ask for, to provide Roman and your coach’s AI drafts after you agree, to help Roman learn your coach’s methods without identifying you if you keep Roman’s memory on and the feature is on, to keep the service safe and secure, and to meet legal duties.',
    ],
  ])(
    '%s stands and is true: the score never moves the score of the coach',
    async (_name, words) => {
      expect(lines('consumer-health', 'Categories we collect and why').join(' ')).toContain(words);
      expect(await coachScore(0.9, 0.1)).toBe(await coachScore(0.1, 0.9));
    },
  );

  it('/privacy names no client score in the line about the coach', () => {
    expect(lines('privacy', 'What we collect').join(' ')).not.toMatch(/their own score/);
  });
});

it('4: /privacy says which purchase events go to the analytics company', () => {
  const [line] = lines('privacy', 'What we collect').filter((l) => /^Device, usage/.test(l));
  expect(line).toContain('PostHog, the analytics provider');
  expect(line).toMatch(
    / The analytics events include when you open or start a checkout and, for coaches, invoice amounts\.$/,
  );
  // The server's half; the phone sends the two checkout events.
  const billing = read('src/billing/billing.service.ts');
  expect(billing).toMatch(/capture\(coachId, Events\.INVOICE_PAID, \{\s*amount_paid_cents:/);
  expect(billing).toMatch(
    /capture\(coachId, Events\.INVOICE_PAYMENT_FAILED, \{\s*amount_due_cents:/,
  );
});

it("5: /privacy says that we keep the details left on a coach's web page, and where they go", () => {
  expect(lines('privacy', 'Who can see your data')).toContain(
    'We keep the details you leave on a coach’s web page. They go to that coach, and to a customer tool the coach has connected, such as HubSpot or Mailchimp.',
  );
  for (const tool of ['hubspot', 'mailchimp'])
    expect(existsSync(join(ROOT, `src/landing-pages/crm/${tool}.adapter.ts`))).toBe(true);
  expect(read('src/landing-pages/landing-pages.public.service.ts')).toMatch(
    /coachLandingLead\.create\(\{\s*data: \{[^}]*email: dto\.email,\s*name: dto\.name[^}]*phone: dto\.phone/,
  );
});

it('/privacy tells a person without an account how to reach us', () => {
  expect(lines('privacy', 'Your rights and choices').join(' ')).toMatch(
    /from the address on your account\. No account\? If a coach invited you, you left details on a coach’s web page, or you started a purchase on the web, email us from that address\. We may ask you to confirm your identity/,
  );
});

type Row = Record<string, unknown>;

/** A visitor presses Pay on the web and leaves; 13 months later the nightly job runs. Stripe is a stand-in. */
async function unfinishedPurchase(plan: Row): Promise<{ ours: Row; atStripe: Row[] }> {
  const rows: Row[] = [];
  const customers: Row[] = [];
  const save = async ({ data }: { data: Row }) => Object.assign(rows[0], data);
  const pack = {
    id: 'pack',
    coach_id: 'coach',
    name: 'Made up package',
    amount_cents: 9900,
    currency: 'usd',
    interval_count: 1,
    is_active: true,
    archived_at: null,
    published_at: new Date(0),
    share_token: 'made-up',
    share_link_enabled: true,
    coach: {
      id: 'coach',
      name: 'Made Up Coach',
      connect_account: {
        stripe_account_id: 'made-up-account',
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        disabled_reason: null,
      },
    },
    ...plan,
  };
  const db = {
    coachPackage: { findUnique: async () => pack },
    user: { findUnique: async () => null, findFirst: async () => null },
    emailSendLog: { findMany: async () => [] },
    guestCheckout: {
      findUnique: async () => null,
      findFirst: async () => null,
      findMany: async () => rows,
      create: async ({ data }: { data: Row }) => {
        rows.push({ id: 'checkout', ...data });
        return rows[0];
      },
      update: save,
      updateMany: async (args: { data: Row }) => {
        await save(args);
        return { count: 1 };
      },
    },
  };
  const payment = { id: 'made-up-payment', client_secret: 'made-up' };
  const stripe = {
    isConfigured: () => true,
    createPaymentIntent: async () => payment,
    createCustomer: async ({ name, email }: Row) => {
      customers.push({ name, email });
      return { id: 'made-up-customer' };
    },
    deleteCustomer: async () => customers.pop(),
    createSubscription: async () => ({
      id: 'made-up-subscription',
      status: 'incomplete',
      latest_invoice: { payment_intent: payment },
    }),
  };
  const price = async () => 'made-up-price';
  const app = await Test.createTestingModule({
    providers: [
      GuestCheckoutService,
      GuestCheckoutPiiScrubService,
      { provide: PrismaService, useValue: db },
      { provide: StripeConnectApiService, useValue: stripe },
      { provide: SupabaseService, useValue: {} },
      { provide: ConfigService, useValue: { get: () => undefined } },
      { provide: NotificationsService, useValue: {} },
      {
        provide: CheckoutService,
        useValue: { ensurePriceForPackage: price, ensureRecurringPriceForPackage: price },
      },
      { provide: FeePolicyService, useValue: {} },
    ],
  }).compile();
  await app.get(GuestCheckoutService).createIntent('made-up', {
    guest_name: 'Made Up Visitor',
    guest_phone: '+14155550100',
    guest_email: 'visitor@example.com',
    idempotency_key: '550e8400-e29b-41d4-a716-446655440000',
  });
  await app.get(GuestCheckoutPiiScrubService).scrubBatch('salt');
  return { ours: rows[0], atStripe: customers };
}

describe('what we keep of a web purchase', () => {
  // The day the nightly job also deletes the Stripe customer, the page's sentence gets shorter.
  it.each([
    ['a package paid once: we make no customer at Stripe', { billing_type: 'one_time' }, []],
    [
      'a monthly package: the name and email we gave Stripe stay there',
      { billing_type: 'recurring', interval: 'month' },
      [{ name: 'Made Up Visitor', email: 'visitor@example.com' }],
    ],
  ])('not finished, after 13 months: our own row is cleared; %s', async (_name, plan, left) => {
    const { ours, atStripe } = await unfinishedPurchase(plan);
    expect(ours).toMatchObject({
      guest_email: expect.stringMatching(/^sha256:/),
      guest_name: 'REDACTED',
      guest_phone: null,
    });
    expect(atStripe).toEqual(left);
  });

  it('every press of Pay sends the name, phone and email to Stripe with the card', () => {
    expect(read('src/storefront/pay-page.html.ts')).toContain(
      'payment_method_data:{billing_details:{name:name,phone:phone,email:email}}',
    );
  });

  it('/privacy says so, says how to have it deleted, and names this person under "No account?"', () => {
    expect(lines('privacy', 'How long we keep it').join(' ')).toContain(
      'If you pressed Pay, Stripe keeps its own copy, which you can ask us to delete.',
    );
    expect(lines('privacy', 'Your rights and choices').join(' ')).toContain(
      'or you started a purchase on the web, email us from that address.',
    );
  });

  it('/privacy: the phone number is optional, except when you buy on the web', async () => {
    expect(lines('privacy', 'What we collect')[1]).toContain(
      ', phone number (optional, except when you buy on the web), account role',
    );
    const refused = await validate(plainToInstance(GuestCheckoutDto, { guest_name: 'Made Up' }));
    expect(refused.map((e) => e.property)).toContain('guest_phone');
  });

  it('/privacy: up to 13 months when it is not finished, and the nightly job removes it by then', async () => {
    expect(lines('privacy', 'How long we keep it')).toContain(
      'Details from a web purchase you did not finish — up to 13 months in our records. If you pressed Pay, Stripe keeps its own copy, which you can ask us to delete.',
    );
    // 13 times 30 days, the shorter side of 13 months.
    const checkout = read('src/storefront/guest-checkout.service.ts');
    expect(checkout).toContain('const PII_RETENTION_MS = 13 * 30 * 24 * 60 * 60 * 1000;');
    expect(checkout).toContain('data_retention_at: new Date(Date.now() + PII_RETENTION_MS)');
    expect(read('src/storefront/guest-checkout-pii-scrub.service.ts')).toContain(
      "@Cron('17 3 * * *'",
    );
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const db = {
      guestCheckout: {
        findMany: async () => [{ id: 'g1', guest_email: 'made-up@example.com' }],
        updateMany,
      },
      emailSendLog: { findMany: async () => [] },
    };
    const job: GuestCheckoutPiiScrubService = Reflect.construct(GuestCheckoutPiiScrubService, [db]);
    await job.scrubBatch('salt');
    expect(updateMany.mock.calls[0][0].data).toEqual({
      guest_email: expect.stringMatching(/^sha256:/),
      guest_name: 'REDACTED',
      guest_phone: null,
      scrubbed_at: expect.any(Date),
    });
  });
});

describe.each(SHARED)('%s: community content in three parts', (page, heading) => {
  const at = (start: string) => {
    const list = lines(page, heading);
    const found = list.filter((l) => l.startsWith(start));
    expect(found).toHaveLength(1);
    return { text: found[0], index: list.indexOf(found[0]) };
  };

  it('who sees it: the coach who runs a space hears its voice notes, with no report needed', () => {
    const { text } = at('Members of the community spaces');
    expect(text).toContain(
      'Messages sent directly to your coach are not group messages. Members of a space, and the coach who runs it, can also hear the voice notes you leave there. A direct message can be read by you and the person you send it to. In a public space, anyone with its link',
    );
    expect(text).not.toMatch(/You can delete|reports/);
  });

  it('what you can delete, what a block hides, and what we keep', () => {
    expect(at('You can delete your own').text).toBe(
      'You can delete your own posts, group messages, photos, voice notes and shared wins, and you can block another member, so that you no longer see each other’s posts, comments, messages or voice notes. When you delete a post, a group message or a photo, everyone in the app stops seeing it, and we keep its words (for a photo, the caption) until you ask us to delete them or your account is deleted. The pictures, voice recordings and shared wins you delete are erased. A message you delete in a coaching chat is removed for both of you, with its photos, and a copy of its words can stay in our records until you ask us to delete it or your account is deleted.',
    );
  });

  it('what a report does, in a public space too', () => {
    expect(at('If someone reports').text).toBe(
      'If someone reports a message or a voice note, your coach and the TGP team can read or hear it. In a public space, so can the coach and team who run it.',
    );
  });

  it('the three stand one after the other', () => {
    const first = at('Members of the community spaces').index;
    expect(at('You can delete your own').index).toBe(first + 1);
    expect(at('If someone reports').index).toBe(first + 2);
  });
});

describe('7: what the server does when an author deletes', () => {
  const HIDE = { deleted_at: expect.any(Date), visibility: 'hidden' };

  it('a post and a group message are hidden and keep their words', async () => {
    const post = jest.fn().mockResolvedValue({});
    const message = jest.fn().mockResolvedValue({});
    const db = { communityPost: { update: post }, communityMessage: { update: message } };
    const posts: CommunityPostsRepository = Reflect.construct(CommunityPostsRepository, [db]);
    const messages: CommunityMessagesRepository = Reflect.construct(CommunityMessagesRepository, [
      db,
    ]);
    await posts.softDelete('p1');
    await messages.softDelete({ id: 'm1', created_at: new Date(0) });
    expect(post.mock.calls[0][0].data).toEqual(HIDE);
    // CHAT-PIN-BE: a coach's title goes at once; the words stay, as on a post.
    expect(message.mock.calls[0][0].data).toEqual({ ...HIDE, title: null });
  });

  it('a message in the coaching chat loses its words at once, and the delete leaves the brief and the drafts as they are', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const copies = jest.fn();
    const copy = { update: copies, updateMany: copies, deleteMany: copies, findMany: copies };
    const row = { id: 'm1', sender_id: 'client', body: 'my words', voice_url: null };
    const db = {
      coachMessage: {
        findFirst: async () => ({ ...row, deleted_at: null, created_at: new Date() }),
        updateMany,
      },
      coachMessageCard: { deleteMany: async () => ({ count: 0 }) },
      coachBrief: copy,
      aiActionDraft: copy,
      aIDraft: copy,
      $transaction: async (run: (tx: unknown) => Promise<number>) => run(db),
    };
    const messaging = {
      hiddenIdsFor: async () => new Set<string>(),
      serializeMessage: (m: unknown) => m,
      notifyThreadUpdated: () => undefined,
    };
    const actions: MessageActionsService = Reflect.construct(MessageActionsService, [
      db,
      messaging,
      { write: async () => undefined },
    ]);
    await actions.delete(
      {
        coachId: 'coach',
        clientId: 'client',
        actorId: 'client',
        actorSide: 'client',
        otherPartyId: 'coach',
      },
      'm1',
    );
    expect(updateMany.mock.calls[0][0].data.body).toBeNull();
    // The day this clears them too, the sentence on both pages gets shorter.
    expect(copies).not.toHaveBeenCalled();
  });

  it('a copy can stay: the daily brief keeps the start of an unread message, a sent draft keeps its text', async () => {
    const [item] = buildActionItems({
      unreadThreads: [{ client_id: 'c', client_name: 'Made Up', message_preview: 'my words' }],
      flaggedWeightLogs: [],
      missingCheckinClients: [],
    });
    expect(item.detail).toBe('my words');

    const payload = { clientId: '550e8400-e29b-41d4-a716-446655440000', body: 'my words' };
    const draft = { id: 'd1', tenant_coach_id: 'coach', payload };
    const saved: Row = { ...draft };
    const save = async ({ data }: { data: Row }) => {
      Object.assign(saved, data);
      return { count: 1 };
    };
    const sender: CoachMessageMaterializer = Reflect.construct(CoachMessageMaterializer, [
      { aiActionDraft: { updateMany: save, update: save } },
      { sendAsCoach: async () => ({ id: 'm1' }) },
    ]);
    await Reflect.apply(sender.materialize, sender, [draft]);
    expect(saved).toMatchObject({ materialised_ref: 'm1', payload });
  });

  it('the account deletion takes those words', () => {
    for (const [model, field] of [
      ['CommunityPost', 'author_id'],
      ['CommunityMessage', 'sender_id'],
    ]) {
      const rule = ERASURE_MANIFEST.find((r) => r.model === model && r.field === field);
      expect(rule?.action).toMatchObject({ op: 'update', data: { body: null } });
    }
    // The copies of a message deleted in a coaching chat: the coach's drafts and briefs, and
    // the briefs of any coach that name the client.
    for (const [model, field] of [
      ['AiActionDraft', 'tenant_coach_id'],
      ['AiActionDraft', 'subject_user_id'],
      ['AIDraft', 'coachId'],
      ['AIDraft', 'clientId'],
      ['CoachBrief', 'coach_id'],
    ])
      expect(
        ERASURE_MANIFEST.find((r) => r.model === model && r.field === field)?.action,
      ).toMatchObject({ op: 'delete' });
    expect(read('src/account-deletion/account-deletion.manifest.ts')).toMatch(
      /UPDATE "CoachBrief"\s+SET "narrative" = NULL, "brief_context" = NULL, "action_items" = NULL/,
    );
  });

  it('/privacy "How long we keep it" does not say that a deleted post is gone', () => {
    expect(lines('privacy', 'How long we keep it')[0]).toBe(
      'Account, consultation, coaching, health and community data — while your account is open, until you delete it or ask us to delete it. “Who can see your data” says what we keep of a post, message or photo you delete.',
    );
  });

  it('the vendor and backup record says the same', () => {
    expect(read('docs/privacy/vendor-deletion-and-backups.md')).toMatch(
      /^5\. A post, group message or photo its author deletes: .*words stay until the person asks us to delete them or the account is deleted.*files .*erased.*a message deleted in a coaching chat is removed for both people at once, with its photos, and a copy of its words can stay until the person asks us to delete it or the account is deleted: .*`CoachBrief`.*`AiActionDraft`.*`AIDraft`/m,
    );
  });
});

it('the privacy record names every place that holds the details of a person without an account', () => {
  const doc = read('docs/privacy/vendor-deletion-and-backups.md');
  const start = doc.indexOf('### 8.1 ');
  expect(start).toBeGreaterThan(0);
  const list = doc.slice(start, doc.indexOf('\n## ', start));
  expect([...list.matchAll(/^\| `(\w+)`/gm)].map((m) => m[1])).toEqual([
    'InviteCode',
    'SubCoachInvite',
    'TeamAuditEvent',
    'EmailSendLog',
    'CoachLandingLead',
    'GuestCheckout',
    'DiagnosticSubmission',
  ]);
  const schema = read('prisma/schema.prisma');
  for (const [, model, fields] of list.matchAll(/^\| `(\w+)` \(([^)]*)\)/gm)) {
    const body = schema.slice(schema.indexOf(`\nmodel ${model} {`)).split('\n}')[0];
    for (const [, field] of fields.matchAll(/`(\w+)`/g))
      expect(body).toMatch(new RegExp(`^  ${field} `, 'm'));
  }
});

it('the privacy record says what Stripe keeps of a web purchase that was not finished, and where its ids stand', () => {
  const doc = read('docs/privacy/vendor-deletion-and-backups.md');
  expect(doc).toMatch(
    /^At Stripe, two copies .*the customer .*the name, phone and email .*each time Pay is pressed.*`stripe_customer_id`.*`stripe_payment_intent_id`.*§4/m,
  );
});

describe('the health page', () => {
  it('counts what a person shows in a photo', () => {
    expect(lines('consumer-health', 'What counts as consumer health data')[0]).toContain(
      'anything about your health that you choose to write, say or show in a message, post, photo, voice note or Roman conversation.',
    );
    expect(
      lines('consumer-health', 'Categories we collect and why').filter((l) =>
        /^Health information in your words/.test(l),
      ),
    ).toEqual([
      'Health information in your words — anything health-related you write to your coach, in a community space or to Roman, put in a direct message or voice note, or show in a photo you post in Community. Used to deliver the conversation you started.',
    ]);
  });

  it('says the coach sees meal photos', () => {
    const [line] = lines('consumer-health', 'Categories we share').filter((l) =>
      /^Your coach, and any coach/.test(l),
    );
    expect(line).toContain('targets and plan, logs, meal photos, check-ins, connected health data');
  });
});

it('8: the vendor record says the support chat is off', () => {
  const doc = read('docs/privacy/vendor-deletion-and-backups.md');
  const env = JSON.parse(read('.github/fly-env-desired-state.json'));
  expect(env.flags.CRISP_ENABLED).toBe('false');
  expect(doc).toMatch(/^\| Crisp \(in-app support chat, off\)\s*\| Nothing today: /m);
  expect(doc).toMatch(/^\| Crisp live in production build\?\s*\| No: /m);
  expect(doc).not.toContain('(PostHog, Crisp)');
});

it('the Terms page names all three Open Food Facts licences, each with its link', () => {
  expect(lines('terms', 'Food data')[0]).toContain(
    'The data is made available under the Open Database License (ODbL), its individual contents under the Database Contents License (DbCL), and the photos under a Creative Commons Attribution-ShareAlike licence (CC BY-SA).',
  );
  expect(renderTrustPage('terms')).toContain(
    '<a href="https://opendatacommons.org/licenses/dbcl/1.0/">Database Contents License (DbCL) 1.0</a>',
  );
});

it('/privacy names Google where a person confirms a deletion', () => {
  expect(lines('privacy', 'Deleting your account').join(' ')).toContain(
    'You confirm with your password, Sign in with Apple or Google, and deletion is scheduled',
  );
});

describe('the contact page', () => {
  const html = renderHelpPage('contact');

  it('has no table for programmers', () => {
    expect(html).not.toMatch(/<table|table\.intake|Intake schema|account_email|ts_iso/);
  });

  it('keeps what a person needs to write to us', () => {
    for (const words of [
      'What to include',
      'Account email.',
      'What you were trying to do.',
      'What actually happened.',
      'When it happened.',
      'Screenshots',
      'What not to send',
      'Response expectations',
      'There is no phone line.',
    ])
      expect(html).toContain(words);
  });
});

it('no privacy page grew by more than a third (words at 7479f597: 4219 and 2484)', () => {
  const words = (page: TrustPage) =>
    renderTrustPage(page)
      .replace(/^[\s\S]*<body>/, '')
      .replace(/<[^>]*>/g, ' ')
      .trim()
      .split(/\s+/).length;
  expect(words('privacy')).toBeLessThan((4219 * 4) / 3);
  expect(words('consumer-health')).toBeLessThan((2484 * 4) / 3);
});
