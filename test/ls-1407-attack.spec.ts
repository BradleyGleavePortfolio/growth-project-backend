// LS lens, round 1: every shape of the sender setting through every real sender.
import { ConfigService } from '@nestjs/config';
import { EMAIL_SENDER_NAME, parseEmailSender, resolveEmailSender } from '../src/email/email-sender';
import { EmailService } from '../src/email/email.service';
import { EmailTemplateKey } from '../src/email/email.types';
import { DigestService } from '../src/notifications/digest.service';
import type { NotificationsService } from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import { sendGuestEmail } from './support/guest-email-harness';
import { stub } from './utils/trial-fakes';

type Settings = Record<string, string>;
const base: Settings = {
  EMAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 'k',
  SENDGRID_API_KEY: 'k',
  POSTMARK_SERVER_TOKEN: 'k',
};
const withFrom = (from: string | undefined, more: Settings = {}): Settings => ({
  ...base,
  ...more,
  ...(from === undefined ? {} : { EMAIL_FROM_ADDRESS: from }),
});

async function posted(send: () => Promise<unknown>) {
  const bodies: Record<string, unknown>[] = [];
  const spy = jest.spyOn(global, 'fetch').mockImplementation(async (_to, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response('{"id":"mail-1"}', { status: 200 });
  });
  let error: string | null = null;
  await send()
    .catch((e: Error) => {
      error = `${e.name}: ${e.message}`;
    })
    .finally(() => spy.mockRestore());
  return { bodies, error: error as string | null };
}

const digest = (settings: Settings) =>
  posted(() =>
    new DigestService(
      stub<PrismaService>({}),
      stub<NotificationsService>({}),
      new ConfigService(settings),
    )['_send']('u', 'jane@example.com', 'S', 'digest-client', {}),
  );
const template = (settings: Settings) =>
  posted(async () =>
    new EmailService(
      stub<PrismaService>({ emailSendLog: { create: async () => ({ id: '1' }), update() {} } }),
      new ConfigService(settings),
    ).send({
      to: 'jane@example.com',
      template: EmailTemplateKey.PAYMENT_FAILED,
      idempotencyKey: 'one',
      data: {},
    }),
  );

const savedEnv = { ...process.env };
beforeAll(() => {
  process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
});
afterAll(() => {
  process.env = savedEnv;
});

describe('a setting with one address', () => {
  it.each<[string, string]>([
    ['Team@Mail.Example.COM', 'Team@Mail.Example.COM'],
    ['"The Growth Project" <team@example.com>', 'team@example.com'],
    ["'Growth Project' <team@example.com>", 'team@example.com'],
    ['"say \\"hi\\"" <team@example.com>', 'team@example.com'],
    ['<team@example.com>', 'team@example.com'],
    ['The Growth Project<team@example.com>', 'team@example.com'],
    ['The Growth Project   <  team@example.com  >', 'team@example.com'],
    ['  \t team@example.com \r\n', 'team@example.com'],
    ['Caf\u00e9 \u2014 Growth <team+inbox@mail.example.com>', 'team+inbox@mail.example.com'],
    ['Name; Other: x <team_1.a@ex-ample.co.uk>', 'team_1.a@ex-ample.co.uk'],
    ["o'neil@example.com", "o'neil@example.com"],
    ['TGP Fitness <team@example.com>', 'team@example.com'],
    ['team@other.example <team@example.com>', 'team@example.com'],
  ])('%j sends from TGP Fitness at %s', async (setting, address) => {
    const line = `TGP Fitness <${address}>`;
    expect(parseEmailSender(setting)?.address).toBe(address);
    expect((await template(withFrom(setting))).bodies).toMatchObject([{ from: line }]);
    expect((await digest(withFrom(setting))).bodies).toMatchObject([{ from: line }]);
    const sendgrid = await digest(withFrom(setting, { EMAIL_TRANSPORT: 'sendgrid' }));
    expect(sendgrid.bodies.map((b) => b.from)).toEqual([
      { email: address, name: EMAIL_SENDER_NAME },
    ]);
    const postmark = await digest(withFrom(setting, { EMAIL_TRANSPORT: 'postmark' }));
    expect(postmark.bodies.map((b) => b.From)).toEqual([line]);
    const guest = await sendGuestEmail('guest-trial-refused', withFrom(setting));
    expect(guest.mail).toMatchObject({ from: line });
    // What we hand over reads back as the same address: nothing was glued on.
    expect(parseEmailSender(line)).toMatchObject({ address });
  });
});

describe('a wrong setting', () => {
  it.each<[string | undefined]>([
    [undefined],
    [''],
    ['   '],
    ['"Project, The Growth" <team@example.com>'],
    ['The Growth\nProject <team@example.com>'],
    ['X\r\nBcc: spy@example.com <team@example.com>'],
    ['a@example.com, b@example.com'],
    ['a@example.com; b@example.com'],
    ['a@example.com b@example.com'],
    ['A <a@example.com> B <b@example.com>'],
    ['A <a@example.com'],
    ['A a@example.com>'],
    ['A <<a@example.com>>'],
    ['TGP Fitness <>'],
    ['TGP Fitness'],
    ['team@example'],
    ['team@@example.com'],
    ['team@example.com.'],
    ['team@-'],
  ])('%j is refused by every live sender and names the setting', async (setting) => {
    for (const EMAIL_TRANSPORT of ['resend', 'sendgrid', 'postmark']) {
      const { bodies, error } = await digest(withFrom(setting, { EMAIL_TRANSPORT }));
      expect(bodies).toEqual([]);
      expect(error).toMatch(/EmailSenderConfigError: EMAIL_FROM_ADDRESS is not (set|a valid)/);
    }
    const { bodies, error } = await template(withFrom(setting));
    expect(bodies).toEqual([]);
    expect(error).toMatch(/requires EMAIL_FROM_ADDRESS to be set to one sender address/);
    // The harness of the guest mail puts a good address in when none is given.
    if (setting !== undefined)
      await expect(sendGuestEmail('guest-trial-refused', withFrom(setting))).rejects.toThrow(
        /got 0$/,
      );
    // Development sends nothing and keeps working.
    const log = await digest(withFrom(setting, { EMAIL_TRANSPORT: 'log' }));
    expect(log).toEqual({ bodies: [], error: null });
    expect(resolveEmailSender(new ConfigService(withFrom(setting)), 'log')).toBe(
      'TGP Fitness <noreply@growthprojectapp.com>',
    );
  });
});
