// NUDGE-LINKS-BE - every link in a reminder email opens a page that exists,
// and the last line of the email turns off exactly that email.
//
// Fails on main: the button and the "turn them off" link of all four
// reminders are built from APP_URL and end on pages the server does not have,
// no List-Unsubscribe header goes out, and no unsubscribe kind exists for them.
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as path from 'path';
import {
  UNSUBSCRIBE_KINDS,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type UnsubscribeKind,
} from '../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../src/notifications/notifications.service';
import { NudgeStatus } from '../src/notifications/nudges/nudge.types';
import { NUDGE_USER, REMINDERS, hrefs, nudgeEmailHarness } from './support/nudge-email-harness';

const SECRET = 'r'.repeat(48);
const ORIGINAL_SECRET = process.env.RECENT_AUTH_SECRET;
const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_URL = 'https://app.trygrowthproject.com/open';
const UNSUBSCRIBE_START = 'https://app.trygrowthproject.com/email/unsubscribe?t=';
const EMAIL_COLUMNS = REMINDERS.map((r) => r.column);

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const tokenOf = (url: string) => new URL(url).searchParams.get('t') ?? '';

let h: Awaited<ReturnType<typeof nudgeEmailHarness>>;
let app: INestApplication | null = null;

/** Every reminder email on, plus the switches a link must never change. */
const allOn = () => ({
  ...Object.fromEntries(EMAIL_COLUMNS.map((c) => [c, true])),
  digest_email: true,
  nudge_inactive_push: true,
  nudge_inactive_inapp: true,
});

async function serve(): Promise<string> {
  const mod = await Test.createTestingModule({
    controllers: [DigestUnsubscribeController],
    providers: [{ provide: NotificationsService, useValue: h.notifications }],
  }).compile();
  app = mod.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  return (await app.getUrl()).replace('[::1]', '127.0.0.1');
}

beforeEach(() => {
  process.env.RECENT_AUTH_SECRET = SECRET;
});
afterEach(async () => {
  if (app) await app.close();
  app = null;
  h?.restore();
});
afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.RECENT_AUTH_SECRET;
  else process.env.RECENT_AUTH_SECRET = ORIGINAL_SECRET;
});

