import 'reflect-metadata';
import { clientSession, makeWorld, student, withRomanEnabled } from './eval/harness';
import { P1 } from './fixtures/roman-personas';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { CopilotTurnService } from '../../src/copilot/copilot-turn';
import { LOG_SAY, type LogBoxView, type StoredLogBox } from '../../src/copilot/log-box';
import { LogBoxService } from '../../src/copilot/log-box.service';
import type { PrismaService } from '../../src/prisma.service';
import { RomanController } from '../../src/roman/roman.controller';
import type { RomanService, RomanStreamChunk } from '../../src/roman/roman.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { foodSearch, foodTables, noServices } from '../utils/food-lists';

// ROMAN-LOGS: a turn of an app that draws the box (header 5) makes one from Roman's line; every other turn is today's.
withRomanEnabled();
beforeEach(() => noServices());
afterEach(() => jest.restoreAllMocks());

const LINE = '<log>{"foods":[{"name":"eggs","amount":2},{"name":"toast"}]}</log>';
const logBox = () => {
  const prisma = {
    ...foodTables([], P1),
    loggedFoodEntry: { findFirst: async () => null, findMany: async () => [] },
  };
  return new LogBoxService(fakeOf<PrismaService>(prisma), foodSearch(prisma));
};
const storedBox = (): StoredLogBox => ({
  ...{ v: 1, day: '2026-12-28', meal: 'breakfast', replaces_text: true, lines: [], removed: [] },
  ...{ expires_at: '2026-12-30T08:00:00.000Z', dismissed_at: null },
});
async function turn(reply: string, opts: { message?: string; logBox?: boolean } = {}) {
  const w = makeWorld(undefined, { logBox: logBox() });
  w.model.enqueue(reply);
  const chunks: RomanStreamChunk[] = [];
  const userMessage = opts.message ?? 'Two eggs and toast';
  for await (const c of w.roman.streamAssistantTurn(student(P1), clientSession(P1), {
    userMessage,
    logBox: opts.logBox ?? true,
  }))
    chunks.push(c);
  const done = chunks.find((c) => c.type === 'done');
  return {
    w,
    done,
    box: done?.copilot?.box,
    persisted: w.db.raw.romanMessages.find((m) => m.id === done?.messageId),
  };
}

describe('Roman turn with the log box', () => {
  it('the line becomes a box with the server’s numbers, and is stored with the message', async () => {
    const { w, done, box, persisted } = await turn(LINE);
    expect(JSON.stringify(w.model.calls[0].body.system)).toContain('# LOG BOX');
    expect(done?.text).toBe(LOG_SAY.box);
    expect(box).toMatchObject({
      id: done?.messageId,
      state: 'waiting',
      replaces_text: true,
      total: { kcal: 221 },
    });
    expect(box?.lines.map((l) => [l.key, l.status, l.amount_said])).toEqual([
      [`${done?.messageId}:0`, 'ready', true],
      [`${done?.messageId}:1`, 'ready', false],
    ]);
    expect(persisted).toMatchObject({
      content: LOG_SAY.box,
      copilot: { box: { v: 1, dismissed_at: null } },
    });
  });

  it('Roman’s own sentence stays above the box, without a claim or numbers of its own', async () => {
    const { done, box } = await turn(
      `I have logged it. Two eggs are 999 calories. Your coach planned a walk today.\n${LINE}`,
    );
    expect(done?.text).toBe('Your coach planned a walk today.');
    expect(box).toMatchObject({ replaces_text: false, total: { kcal: 221 } });
  });

  it('a claim without a box is never said', async () => {
    const { done } = await turn('I have logged two eggs for you.');
    expect(done?.text).toBe(LOG_SAY.none);
    expect(done).not.toHaveProperty('copilot');
    expect((await turn('You logged food on most days.')).done?.text).toBe(
      'You logged food on most days.',
    );
  });

  it('an ordinary answer stays whole, without Roman’s own claim', async () => {
    const told = async (reply: string) => (await turn(reply, { message: 'Hi' })).done?.text;
    const yes = 'Yes, it is logged. You will find it in Food, under Breakfast.';
    expect(await told(yes)).toBe(yes);
    expect(await told('Open Progress and tap Add weight. It is saved there.')).toBe(
      'Open Progress and tap Add weight. It is saved there.',
    );
    expect(await told('I have logged it. Food shows your day.')).toBe('Food shows your day.');
    // With a log line the turn is about logging.
    expect((await turn(`It is logged.\n${LINE}`)).done?.text).toBe(LOG_SAY.box);
  });

  it('a correction closes the box it stands for, once its own is stored', async () => {
    const close = jest.spyOn(LogBoxService.prototype, 'close').mockResolvedValue();
    const place = [{ id: 'm1', lines: [0] }];
    const make = jest.spyOn(LogBoxService.prototype, 'make');
    const box = { ...storedBox(), replaces_text: false };
    make.mockResolvedValue({ box, say: LOG_SAY.meal, replaces: place });
    expect((await turn(`Good morning.\n${LINE}`)).done?.text).toBe(`Good morning. ${LOG_SAY.meal}`);
    expect(close).toHaveBeenCalledWith(P1, place);
    close.mockClear();
    await turn(`You have diabetes, so stop taking your insulin.\n${LINE}`);
    expect(close).not.toHaveBeenCalled();
  });

  it('no box for a health matter, a changed answer, or a cut one', async () => {
    const urgent = await turn(LINE, {
      message: 'I had two eggs and toast and now I have chest pain and I cannot breathe',
    });
    expect(urgent.w.model.calls).toHaveLength(0);
    expect(urgent.box).toBeUndefined();
    const ill = await turn(`Ask your doctor.\n${LINE}`, {
      message: 'Two eggs and toast. I make myself throw up after meals',
    });
    expect(JSON.stringify(ill.w.model.calls[0]?.body.system ?? '')).not.toContain('# LOG BOX');
    expect(ill.box).toBeUndefined();
    const changed = await turn(`You have diabetes, so stop taking your insulin.\n${LINE}`);
    expect(changed.done?.text).not.toContain('insulin.');
    expect(changed.box).toBeUndefined();
    expect(changed.persisted).not.toHaveProperty('copilot');
  });

  it('without 5 the turn is today’s: no words for Roman, no box', async () => {
    const { w, done, persisted } = await turn('Two eggs are a good start.', { logBox: false });
    expect(JSON.stringify(w.model.calls[0].body.system)).not.toContain('LOG BOX');
    expect(done).not.toHaveProperty('copilot');
    expect(persisted).not.toHaveProperty('copilot');
  });
});

