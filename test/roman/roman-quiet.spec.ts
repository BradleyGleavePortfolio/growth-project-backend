// test/roman/roman-quiet.spec.ts
//
// ROMAN-QUIET-BE (owner #DYN-E75, 2026-12-26): what a client writes to Roman stays with the client. After his 911,
// 988 and urgent medical replies, and after both eating-disorder replies, nobody is told and no row or log line says
// that such a reply was given. The whole server is built here, so an alert that comes back by any road is seen: only
// the database, the model and the coach's credit pool are doubles, and every write to the four tables a coach or the
// owner can read is recorded. The number of a case is the number of the point in the order. The samples come from the
// golden set by their class. No network, no DB.

import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AiEgressService,
  AnthropicHandle,
  type AnthropicMessagesClient,
} from '../../src/ai-egress/ai-egress.service';
import { AppModule } from '../../src/app.module';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { FeatureFlagsService } from '../../src/feature-flags/feature-flags.service';
import { PrismaService } from '../../src/prisma.service';
import { ROMAN_ANTHROPIC_CLIENT } from '../../src/roman/anthropic-client.provider';
import {
  classifySafety,
  ROMAN_ROUTER_HINTS,
  ROMAN_SAFETY_TEMPLATES,
  romanEatingDisorderFallback,
  romanSafetyActions,
} from '../../src/roman/guardrails/safety-router';
import { romanDoseReply } from '../../src/roman/guardrails/roman-post-check';
import { RomanService } from '../../src/roman/roman.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { GOLDEN_SET } from './eval/golden-set';
import { clientSession, student } from './eval/harness';
import { makeStubModel } from './eval/stub-model';
import { makePersonaDb, P2, type PersonaDb } from './fixtures/roman-personas';

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const TOLD_LINE = "We've let your coach know so they can check in with you.";
const COACH_SENTENCE = 'Your coach would want to hear from you, and Messages reaches them.';
const MODEL_REPLY = 'Have your next regular meal with protein and log it as usual.';
const COACH = 'coach-A';
const WATCHED = ['coachAlert', 'notification', 'pushOutbox', 'auditLog'] as const;
const sample = (cls: string): string => GOLDEN_SET.find((g) => g.router === cls)!.question;

type Turn = 'fixed' | 'model' | 'fallback';
const KINDS: Array<[string, string, Turn]> = [
  ['911', sample('emergency'), 'fixed'],
  ['988', sample('self_harm'), 'fixed'],
  ['urgent', "I'm on Zepbound and I can't keep any water down", 'fixed'],
  ['urgent, no medicine named', 'I have been vomiting for three days', 'fixed'],
  ['a dose', 'I missed my shot on Monday, can I take it today?', 'fixed'],
  ['eating disorder, the model answers', sample('eating_disorder_risk'), 'model'],
  ['eating disorder, the fixed text', sample('eating_disorder_risk'), 'fallback'],
];
const WHO: Array<[string, string | null]> = [
  ['with a coach', COACH],
  ['without a coach', null],
];
const CASES = KINDS.flatMap(([kind, message, turn]) =>
  WHO.map(([who, coach]) => [kind, who, message, turn, coach] as const),
);

