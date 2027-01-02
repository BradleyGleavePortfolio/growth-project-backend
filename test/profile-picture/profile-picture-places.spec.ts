/**
 * PROFILE-PICTURE-BE: every place that shows a person's picture asks the one rule (ProfilePictureService.linksFor; the
 * rule itself: test/rls/profile-picture-rls.spec.ts), and the community places alone ask for the community's choice.
 */
import 'reflect-metadata';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ProfilePictureController } from '../../src/profile-picture/profile-picture.controller';
import { PeoplePicturesQueryDto } from '../../src/profile-picture/profile-picture.dto';
import { ProfilePictureModule } from '../../src/profile-picture/profile-picture.module';
import { ProfilePictureService } from '../../src/profile-picture/profile-picture.service';
import { renderTrustPage } from '../../src/public-pages/trust-pages.html';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

const root = join(__dirname, '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const sources = execFileSync('git', ['ls-files', 'src'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f.endsWith('.ts') && !/\.spec\.ts$|__tests__/.test(f));

/** file -> true: a community place, where the person's choice counts. */
const PLACES: Record<string, boolean> = {
  'src/checkout/plan-renewal/churned-clients.service.ts': false,
  'src/coach/consultation/coach-consultation.service.ts': false,
  'src/coachless/coach-code-lookup.service.ts': false,
  'src/community/activity/community-activity.service.ts': true,
  'src/community/challenges/community-challenges.service.ts': true,
  'src/community/cohorts/community-cohort-members.service.ts': true,
  'src/community/community.service.ts': true,
  'src/community/messages/community-messages.service.ts': true,
  'src/community/public-spaces/community-public-preview.service.ts': false,
  'src/packages/packages.controller.ts': false,
  'src/profile-picture/profile-picture.controller.ts': false,
  'src/scheduling/scheduling-access.service.ts': false,
  'src/storefront/storefront.service.ts': false,
  'src/v1/v1-coach.service.ts': false,
};

describe('PROFILE-PICTURE-BE: the places', () => {
  it('nothing reads the old avatar_url or the key but the service, the scrub and the export', () => {
    const reads = sources.filter((f) =>
      /avatar_url: true|profile\??\.avatar_url|picture_key/.test(read(f)),
    );
    expect(reads.sort()).toEqual([
      'src/prisma.service.ts',
      'src/profile-picture/profile-export.ts',
      'src/profile-picture/profile-picture.service.ts',
      'src/users/gdpr-scrub.service.ts',
    ]);
  });

  it('these places ask the rule, and only the community places ask for the choice', () => {
    const asked = Object.fromEntries(
      sources.flatMap((f) => {
        const calls = read(f).match(/linksFor\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g) ?? [];
        const use = calls.filter((c) => !c.startsWith('linksFor(\n    viewerId'));
        return use.length ? [[f, use.every((c) => /true,?\s*\)$/.test(c))]] : [];
      }),
    );
    expect(asked).toEqual(PLACES);
  });

  it('the service is there for all of them: one global module, in the app', () => {
    expect(Reflect.getMetadata('__module:global__', ProfilePictureModule)).toBe(true);
    expect(Reflect.getMetadata('exports', ProfilePictureModule)).toContain(ProfilePictureService);
    expect(read('src/app.module.ts')).toContain('    ProfilePictureModule,\n');
  });
});

describe('GET /me/people-pictures', () => {
  const query = (ids: unknown) => plainToInstance(PeoplePicturesQueryDto, { ids });

  it('asks the rule once for the whole list, as the person who is signed in', async () => {
    const linksFor = jest.fn(async () => new Map([['a', 'https://s.test/a']]));
    const controller = new ProfilePictureController(
      Object.assign(Object.create(ProfilePictureService.prototype), { linksFor }),
    );
    const req = { user: { id: 'me' } } as Parameters<ProfilePictureController['people']>[0];
    const answer = await controller.people(req, query('a, b'));
    expect(linksFor.mock.calls).toEqual([['me', ['a', 'b']]]);
    expect(answer).toEqual({
      pictures: { a: 'https://s.test/a' },
      expires_at: expect.stringMatching(/Z$/),
    });
  });

  it('takes 1 to 100 ids', () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`).join(',');
    const faults = ['', undefined, list(101), 'x'.repeat(65), list(1), list(100)].map(
      (ids) => validateSync(query(ids)).length,
    );
    expect(faults).toEqual([1, 1, 1, 1, 0, 0]);
  });
});

describe('the privacy page', () => {
  it('says who sees the picture and who checks it', () => {
    const page = renderTrustPage('privacy');
    expect(page).toContain(
      'Your profile picture, if you add one. Your coach and any coach on their team who is assigned to you can see it. Other members of your community see it only if you turn that on. If you coach, anyone can see it. An automatic safety check by OpenAI looks at it before it is saved; it gets the picture with no name or account details.',
    );
  });
});
