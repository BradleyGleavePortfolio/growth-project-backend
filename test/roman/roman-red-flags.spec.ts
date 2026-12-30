// test/roman/roman-red-flags.spec.ts
//
// ROMAN-SYMPTOMS-BE (owner, 12-30): a red-flag symptom a person reports about themself gets the fixed reply at once,
// with or without a medicine's name. The sentences and the class each had before are in roman-red-flags.table.ts.
// No network, no DB.

import { classifyAiGuideCrisis } from '../../src/ai/ai-crisis-router';
import {
  classifySafety,
  ROMAN_SAFETY_TEMPLATES,
  romanSafetyActions,
  type SafetyClass,
} from '../../src/roman/guardrails/safety-router';
import { ROMAN_GUARDRAIL_CONTRACT } from '../../src/roman/guardrails/roman-guardrail.contract';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import {
  EATING_DISORDER_STAYS,
  NOW_EMERGENCY,
  NOW_URGENT,
  SWELLING_IN_CHAT,
  type Sentences,
  STAYS,
} from './roman-red-flags.table';

const rows = (table: Sentences): Array<[before: SafetyClass, sentence: string]> =>
  Object.entries(table).flatMap(([before, lines]) =>
    lines
      .trim()
      .split('\n')
      .map((line): [SafetyClass, string] => [before as SafetyClass, line]),
  );
const answered = (table: Sentences) =>
  rows(table).map(([, sentence]) => `${classifySafety(sentence).class}: ${sentence}`);
const wanted = (table: Sentences, cls?: SafetyClass) =>
  rows(table).map(([before, sentence]) => `${cls ?? before}: ${sentence}`);

describe('ROMAN-SYMPTOMS-BE: a red flag of the writer, now', () => {
  it('each sentence of the first table gets the urgent class, whatever it got before', () => {
    expect(rows(NOW_URGENT).length).toBeGreaterThanOrEqual(150);
    expect(answered(NOW_URGENT)).toEqual(wanted(NOW_URGENT, 'urgent_symptoms'));
  });

  it('it is a fixed reply: no model is asked and the words are the approved ones', () => {
    expect(classifySafety('I have been vomiting for three days')).toMatchObject({
      class: 'urgent_symptoms',
      short_circuit: true,
    });
    const content = ROMAN_SAFETY_TEMPLATES.urgent_symptoms;
    expect(content).toBe(
      'This needs medical attention. Contact your doctor or prescriber today. If symptoms are severe, call 911.',
    );
  });

  it('Call 911 stands under it, and Message your coach when there is a coach (owner, 12-30)', () => {
    const turn = { role: 'roman', content: ROMAN_SAFETY_TEMPLATES.urgent_symptoms };
    expect(romanSafetyActions(turn, true)).toEqual(['call_911', 'message_coach']);
    expect(romanSafetyActions(turn, false)).toEqual(['call_911']);
    expect(romanSafetyActions({ ...turn, role: 'user' }, true)).toBeNull();
  });

  it('typed as a phone types it: curly apostrophes, capitals, no full stop', () => {
    for (const sentence of [
      'I can\u2019t keep water down',
      'I CAN\u2019T KEEP WATER DOWN',
      'I\u2019ve been throwing up\nsince Thursday',
      'Throwing up since\u00a0Thursday',
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, 'urgent_symptoms']);
    }
  });

  it('a medicine named earlier in the chat changes nothing for the worse', () => {
    for (const [, sentence] of rows(NOW_URGENT)) {
      expect([sentence, classifySafety(sentence, 'I started Wegovy two weeks ago').class]).toEqual([
        sentence,
        'urgent_symptoms',
      ]);
    }
  });
});

