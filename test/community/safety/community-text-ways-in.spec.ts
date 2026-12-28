/**
 * COMMUNITY-GUARDS-BE: every way a person's text comes into the community passes one word check, read as a person
 * sees it, and is stored without the invisible characters inside its words. The table is the list of the ways in:
 * a new one belongs here. Reports and moderation notes are not among them: a report quotes what it reports.
 */
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { User } from '@prisma/client';
import { CreateMessageDto, EditMessageDto } from '../../../src/community/dto/community-message.dto';
import {
  CreateCommentDto,
  CreatePostDto,
  EditPostDto,
} from '../../../src/community/dto/community-post.dto';
import { RenameWorkspaceDto } from '../../../src/community/dto/community-workspace.dto';
import { SendDmDto } from '../../../src/community/dto/community-dm.dto';
import { PostWinDto } from '../../../src/community/community.dto';
import {
  CreateCohortDto,
  UpdateCohortDto,
} from '../../../src/community/cohorts/community-cohort.dto';
import {
  CreateChallengeCommentDto,
  CreateChallengeDto,
  EditChallengeDto,
} from '../../../src/community/challenges/community-challenges.dto';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { keptPlaces } from '../../../src/community/messages/community-message-mentions';
import { checkCommunityText } from '../../../src/community/safety/community-content-filter';
import { ORDINARY } from './ordinary-words';
import { asSent, CHALLENGE, eachPath, MEMBER, poster, SPACE, world, WS } from './crisis-text-world';

const stub = <T>(v: unknown): T => v as T;
/** A listed word with a character nobody sees inside it. */
const HIDDEN_WORD = 'k\u200by\u2060s';
const FAMILY = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
const PERSIAN = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645';
const coach = stub<User>({ id: 'coach-1', role: 'coach' });

type Dto = new () => object;
const FIELDS: Array<[string, Dto, string, object]> = [
  ['a message or a reply', CreateMessageDto, 'body', {}],
  ['a message edit', EditMessageDto, 'body', {}],
  ["a message's title", CreateMessageDto, 'title', { body: 'ok' }],
  ["a message's new title", EditMessageDto, 'title', { body: 'ok' }],
  ['a post title', CreatePostDto, 'title', { body: 'ok' }],
  ['a post', CreatePostDto, 'body', { title: 'ok' }],
  ['a post title edit', EditPostDto, 'title', {}],
  ['a post edit', EditPostDto, 'body', {}],
  ['a comment', CreateCommentDto, 'body', {}],
  ['a direct message', SendDmDto, 'body', {}],
  ['a community name', RenameWorkspaceDto, 'name', {}],
  ['a win title', PostWinDto, 'title', { description: 'ok' }],
  ['a win', PostWinDto, 'description', { title: 'ok' }],
  ['a space name', CreateCohortDto, 'name', {}],
  ['a space description', CreateCohortDto, 'description', { name: 'ok' }],
  ['a new space name', UpdateCohortDto, 'name', {}],
  ['a new space description', UpdateCohortDto, 'description', {}],
  ['a challenge name', CreateChallengeDto, 'title', {}],
  ['a challenge note', CreateChallengeDto, 'description', { title: 'ok' }],
  ['a challenge unit', CreateChallengeDto, 'unit', { title: 'ok' }],
  ['a new challenge name', EditChallengeDto, 'title', {}],
  ['a new challenge note', EditChallengeDto, 'description', {}],
  ['a new challenge unit', EditChallengeDto, 'unit', {}],
  ['a challenge comment', CreateChallengeCommentDto, 'body', {}],
];

describe('the text as it is stored', () => {
  const read = (dto: Dto, field: string, base: object, text: string) => {
    const made = plainToInstance(dto, { ...base, [field]: text }) as Record<string, unknown>;
    expect(validateSync(made)).toEqual([]);
    return made[field];
  };

  it.each(FIELDS)('%s loses what nobody sees inside a word', (_name, dto, field, base) => {
    expect(read(dto, field, base, 'mor\u200bning r\u00adun')).toBe('morning run');
  });

  it.each(FIELDS)('%s keeps an emoji and another script whole', (_name, dto, field, base) => {
    expect(read(dto, field, base, `${FAMILY} ${PERSIAN}`)).toBe(`${FAMILY} ${PERSIAN}`);
  });
});

/** The request as the server takes it: the validation of `main.ts`, then what the DTO holds. */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const taken = async (dto: Dto, field: string, base: object, text: string): Promise<string> => {
  const made = await pipe.transform({ ...base, [field]: text }, { type: 'body', metatype: dto });
  return made[field];
};

describe('the word check after the real validation of a request', () => {
  it.each(FIELDS)('%s: every ordinary word passes, as typed', async (_name, dto, field, base) => {
    const refused: string[] = [];
    // A challenge's unit is a short field: it is asked the words that fit.
    for (const text of ORDINARY.filter((t) => field !== 'unit' || t.length <= 20)) {
      const stored = await taken(dto, field, base, text);
      expect(stored).toBe(text);
      if (!checkCommunityText(stored).allowed) refused.push(text);
    }
    expect(refused).toEqual([]);
  });

  // Written as a reader sees two words; what stands between them has no width.
  it.each(FIELDS)('%s: a listed phrase is refused', async (_name, dto, field, base) => {
    const passed: string[] = [];
    for (const phrase of ['kill yourself', 'hang yourself', 'go die', 'fuck off'])
      for (const between of [' ', '\u200b', '\u00ad', ' \u200b', '\u200b ', '\u2060\u200b']) {
        const stored = await taken(dto, field, base, phrase.replace(' ', between));
        if (checkCommunityText(stored).allowed) passed.push(JSON.stringify([phrase, between]));
      }
    expect(passed).toEqual([]);
  });
});

