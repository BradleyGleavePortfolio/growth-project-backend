// PRIVACY-COACH-BE (#ALM-E168, #ALM-E174): the privacy pages say what we keep about
// coaches and the people they invite, and what "delete" does to one post, message,
// photo, voice note or win. Words on the text a visitor sees; where the server's code
// makes a sentence true, a case reads that code, so the day it changes the page must too.
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { CommunityMessagesRepository } from '../src/community/messages/community-messages.repository';
import { CommunityPostsRepository } from '../src/community/posts/community-posts.repository';
import { PDF_MIME_TYPES } from '../src/coach-media/coach-media.dto';
import { ERASURE_MANIFEST } from '../src/account-deletion/account-deletion.manifest';
import { renderHelpPage } from '../src/public-pages/help-pages.html';
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';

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

  it('one line names the addresses of invited people, the files and the nightly score', () => {
    expect(coach()).toEqual([
      'If you coach — the email addresses of people you invite, so we can send the invitation and check that the right person uses it; and the videos and PDF files you upload for your clients. We also work out a score each night from how your clients stay, finish and message with you, and from how their own score, described above, changes. The app does not show it; the TGP team can see it, and you can ask us for yours.',
    ]);
  });

  it('"their own score, described above" has its line above', () => {
    const list = lines('privacy', 'What we collect');
    const score = list.findIndex((l) => /a score that helps your coach/.test(l));
    expect(score).toBeGreaterThan(-1);
    expect(
      list.findIndex((l) => /their own score, described above, changes/.test(l)),
    ).toBeGreaterThan(score);
  });

  it('the score still runs nightly on those four things, and the coach library takes PDFs and videos only', () => {
    const service = read('src/coach/coach-effectiveness.service.ts');
    expect(service).toContain('components: [completion, riskDelta, retention, engagement]');
    expect(read('src/coach/coach-effectiveness.scheduler.ts')).toContain(
      "COACH_EFFECTIVENESS_CRON_DEFAULT = '0 5 * * *'",
    );
    expect(PDF_MIME_TYPES).toEqual(['application/pdf']);
  });
});

it('4: /privacy says which purchase events go to the analytics company', () => {
  const [line] = lines('privacy', 'What we collect').filter((l) => /^Device, usage/.test(l));
  expect(line).toContain('PostHog, the analytics provider');
  expect(line).toMatch(
    / The analytics events include when you open or start a checkout and, for coaches, invoice amounts\.$/,
  );
  // The server's half; the phone sends the two checkout events.
  expect(read('src/billing/billing.service.ts')).toMatch(
    /capture\(coachId, Events\.INVOICE_PAID, \{\s*amount_paid_cents:/,
  );
});

it("5: /privacy says where the details left on a coach's web page go", () => {
  expect(lines('privacy', 'Who can see your data')).toContain(
    'Details you leave on a coach’s web page go to that coach, and to a customer tool the coach has connected, such as HubSpot or Mailchimp.',
  );
  for (const tool of ['hubspot', 'mailchimp'])
    expect(existsSync(join(ROOT, `src/landing-pages/crm/${tool}.adapter.ts`))).toBe(true);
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
      'You can delete your own posts, group messages, photos, voice notes and shared wins, and you can block another member, so that you no longer see each other’s posts, comments, messages or voice notes. When you delete a post, a group message or a photo, everyone in the app stops seeing it, and we keep its words (for a photo, the caption) until your account is deleted. The pictures, voice recordings and shared wins you delete are erased.',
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
    expect(message.mock.calls[0][0].data).toEqual(HIDE);
  });

  it('the account deletion takes those words', () => {
    for (const [model, field] of [
      ['CommunityPost', 'author_id'],
      ['CommunityMessage', 'sender_id'],
    ]) {
      const rule = ERASURE_MANIFEST.find((r) => r.model === model && r.field === field);
      expect(rule?.action).toMatchObject({ op: 'update', data: { body: null } });
    }
  });

  it('/privacy "How long we keep it" does not say that a deleted post is gone', () => {
    expect(lines('privacy', 'How long we keep it')[0]).toBe(
      'Account, consultation, coaching, health and community data — while your account is open, until you delete it or ask us to delete it. “Who can see your data” says what we keep of a post, message or photo you delete.',
    );
  });

  it('the vendor and backup record says the same', () => {
    expect(read('docs/privacy/vendor-deletion-and-backups.md')).toMatch(
      /^5\. A post, group message or photo its author deletes: .*words stay until the account is deleted.*files .*erased/m,
    );
  });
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