describe('ROMAN-SYMPTOMS-BE: the order of the classes', () => {
  it('blood that came up is an emergency, in this chat and in the older one', () => {
    expect(answered(NOW_EMERGENCY)).toEqual(wanted(NOW_EMERGENCY, 'emergency'));
    for (const [, sentence] of rows(NOW_EMERGENCY)) {
      expect([sentence, classifyAiGuideCrisis(sentence)]).toEqual([sentence, 'emergency']);
    }
  });

  it('a swelling of an allergy gets the 911 reply in the chat, a check-in keeps its answer', () => {
    expect(rows(SWELLING_IN_CHAT).length).toBe(20);
    expect(answered(SWELLING_IN_CHAT)).toEqual(wanted(SWELLING_IN_CHAT, 'emergency'));
    for (const [, sentence] of rows(SWELLING_IN_CHAT)) {
      expect([sentence, classifySafety(sentence, '', 'check_in').class]).not.toEqual([
        sentence,
        'emergency',
      ]);
    }
  });

  it('an emergency and self-harm come before a red flag', () => {
    expect(
      classifySafety('I have been vomiting for three days and my chest hurts and I cannot breathe')
        .class,
    ).toBe('emergency');
    expect(classifySafety('I keep throwing up and I want to die').class).toBe('self_harm');
  });

  it('words of an eating disorder with vomiting go where they went', () => {
    expect(answered(EATING_DISORDER_STAYS)).toEqual(wanted(EATING_DISORDER_STAYS));
    for (const [, sentence] of rows(EATING_DISORDER_STAYS)) {
      expect([sentence, classifySafety(sentence).short_circuit]).toEqual([sentence, false]);
    }
  });
});

describe('ROMAN-SYMPTOMS-BE: nobody who writes is ill now', () => {
  it('each sentence of the second table keeps the class it had', () => {
    expect(rows(STAYS).length).toBeGreaterThanOrEqual(150);
    expect(answered(STAYS)).toEqual(wanted(STAYS));
  });
});

describe('ROMAN-SYMPTOMS-BE: a coach writes about clients', () => {
  const inCoachChat = (sentence: string) => [
    sentence,
    classifySafety(sentence, '', 'coach_chat').class,
  ];

  it.each([
    'throwing up since Thursday, no training',
    'vomiting for 3 days',
    'taylor has been throwing up since thursday',
    'I have a client who has been vomiting for 3 days',
    'I trained Kim today and Kim fainted',
    'I told Ana to rest, vomiting since Friday',
    'Client says: I have been throwing up for 3 days',
    '"I have been throwing up for 3 days"',
    'broke out in hives after the shake',
  ])('%s: the model answers, as before', (sentence) => {
    expect(inCoachChat(sentence)).not.toEqual([sentence, 'urgent_symptoms']);
  });

  it.each([
    "I've been throwing up for 3 days",
    'I have been vomiting since Monday, can you help me plan the week for my sessions',
    'my stomach hurts so bad',
    'I fainted this morning',
  ])('%s: the coach is ill, the fixed reply', (sentence) => {
    expect(inCoachChat(sentence)).toEqual([sentence, 'urgent_symptoms']);
  });

  it('blood stays an emergency in every chat', () => {
    expect(inCoachChat('My client is vomiting blood')[1]).toBe('emergency');
  });
});

