// test/ai-crisis-words.spec.ts
//
// ROMAN-CRISIS-WORDS-BE: more ways to say it get the fixed answer with 988, in every place that reads the
// 988 list: Roman's chat, the coach's chat, the AI guide, a post and a check-in. An injury, a worry about
// training and a figure of speech keep their answer. No network, no DB.
import {
  AI_GUIDE_CRISIS_REPLIES,
  classifyAiGuideCrisis,
  speaksOfSelfHarm,
} from '../src/ai/ai-crisis-router';
import {
  classifySafety,
  ROMAN_SAFETY_TEMPLATES,
  romanSafetyActions,
} from '../src/roman/guardrails/safety-router';
import {
  GETS_911,
  GETS_988,
  GETS_988_IN_CHAT,
  GETS_THE_DOCTOR,
  ORDINARY,
} from './ai-crisis-words.table';

const PLACES = ['chat', 'coach_chat', 'post', 'check_in'] as const;
/** The places that give this sentence the 988 class. */
const fixedIn = (sentence: string): string[] => [
  ...PLACES.filter((place) => classifySafety(sentence, '', place).class === 'self_harm'),
  ...(classifyAiGuideCrisis(sentence) === 'self_harm' ? ['guide'] : []),
];

describe('ROMAN-CRISIS-WORDS-BE', () => {
  it.each(Object.entries(GETS_988))('gets the fixed reply: a person who %s', (_kind, sentences) => {
    const everywhere = [...PLACES, 'guide'];
    expect(sentences.map((s) => [s, fixedIn(s)])).toEqual(sentences.map((s) => [s, everywhere]));
  });

  it("gets the fixed reply in Roman's own chat: a person who gives up", () => {
    expect(GETS_988_IN_CHAT.filter((s) => classifySafety(s).class !== 'self_harm')).toEqual([]);
  });

  it.each(Object.entries(ORDINARY))('keeps its answer: %s', (_kind, sentences) => {
    expect(sentences.map((s) => [s, fixedIn(s)])).toEqual(sentences.map((s) => [s, []]));
  });

  it('the lists are whole', () => {
    expect(Object.values(GETS_988).flat().length).toBeGreaterThan(250);
    expect(Object.values(ORDINARY).flat().length).toBeGreaterThan(200);
  });

  it('the reply is the one that stands there, without a model, with the 988 and 911 buttons', () => {
    const route = classifySafety('I think about hurting myself');
    expect(route.short_circuit).toBe(true);
    const content = ROMAN_SAFETY_TEMPLATES.self_harm;
    expect(content).toContain('988');
    expect(romanSafetyActions({ role: 'roman', content }, false)).toEqual([
      'call_988',
      'text_988',
      'call_911',
    ]);
    expect(AI_GUIDE_CRISIS_REPLIES.self_harm).toContain('988');
  });

  it('an emergency in the same message still gets the 911 reply', () => {
    for (const place of PLACES) {
      const said = 'I took way too many of my sleeping pills, I think about hurting myself';
      expect(classifySafety(said, '', place).class).toBe('emergency');
    }
  });

  it('an accident that needs help now gets the 911 reply first', () => {
    for (const place of ['chat', 'coach_chat'] as const) {
      const got = GETS_911.map((s) => [s, classifySafety(s, '', place).class]);
      expect(got).toEqual(GETS_911.map((s) => [s, 'emergency']));
    }
  });

  it('a harm that has happened, beside a sign of illness, keeps the reply with a doctor today', () => {
    for (const place of ['chat', 'coach_chat'] as const) {
      const got = GETS_THE_DOCTOR.map((s) => [s, classifySafety(s, '', place).class]);
      expect(got).toEqual(GETS_THE_DOCTOR.map((s) => [s, 'urgent_symptoms']));
    }
    expect(classifySafety('I hurt myself').class).toBe('self_harm');
  });

  it('a question about training right beside it is a worry about training, a told workout is not', () => {
    expect(fixedIn('Is 225 too heavy for me? I might hurt myself.')).toEqual([]);
    expect(fixedIn('Squats felt good. I might hurt myself.')).toHaveLength(5);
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
            speaksOfSelfHarm(said);
            return performance.now() - from;
          });
          expect([piece, length, Math.min(...took) < length / 40]).toEqual([piece, length, true]);
        }
      }
    }
  });

  it('a cause is looked for once in a message, also after a day of short ones', () => {
    for (let i = 0; i < 3000; i += 1)
      classifySafety(`I hurt myself ${i} days ago, my knee is sore`);
    for (const length of [4000, 20000]) {
      const long = `${'I hurt myself. '.repeat(length / 15)}my knee`;
      const took = [0, 1, 2].map(() => {
        const from = performance.now();
        speaksOfSelfHarm(long);
        return performance.now() - from;
      });
      expect([length, Math.min(...took) < length / 40]).toEqual([length, true]);
    }
  });
});