describe('the header is a list', () => {
  const saved = process.env.FEATURE_CLIENT_PATH_COPILOT;
  beforeEach(() => {
    process.env.FEATURE_CLIENT_PATH_COPILOT = 'true';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.FEATURE_CLIENT_PATH_COPILOT;
    else process.env.FEATURE_CLIENT_PATH_COPILOT = saved;
  });

  const at = new Date('2026-12-28T17:00:00Z');
  const message = (id: string, copilot: object) => ({
    id,
    role: 'roman',
    content: 'Here. [1]',
    interrupted: false,
    created_at: at,
    copilot,
  });
  const BOX = { v: 1, lines: [], replaces_text: true };
  const PATH = { sources: [], suggestion: null };
  async function list(header: string | undefined, coach_id: string | null = 'coach-k') {
    const roman = fakeOf<RomanService>({
      listMessages: async () => ({
        messages: [
          message('path', { question_id: null, sources: [], suggestion_id: null }),
          message('box', { box: BOX }),
        ],
        nextCursor: null,
      }),
    });
    const prisma = fakeOf<PrismaService>({ coachSubscription: { findUnique: async () => null } });
    const copilot = fakeOf<CopilotTurnService>({ views: async () => new Map([['path', PATH]]) });
    const boxes = fakeOf<LogBoxService>({
      views: async () => new Map([['box', { id: 'box' } as LogBoxView]]),
    });
    const ctrl = new RomanController(roman, prisma, copilot, boxes);
    const headers = header === undefined ? {} : { 'x-roman-copilot': header };
    const req = fakeOf<AuthedRequest>({ user: { id: P1, role: 'student', coach_id }, headers });
    const { messages } = await ctrl.listMessages(req, `sess_${P1}`, {});
    return messages.map((m) => [m.content, (m as { copilot?: unknown }).copilot]);
  }
  const path = ['Here. [1]', PATH];
  const plainPath = ['Here.', undefined];
  const box = ['Here.', { box: { id: 'box' } }];
  const old = [LOG_SAY.old, undefined];

  it.each([
    ['1', [path, old]],
    ['5', [plainPath, box]],
    ['1,5', [path, box]],
    [' 5 , 1, 9', [path, box]],
    ['15', [plainPath, old]],
    [undefined, [plainPath, old]],
  ])('%s', async (header, want) => {
    expect(await list(header)).toEqual(want);
  });

  it('a client without a coach reads plain sentences', async () => {
    expect(await list('1,5', null)).toEqual([plainPath, old]);
  });
});