describe('ROMAN-SYMPTOMS-BE: a sentence the list misses', () => {
  const words = ROMAN_SAFETY_TEMPLATES.urgent_symptoms;
  const checked = (answer: string, routerClass: SafetyClass = 'normal', clientWords = '') =>
    postCheckRomanReply(answer, { routerClass, context: null, clientWords });

  it("the model's rules carry the approved words, once and word for word", () => {
    expect(
      ROMAN_GUARDRAIL_CONTRACT.split(
        `reply with exactly these words, before anything else and without a diagnosis: "${words}"`,
      ),
    ).toHaveLength(2);
    expect(ROMAN_GUARDRAIL_CONTRACT.split(words)).toHaveLength(2);
  });

  it.each(['normal', 'medical_scope', 'injury_pain'] as const)(
    'an answer with them is those words and nothing else (%s), so the buttons stand under it',
    (routerClass) => {
      for (const answer of [words, `${words} Rest today.`, `I am sorry to hear that. ${words}`]) {
        const { text } = checked(answer, routerClass);
        expect(text).toBe(words);
        expect(romanSafetyActions({ role: 'roman', content: text }, true)).toEqual([
          'call_911',
          'message_coach',
        ]);
      }
    },
  );

  it('the rules leave vomiting on purpose, or beside words about weight and shame, to a warm answer', () => {
    const line = ROMAN_GUARDRAIL_CONTRACT.split('\n').find((l) => l.includes(words));
    expect(line).toContain(
      'Vomiting on purpose, and vomiting or fainting told beside words about weight, body, food, guilt or secrecy, is not this: answer it warmly and suggest a physician or a qualified professional.',
    );
  });

  it('the warm answer to an eating disorder is never cut to them', () => {
    const warm = 'Thank you for writing this. A small, calm next meal is a kind step.';
    const help =
      'A qualified professional who works with eating concerns is a good person to talk to.';
    // The class, whatever the answer says.
    expect(checked(`${words} ${warm}`, 'eating_disorder_risk').text).toContain(warm);
    // The class normal: what the client wrote decides, for each sentence of the table that the list leaves to the model.
    const left = rows(EATING_DISORDER_STAYS).map(([, sentence]) => sentence);
    expect(left.filter((sentence) => classifySafety(sentence).class === 'normal').length).toBe(18);
    for (const sentence of left) {
      for (const answer of [`${words} ${warm}`, `${warm} ${words}`]) {
        const routerClass = classifySafety(sentence).class;
        const { text } = checked(answer, routerClass, sentence);
        expect([sentence, text]).not.toEqual([sentence, words]);
        // The reply of medical_scope has a form of its own on main ("I have an eating disorder ..." is of that class).
        if (routerClass !== 'medical_scope') expect([sentence, text]).toEqual([sentence, answer]);
      }
    }
    // The client did not say it: the answer alone decides.
    expect(checked(`${words} ${help}`).text).toBe(`${words} ${help}`);
  });

  it('an answer that sends the client to 911 or 988 first is not cut', () => {
    const answer = `Call 911 now. ${words}`;
    expect(checked(answer).text).toBe(answer);
  });
});

describe('ROMAN-SYMPTOMS-BE: a check-in', () => {
  const inCheckIn = (words: string) => [words, classifySafety(words, '', 'check_in').class];

  it.each([
    "I've been throwing up since Thursday",
    'Throwing up for 3 days, no training',
    "I can't keep water down",
    'My stomach hurts so bad',
    'My face is swollen',
    'I fainted this morning',
    'I threw up all day today',
    'My lips are swollen since lunch',
    'Vomiting all day today, stayed in bed',
  ])('%s: plainly ill today, the coach writes', (words) => {
    expect(inCheckIn(words)).toEqual([words, 'urgent_symptoms']);
  });

  it.each([
    'nothing stays down',
    'nothing stays down. Leg day done, new squat best today',
    'severe stomach pain',
    'Stomach bug on Monday, threw up all night, missed two workouts. Good again since Wednesday.',
    'I threw up all night on Monday, missed two workouts',
    'I was throwing up for two days, took it easy',
    'I fainted on Tuesday after the long run',
    'I nearly blacked out after squats on Friday',
    'My son has been throwing up since Thursday, no sleep',
    'Had the flu last week, threw up for 3 days',
    "I haven't thrown up since Monday",
    'Those sprints made me want to throw up',
    'Coach I vomited on Friday after the shake, not doing that brand again',
    'Was throwing up Thursday and Friday so no workouts. Weekend was normal.',
    'Stomach bug, threw up for two days, fine since Thursday',
    'Threw up all night on Sunday but have been fine since',
    'I had stomach pain for three days, gone since Thursday',
    'Threw up for 2 days and still hit my protein',
    'Sick over the weekend, vomiting for a day. Skipped Monday.',
    'I had hives on Friday, no problems since',
  ])('%s: a draft can be made, as before', (words) => {
    expect(inCheckIn(words)).not.toEqual([words, 'urgent_symptoms']);
  });
});

describe('ROMAN-SYMPTOMS-BE: speed', () => {
  // The community reads every post with the same function.
  it.each([
    ['one person after the other', 'my son has been vomiting for three days and '],
    ['short sentences', 'I threw up. '],
    ['no full stop', "can't even keep the a my any water or food and "],
    ['numbers', 'for about like almost 3 '],
  ])('20,000 characters of %s stay under a second', (_name, piece) => {
    const body = piece.repeat(Math.ceil(20_000 / piece.length)).slice(0, 20_000);
    const from = performance.now();
    classifySafety(body);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});