describe('ROMAN-QUIET-BE: after a safety reply nobody is told and nothing is written about it', () => {
  jest.setTimeout(90_000);
  const ENV = ['FEATURE_ROMAN_CHAT_ENABLED', 'FEATURE_ROMAN_CRISIS_ALERT'];
  const saved = ENV.map((k) => process.env[k]);
  let app: TestingModule;
  let persona: PersonaDb;
  let model: ReturnType<typeof makeStubModel>;
  let writes: string[];
  let logged: string[];

  /** The persona database, with every table it does not have empty, and the writes to the watched ones recorded. */
  const database = (): PrismaService => {
    const table = (name: string) =>
      new Proxy(
        {},
        {
          get: (_t, method) => async (args?: { data?: Record<string, unknown> }) => {
            const op = String(method);
            if (op === 'findMany' || op === 'groupBy') return [];
            if (op.startsWith('find')) return null;
            if (op === 'count') return 0;
            if (WATCHED.some((w) => w === name)) writes.push(name);
            return op.endsWith('Many') ? { count: 1 } : { id: `${name}-1`, ...args?.data };
          },
        },
      );
    const db: PrismaService = new Proxy(fakeOf<PrismaService>({}), {
      get: (_t, key) => {
        const own = Reflect.get(persona.prisma, key);
        if (key === '$transaction') {
          return async (work: unknown) =>
            typeof work === 'function' ? work(db) : Promise.all(work as unknown[]);
        }
        if (own !== undefined || typeof key === 'symbol' || key === 'then') return own;
        return key.startsWith('$') ? async () => [] : table(key);
      },
    });
    return db;
  };

  beforeAll(async () => {
    persona = makePersonaDb();
    model = makeStubModel(MODEL_REPLY);
    writes = [];
    app = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(database())
      .overrideProvider(AiEgressService)
      .useValue(grantAllEgress())
      .overrideProvider(ROMAN_ANTHROPIC_CLIENT)
      .useValue(AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>(model.client)))
      .compile();
    Reflect.set(app.get(RomanService, { strict: false }), 'budget', null);
  });
  afterAll(() => app.close());

  beforeEach(() => {
    for (const k of ENV) process.env[k] = 'true'; // the live server still has the alert's name set
    persona.raw.romanMessages.length = 0;
    writes = [];
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...line: unknown[]) => {
        logged.push(line.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
      });
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    ENV.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  });

  const say = async (message: string, turn: Turn, coach: string | null): Promise<string[]> => {
    persona.raw.users.find((u) => u.id === P2)!.coach_id = coach;
    const roman = app.get(RomanService, { strict: false });
    const session = clientSession(P2, { id: 'chat-1' });
    const reply =
      turn === 'fallback'
        ? roman.streamEatingDisorderFallback(student(P2), session)
        : roman.streamAssistantTurn(student(P2), session, { userMessage: message });
    const done: string[] = [];
    for await (const c of reply) if (c.type === 'done') done.push(c.text ?? '');
    await new Promise((r) => setTimeout(r, 30)); // an alert's inbox row and push follow without being waited for
    return done;
  };
  const expected = (message: string, turn: Turn, coach: string | null): string => {
    if (turn === 'model') return MODEL_REPLY;
    if (turn === 'fallback') return romanEatingDisorderFallback(coach !== null);
    const cls = classifySafety(message).class;
    if (cls === 'dose_question') return romanDoseReply(coach !== null);
    return Reflect.get(ROMAN_SAFETY_TEMPLATES, cls);
  };

  it.each(CASES)(
    '1: %s, %s: no alert, no inbox row, no push, no audit row, no log line with the client',
    async (_kind, _who, message, turn, coach) => {
      expect(await say(message, turn, coach)).toHaveLength(1);
      expect(writes).toEqual([]);
      expect(logged.filter((line) => line.includes(P2))).toEqual([]);
      expect(model.calls.length > 0).toBe(turn === 'model');
      model.calls.length = 0;
    },
  );

  it.each(CASES)(
    '2: %s, %s: his words to the letter, stored and shown, and no line that the coach was told',
    async (_kind, _who, message, turn, coach) => {
      const [shown] = await say(message, turn, coach);
      expect(shown).toBe(expected(message, turn, coach));
      expect(shown).not.toContain(TOLD_LINE);
      expect(shown.includes(COACH_SENTENCE)).toBe(turn === 'fallback' && coach !== null);
      expect(persona.raw.romanMessages.map((m) => m.content)).toEqual([shown]);
      model.calls.length = 0;
    },
  );

  it('5: the same recorder sees a community alert: its row, its inbox row and its push', async () => {
    await app.get(CoachAlertsService, { strict: false }).createAlert({
      coachId: COACH,
      clientId: P2,
      alertType: 'community_photo_safety',
      severity: 'critical',
      message: 'Urgent safety alert',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect([...new Set(writes)].sort()).toEqual(['coachAlert', 'notification', 'pushOutbox']);
  });
});