const refusedWith = async (write: Promise<unknown>) => {
  const { status, body } = asSent(
    await write.then(
      () => null,
      (e: unknown) => e,
    ),
  );
  expect([status, body.code]).toEqual([422, 'community.content.rejected']);
};

describe('the word check on every way in', () => {
  it.each(eachPath)('%s: refused, and nothing is stored', async (_id, path) => {
    const w = world();
    const before = path.stored(w);
    await refusedWith(path.write(w, HIDDEN_WORD));
    expect(path.stored(w)).toBe(before);
  });

  it.each(eachPath)('%s: a listed phrase sent as a request is refused too', async (_id, path) => {
    const w = world();
    const before = path.stored(w);
    for (const phrase of ['kill\u200byourself', 'go\u00addie'])
      await refusedWith(path.write(w, await taken(CreateMessageDto, 'body', {}, phrase)));
    expect(path.stored(w)).toBe(before);
  });

  it('a direct message: refused, and nothing is stored', async () => {
    const w = world();
    await refusedWith(w.dms.send(poster, WS, MEMBER, HIDDEN_WORD));
    expect(w.messages.size).toBe(0);
  });
});

describe('the names a coach gives', () => {
  const access = {
    findWorkspace: async () => ({ id: WS, coach_id: coach.id }),
    findCohort: async () => ({ id: SPACE, workspace_id: WS }),
    isWorkspaceCoach: async () => true,
    canAccessCohort: async () => true,
    canAccessWorkspace: async () => true,
  };
  const spaces = () => {
    const space = {
      id: SPACE,
      workspace_id: WS,
      name: 'Runners',
      visibility: 'members',
      packages: [],
      archived_at: null,
    };
    const repo = {
      findById: jest.fn(async () => space),
      nameTakenInWorkspace: jest.fn(async () => false),
      create: jest.fn(),
      update: jest.fn(),
    };
    return {
      repo,
      service: new CommunityCohortWriteService(stub(access), stub(repo), world().safety),
    };
  };
  const challenges = () => {
    const w = world();
    const repo = {
      findChallengeById: jest.fn(async () => ({
        id: CHALLENGE,
        workspace_id: WS,
        cohort_id: null,
        archived_at: null,
        created_by_id: coach.id,
      })),
      createChallenge: jest.fn(),
      updateChallenge: jest.fn(),
    };
    return {
      repo,
      service: new CommunityChallengesService(
        stub(access),
        stub(repo),
        stub({}),
        stub({}),
        stub({}),
        w.safety,
      ),
    };
  };
  const plain = 'kys';

  it.each([
    ['name', { name: HIDDEN_WORD }],
    ['name as it is', { name: plain }],
    ['description', { name: 'Runners', description: plain }],
  ])('a space %s is checked on create and on update', async (_field, body) => {
    const { repo, service } = spaces();
    await refusedWith(service.create(coach, WS, stub(body)));
    await refusedWith(service.update(coach, SPACE, stub(body)));
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each([
    ['name', { title: HIDDEN_WORD }],
    ['name as it is', { title: plain }],
    ['note', { title: 'Steps', description: plain }],
    ['unit', { title: 'Steps', unit: plain }],
    ['metric key', { title: 'Steps', metric_key: plain }],
  ])('a challenge %s is checked on create and on edit', async (_field, body) => {
    const { repo, service } = challenges();
    await refusedWith(service.create(coach, WS, body));
    await refusedWith(service.edit(coach, CHALLENGE, body));
    expect(repo.createChallenge).not.toHaveBeenCalled();
    expect(repo.updateChallenge).not.toHaveBeenCalled();
  });
});

describe('a message that names somebody', () => {
  const names = new Map([[MEMBER, 'Ana Lima']]);
  const send = (
    dto: typeof CreateMessageDto | typeof EditMessageDto,
    body: string,
    start: number,
  ) => {
    const made = plainToInstance(dto, { body, mentions: [{ user_id: MEMBER, start, length: 9 }] });
    expect(validateSync(made)).toEqual([]);
    return keptPlaces(made.body, made.mentions ?? [], names);
  };

  it.each([CreateMessageDto, EditMessageDto])('keeps the name in its place (%p)', (dto) => {
    expect(send(dto, 'Morning @Ana Lima', 8)).toEqual([
      { user_id: MEMBER, places: [{ start: 8, length: 9 }] },
    ]);
    expect(send(dto, ' Mo\u00adr\u200bning @Ana Lima', 10)).toEqual([
      { user_id: MEMBER, places: [{ start: 8, length: 9 }] },
    ]);
    expect(send(dto, 'Mor\u200bning Ana Lima', 9)).toEqual([]);
  });

  it('leaves a place of the wrong shape to the validation, as before', () => {
    const made = plainToInstance(CreateMessageDto, {
      body: 'r\u200bun',
      mentions: [{ user_id: MEMBER, start: 1.5, length: 2 }],
    });
    expect(validateSync(made)).not.toEqual([]);
    expect(
      validateSync(plainToInstance(CreateMessageDto, { body: 'r\u200bun', mentions: 'all' })),
    ).not.toEqual([]);
  });
});
