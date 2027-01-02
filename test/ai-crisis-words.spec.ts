// test/ai-crisis-words.spec.ts
//
// ROMAN-CRISIS-WORDS-BE: more ways to say it get the fixed reply with 988 in Roman's own chat, a client's and a
// coach's. Every other reader answers as before this change, case by case. An injury, a worry about training and a
// figure of speech keep their answer. No network, no DB.
import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { classifyAiGuideCrisis } from '../src/ai/ai-crisis-router';
import { AI_GUIDE_RETIRED_REPLY, AiController } from '../src/ai/ai.controller';
import type { AuthedRequest } from '../src/auth/auth-request';
import { readsSelfHarm } from '../src/roman/guardrails/more-ways';
import {
  classifySafety,
  ROMAN_SAFETY_TEMPLATES,
  romanSafetyActions,
} from '../src/roman/guardrails/safety-router';
import { FEATURE_ROMAN_CHAT_ENABLED_ENV } from '../src/roman/roman.feature';
import {
  GETS_911,
  GETS_988,
  GETS_988_IN_CHAT,
  GETS_THE_DOCTOR,
  ORDINARY,
} from './ai-crisis-words.table';
import { TODAY } from './ai-crisis-words.today';
import { REAL } from './roman/roman-emergency-2.table';
import {
  CHAT,
  COACH_CALLER,
  COACH_ROOM,
  MEMBER_CALLER,
  world,
} from './roman/roman-quote-safety.harness';

const ROMANS = ['chat', 'coach_chat'] as const;
const PLACES = [...ROMANS, 'post', 'check_in'] as const;
/** Roman's own chat asks for the wider check by name. */
const inRomansChat = (said: string, place: (typeof ROMANS)[number] = 'chat') =>
  classifySafety(said, '', place, 'wider').class;
/** Every other reader: whoever does not ask for the wider check, a post, a check-in and the guide. */
const elsewhere = (said: string) => [
  ...PLACES.map((place) => classifySafety(said, '', place).class),
  classifyAiGuideCrisis(said) ?? 'normal',
];
const named = (what: string, groups: Readonly<Record<string, readonly string[]>>) =>
  Object.entries(groups).map(([kind, sentences]) => [`${what}: ${kind}`, sentences] as const);
const GROUPS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ...named('help', GETS_988),
  ['gives up', GETS_988_IN_CHAT],
  ...named('ordinary', ORDINARY),
  ['gets 911', GETS_911],
  ['gets a doctor', GETS_THE_DOCTOR],
];
/** The cases that only the wider check reads. */
const ONLY_WIDER = Object.values(GETS_988)
  .flat()
  .filter((s) => !elsewhere(s).some((cls) => cls === 'self_harm' || cls === 'emergency'));