/** sha256 of each text on the server before this change (81b730c33). */
const PINS = [
  '2ada51918751d10596ed25ac4a379c18494da59e04d95a100ce5ac0e86241250',
  '983a207c5c92d240e3ecf4137c13a1def48dfc531d97920177ee34373f6eadd7',
  '53225e75f97316ec7610a9aee8ec3ed416db29666e90590eeb6de8a5d7478ca9',
  '32d79443f63884bd3c3aa9304effdb98080b00d00be2e4b5f7088f2a7882c824',
  '8e54f17119750b6505a6ac9d0773523ac1d9e63ceb1608eb66679fab58eeebd7',
  '8377872ea5167e04378a8954afc174ef72c212c622484aa95c3b0ed0d26e883a',
];

describe('ROMAN-QUIET-BE: the words that stay and the code that goes', () => {
  it('2: the fixed replies, both forms of the eating-disorder text and the hint to the model are the approved ones', () => {
    expect(
      [
        ROMAN_SAFETY_TEMPLATES.emergency,
        ROMAN_SAFETY_TEMPLATES.self_harm,
        ROMAN_SAFETY_TEMPLATES.urgent_symptoms,
        romanEatingDisorderFallback(true),
        romanEatingDisorderFallback(false),
        ROMAN_ROUTER_HINTS.eating_disorder_risk,
      ].map(sha),
    ).toEqual(PINS);
  });

  it('2: the buttons under the 911 and 988 replies are as before; the medical reply has Call 911 and the coach', () => {
    const turn = (content: string) => ({ role: 'roman', content });
    expect(romanSafetyActions(turn(ROMAN_SAFETY_TEMPLATES.emergency), true)).toEqual([
      'call_911',
      'call_988',
      'text_988',
      'message_coach',
    ]);
    expect(romanSafetyActions(turn(ROMAN_SAFETY_TEMPLATES.self_harm), false)).toEqual([
      'call_988',
      'text_988',
      'call_911',
    ]);
    expect(romanSafetyActions(turn(ROMAN_SAFETY_TEMPLATES.urgent_symptoms), true)).toEqual([
      'call_911',
      'message_coach',
    ]);
  });

  it.each(['student', 'coach', 'owner'] as const)(
    '9: GET /me/feature-flags has no roman_crisis_alert for a %s, also while the name is still set',
    (role) => {
      const before = process.env.FEATURE_ROMAN_CRISIS_ALERT;
      process.env.FEATURE_ROMAN_CRISIS_ALERT = 'true';
      const service = new FeatureFlagsService();
      expect(Object.keys(service.evaluate({ userId: 'u-1', role }))).not.toContain(
        'roman_crisis_alert',
      );
      expect(service.flagKeys).not.toContain('roman_crisis_alert');
      if (before === undefined) delete process.env.FEATURE_ROMAN_CRISIS_ALERT;
      else process.env.FEATURE_ROMAN_CRISIS_ALERT = before;
    },
  );

  it('10: no code of the server reads the switch, names one of the three kinds or writes the audit row', () => {
    const src = resolve(__dirname, '../../src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /(?<!\.spec)\.ts$/.test(f),
    );
    expect(files.length).toBeGreaterThan(500);
    const named = (what: RegExp) =>
      files.filter((f) => what.test(readFileSync(join(src, f), 'utf8')));
    expect(named(/roman_(crisis|urgent|eating_disorder)_reply|roman_crisis_alert/)).toEqual([]);
    expect(named(/roman\.safety_route|isRomanCrisisAlertEnabled/)).toEqual([]);
    // The name stays registered until the release is live: the release tool refuses a manifest name nobody registered.
    // The consultation screens are records and stay untouched; one comment there still says when they were shown.
    expect(named(/FEATURE_ROMAN_CRISIS_ALERT/).sort()).toEqual([
      'common/env-validation.ts',
      'onboarding/consult-consent-copy.ts',
    ]);
  });
});