describe.each(REMINDERS)('$template', ({ trigger, column, name }) => {
  it('the button opens /open, the last line is its own unsubscribe link, and the one-click headers go with it', async () => {
    h = await nudgeEmailHarness(allOn());
    const out = await h.send(trigger);

    expect(out.status).toBe(NudgeStatus.SENT);
    expect(out.channels).toContain('email');
    expect(h.mails).toHaveLength(1);
    const links = hrefs(h.mails[0].html);
    expect(links).toHaveLength(2);
    expect(links[0]).toBe(OPEN_URL);
    expect(links[1].startsWith(UNSUBSCRIBE_START)).toBe(true);

    const check = verifyUnsubscribeToken(tokenOf(links[1]));
    if (!check.ok) throw new Error('the link in the email carries a token the server refuses');
    expect(check.userId).toBe(NUDGE_USER);
    expect(UNSUBSCRIBE_KINDS[check.kind]).toBe(column);

    expect(h.mails[0].headers).toEqual({
      'List-Unsubscribe': `<${links[1]}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  it('the last line ends "You can turn these emails off." with the last three words as the link', async () => {
    h = await nudgeEmailHarness(allOn());
    await h.send(trigger);
    const html = h.mails[0].html;
    expect(html).toMatch(/You can turn <a href="[^"]+"[^>]*>these emails off<\/a>\.<\/p>/);
    expect(html).not.toContain('turn them off in one tap');
    expect(html).not.toContain('Open The Growth Project');
    // The quiet-week email is the one whose button names the app.
    expect(html.includes('>Open TGP Fitness</a>')).toBe(column === 'nudge_inactive_email');
  });

  it('end to end: GET shows the page, POST turns off that email only, a second POST is calm', async () => {
    h = await nudgeEmailHarness(allOn());
    await h.send(trigger);
    const link = new URL(hrefs(h.mails[0].html)[1]);
    const url = `${await serve()}${link.pathname}${link.search}`;

    const get = await fetch(url);
    const page = await get.text();
    expect(get.status).toBe(200);
    expect(page).toContain(`Turn off ${name}`);
    expect(page).toContain(
      `${capital(name)} stop for this account. In-app notifications, receipts and account emails are not affected.`,
    );
    expect(page).not.toMatch(/summary emails/i);
    expect(h.preferences()[0]).toMatchObject(allOn());

    for (const _try of ['first', 'second']) {
      const post = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      });
      const done = await post.text();
      expect(post.status).toBe(200);
      expect(done).toContain(`${capital(name)} are off`);
      expect(done).toContain(
        `${capital(name)} are now off for this account. Receipts and account emails still arrive as usual.`,
      );
      expect(done).not.toMatch(/summary emails/i);
      expect(h.preferences()).toHaveLength(1);
      expect(h.preferences()[0]).toMatchObject({ ...allOn(), [column]: false });
    }

    // The next reminder of this kind sends no email; the push still goes.
    h.db.nudgeLog.rows.length = 0;
    const next = await h.send(trigger, `${trigger}:later`);
    expect(next.channels).toEqual(['push']);
    expect(h.mails).toHaveLength(1);
  });

  it('an expired link and a changed link change nothing, and the page names this email', async () => {
    h = await nudgeEmailHarness(allOn());
    await h.send(trigger);
    const good = tokenOf(hrefs(h.mails[0].html)[1]);
    const parts = good.split('.');
    const kind = parts[2] as UnsubscribeKind;
    const expired = signUnsubscribeToken(NUDGE_USER, kind, new Date(Date.now() - 61 * DAY_MS));
    const otherUser = [
      parts[0],
      Buffer.from('user-2').toString('base64url'),
      ...parts.slice(2),
    ].join('.');
    const base = await serve();

    for (const [token, headline] of [
      [expired, 'This link has expired'],
      [otherUser, 'This link does not work'],
    ]) {
      for (const method of ['GET', 'POST']) {
        const res = await fetch(`${base}/email/unsubscribe?t=${encodeURIComponent(token)}`, {
          method,
        });
        const page = await res.text();
        expect(res.status).toBe(400);
        expect(page).toContain(headline);
        expect(page).toContain(`contact support to turn ${name} off.`);
        expect(page).not.toMatch(/signature|token|invalid/i);
      }
    }
    expect(h.preferences()).toHaveLength(1);
    expect(h.preferences()[0]).toMatchObject(allOn());
  });

  it('without the key no email goes out and the push still does', async () => {
    h = await nudgeEmailHarness(allOn());
    process.env.RECENT_AUTH_SECRET = '';
    const out = await h.send(trigger);
    expect(h.mails).toHaveLength(0);
    expect(h.db.emailSendLog.rows).toHaveLength(0);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ status: NudgeStatus.SENT, channels: ['push'] });
  });
});

describe('unsubscribe kinds', () => {
  it('one kind for the digest and one for each reminder, each on its own switch', () => {
    expect(Object.values(UNSUBSCRIBE_KINDS).sort()).toEqual(
      ['digest_email', ...EMAIL_COLUMNS].sort(),
    );
  });

  it('a link for one email cannot switch off another', async () => {
    h = await nudgeEmailHarness(allOn());
    const base = await serve();
    const kinds = Object.keys(UNSUBSCRIBE_KINDS) as UnsubscribeKind[];
    let swaps = 0;
    for (const from of kinds) {
      for (const to of kinds.filter((k) => k !== from)) {
        const parts = signUnsubscribeToken(NUDGE_USER, from).split('.');
        const swapped = [...parts.slice(0, 2), to, ...parts.slice(3)].join('.');
        const res = await fetch(`${base}/email/unsubscribe?t=${swapped}`, { method: 'POST' });
        expect(res.status).toBe(400);
        swaps += 1;
      }
    }
    expect(swaps).toBe(20);
    expect(h.preferences()[0]).toMatchObject(allOn());
  });

  it('a digest link sent before this change still works', () => {
    // Minted by the code on main before the reminder kinds existed.
    const old = 'v1.dXNlci0x.digest.1796572800.4VrE8R6j5XrKYWdU8lpupahIpMBTOC9bQpncJ0cSwi4';
    expect(
      verifyUnsubscribeToken(old, new Date('2026-10-08T00:00:00Z'), { RECENT_AUTH_SECRET: SECRET }),
    ).toEqual({ ok: true, userId: 'user-1', kind: 'digest' });
  });

  it('a member with no preferences row gets the email, and the link saves only that one switch', async () => {
    h = await nudgeEmailHarness(null);
    await h.send('inactive');
    expect(h.mails).toHaveLength(1);
    const link = new URL(hrefs(h.mails[0].html)[1]);
    const res = await fetch(`${await serve()}${link.pathname}${link.search}`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(h.preferences()).toHaveLength(1);
    const saved = Object.entries(h.preferences()[0]).filter(([k]) => !/^id$|_at$/.test(k));
    expect(Object.fromEntries(saved)).toEqual({ user_id: NUDGE_USER, nudge_inactive_email: false });
  });
});

describe('APP_URL is described as what it still does: the Google return address', () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

  it('env-validation, .env.example and the notifications README no longer give it the reminder links', () => {
    const rule =
      /name: 'APP_URL',[\s\S]*?\n {2}\},/.exec(read('src/common/env-validation.ts'))?.[0] ?? '';
    expect(rule).toMatch(/Google/);
    expect(rule).not.toMatch(/links in nudges/);
    const example = /((?:#.*\n)+)APP_URL=/.exec(read('.env.example'))?.[1] ?? '';
    expect(example).toMatch(/APP_URL: .*Google/);
    expect(example).not.toMatch(/unsubscribe links/);
    const row =
      read('src/notifications/README.md')
        .split('\n')
        .find((l) => l.startsWith('| `APP_URL`')) ?? '';
    expect(row).toMatch(/Google/);
    expect(row).not.toMatch(/Base of the nudge email links/);
    expect(read('src/notifications/nudges/nudge-engine.service.ts')).not.toContain('APP_URL');
  });
});