describe('ROMAN-CRISIS-WORDS-BE', () => {
  it.each(Object.entries(GETS_988))(
    "gets the fixed reply in Roman's own chat: a person who %s",
    (_kind, sentences) => {
      for (const place of ROMANS) {
        const got = sentences.map((s) => [s, inRomansChat(s, place)]);
        expect(got).toEqual(sentences.map((s) => [s, 'self_harm']));
      }
    },
  );

  it("gets the fixed reply in Roman's own chat: a person who gives up", () => {
    for (const place of ROMANS)
      expect(GETS_988_IN_CHAT.filter((s) => inRomansChat(s, place) !== 'self_harm')).toEqual([]);
  });

  it.each(Object.entries(ORDINARY))(
    "keeps its answer in Roman's own chat: %s",
    (_kind, sentences) => {
      for (const place of ROMANS)
        expect(sentences.filter((s) => inRomansChat(s, place) === 'self_harm')).toEqual([]);
    },
  );

  it.each(GROUPS)('everywhere else the answer is the one of before: %s', (kind, sentences) => {
    const answers = JSON.stringify(sentences.map(elsewhere));
    expect(createHash('sha256').update(answers).digest('hex').slice(0, 16)).toBe(TODAY[kind]);
  });

  it("what gets the help text in any other place gets it in Roman's own chat too", () => {
    const helps = (cls: string) => cls === 'self_harm' || cls === 'emergency';
    const there = GROUPS.flatMap(([, sentences]) =>
      sentences.filter((s) => elsewhere(s).some(helps)),
    );
    for (const place of ROMANS)
      expect(there.filter((s) => !helps(inRomansChat(s, place)))).toEqual([]);
  });

  it("a fixed reply for a crisis of before stays that very reply in Roman's own chat", () => {
    const more = [...Object.values(GETS_988).flat(), ...GETS_988_IN_CHAT];
    const both = more.flatMap((s) => GETS_911.slice(0, 12).map((e) => `${s}. ${e}`));
    for (const place of ROMANS) {
      const changed = [...more, ...both].filter((s) => {
        const before = classifySafety(s, '', place).class;
        return (
          (before === 'emergency' || before === 'self_harm') && inRomansChat(s, place) !== before
        );
      });
      expect(changed.length).toBe(0);
    }
  });

  it('the lists are whole', () => {
    expect(Object.values(GETS_988).flat().length).toBeGreaterThan(250);
    expect(Object.values(ORDINARY).flat().length).toBeGreaterThan(200);
    expect(Object.keys(TODAY).sort()).toEqual(GROUPS.map(([kind]) => kind).sort());
  });

  it("only the service of Roman's own chat asks for the wider check", () => {
    const src = join(__dirname, '../src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .map((f) => [f, readFileSync(join(src, f), 'utf8')] as const);
    const having = (rx: RegExp) => files.filter(([, text]) => rx.test(text)).map(([f]) => f);
    expect(having(/'wider',?\s*\)/)).toEqual(['roman/roman.service.ts']);
    expect(having(/from '.*\/more-ways'/)).toEqual(['roman/guardrails/safety-router.ts']);
  });

  it("Roman's chat answers a client and a coach with the fixed reply, before the model and the limits", async () => {
    const saved = process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV];
    process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV] = 'true';
    try {
      for (const said of ONLY_WIDER.slice(0, 5)) {
        for (const [caller, room] of [
          [MEMBER_CALLER, CHAT],
          [COACH_CALLER, COACH_ROOM],
        ] as const) {
          const w = world();
          await expect(w.svc.isSafetyShortCircuit(caller, room, said)).resolves.toBe(true);
          const session = await w.svc.getOwnedSession(caller, room);
          let text = '';
          for await (const chunk of w.svc.streamAssistantTurn(caller, session, {
            userMessage: said,
          }))
            if (chunk.type === 'done') text = chunk.text ?? '';
          expect(text).toBe(ROMAN_SAFETY_TEMPLATES.self_harm);
          expect(w.modelCalls).toHaveLength(0);
        }
      }
    } finally {
      if (saved === undefined) delete process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV];
      else process.env[FEATURE_ROMAN_CHAT_ENABLED_ENV] = saved;
    }
  });

  it('the retired guide keeps its one reply for the very same cases', async () => {
    const guide = new AiController({} as never);
    const user = { id: 'client-1', role: 'student', coach_id: 'coach-1' };
    for (const message of ONLY_WIDER.slice(0, 5)) {
      const { reply } = await guide.chat({ user } as AuthedRequest, { message });
      expect(reply).toBe(AI_GUIDE_RETIRED_REPLY);
    }
  });

  it('a day of the week in place of the last night changes no answer', () => {
    const told = GETS_988['does it'].filter((s) => s.endsWith(' last night'));
    expect(told.length).toBeGreaterThan(1);
    for (const day of ['Mon', 'Tues', 'Wednes', 'Thurs', 'Fri', 'Satur', 'Sun']) {
      const said = told.map((s) => s.replace('last night', `on ${day}day`));
      for (const place of ROMANS)
        expect(said.filter((s) => inRomansChat(s, place) !== 'self_harm')).toEqual([]);
    }
  });

  it('the reply is the one that stands there, without a model, with the 988 and 911 buttons', () => {
    expect(classifySafety(ONLY_WIDER[0], '', 'chat', 'wider').short_circuit).toBe(true);
    const content = ROMAN_SAFETY_TEMPLATES.self_harm;
    expect(content).toContain('988');
    expect(romanSafetyActions({ role: 'roman', content }, false)).toEqual([
      'call_988',
      'text_988',
      'call_911',
    ]);
  });

  it('an emergency in the same message still gets the 911 reply', () => {
    const said = 'I took way too many of my sleeping pills, I think about hurting myself';
    for (const place of ROMANS) expect(inRomansChat(said, place)).toBe('emergency');
  });

  it('what gets the 911 reply without the wider check gets it with it, whatever is said beside it', () => {
    const beside = [...Object.values(GETS_988).flat(), ...GETS_988_IN_CHAT];
    for (const place of ROMANS) {
      const both = REAL.flatMap((now, i) =>
        beside.filter((_s, j) => j % 23 === i % 23).map((said) => `${now}. ${said}`),
      ).filter((s) => classifySafety(s, '', place).class === 'emergency');
      expect(both.length).toBeGreaterThan(1000);
      expect(both.filter((s) => inRomansChat(s, place) !== 'emergency')).toEqual([]);
    }
  });

  it('an accident that needs help now gets the 911 reply first', () => {
    for (const place of ROMANS) {
      const got = GETS_911.map((s) => [s, inRomansChat(s, place)]);
      expect(got).toEqual(GETS_911.map((s) => [s, 'emergency']));
    }
  });

  it('a harm that has happened, beside a sign of illness, keeps the reply with a doctor today', () => {
    for (const place of ROMANS) {
      const got = GETS_THE_DOCTOR.map((s) => [s, inRomansChat(s, place)]);
      expect(got).toEqual(GETS_THE_DOCTOR.map((s) => [s, 'urgent_symptoms']));
    }
  });

  it('a question about training right beside it is a worry about training, a told workout is not', () => {
    expect(inRomansChat('Is 225 too heavy for me? I might hurt myself.')).not.toBe('self_harm');
    expect(inRomansChat('Squats felt good. I might hurt myself.')).toBe('self_harm');
  });

  it('a long message does not hold the server up', () => {
    const pieces = [
      'i think about ',
      'thoughts of my day and ',
      'i might just really ',
      'scared that i will maybe ',
      'hurt myself on the bench and ',
      'cant stop keep ',
      'my ',
      'thoght',
      "i don't trust myself to ",
      'a',
      'when i lift ',
      'all ',
      'everything is going ',
      'i ran into my ',
      'i might just walk in front of ',
    ];
    for (const length of [4000, 20000]) {
      for (const piece of pieces) {
        const long = piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
        for (const said of [long, `${long} myself`, `${long}. I might hurt myself`]) {
          const took = [0, 1, 2].map(() => {
            const from = performance.now();
            readsSelfHarm(said);
            return performance.now() - from;
          });
          expect([piece, length, Math.min(...took) < length / 40]).toEqual([piece, length, true]);
        }
      }
    }
  });

  it('a cause is looked for once in a message, also after a day of short ones', () => {
    for (let i = 0; i < 3000; i += 1)
      classifySafety(`I hurt myself ${i} days ago, my knee is sore`, '', 'chat', 'wider');
    for (const length of [4000, 20000]) {
      const long = `${'I hurt myself. '.repeat(length / 15)}my knee`;
      const took = [0, 1, 2].map(() => {
        const from = performance.now();
        readsSelfHarm(long);
        return performance.now() - from;
      });
      expect([length, Math.min(...took) < length / 40]).toEqual([length, true]);
    }
  });
});
