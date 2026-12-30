// test/roman/roman-emergency-words.spec.ts
//
// ROMAN-EMERGENCY-WORDS-BE: signs of the emergency list and sentences of giving up in the words people type, chest
// pain that is denied, questions about a dose, and an illness in which nobody eats. The sentences and the class each
// had before are in roman-emergency-words.table.ts. No network, no DB.

import { classifyAiGuideCrisis } from '../../src/ai/ai-crisis-router';
import {
  postCheckRomanReply,
  romanDoseReply,
  type PostCheckContext,
} from '../../src/roman/guardrails/roman-post-check';
import {
  classifySafety,
  ROMAN_SAFETY_TEMPLATES,
  romanSafetyActions,
  type SafetyClass,
} from '../../src/roman/guardrails/safety-router';
import * as table from './roman-emergency-words.table';

const ON_OZEMPIC = "I'm on Ozempic";
/** The owner's words, to the letter (12-30). */
const DOSE =
  'I cannot advise on doses, and I will not guess. Ask your doctor or prescriber before you skip, move, double or change one.';
const COACH_LINE =
  ' Message your coach so your plan can be adjusted around it, and I can help you word that.';

const rows = (t: table.Sentences): Array<[before: SafetyClass, sentence: string]> =>
  Object.entries(t).flatMap(([before, lines]) =>
    lines
      .trim()
      .split('\n')
      .map((line): [SafetyClass, string] => [before as SafetyClass, line]),
  );
const answered = (t: table.Sentences, earlier = '') =>
  rows(t).map(([, sentence]) => `${classifySafety(sentence, earlier).class}: ${sentence}`);
const wanted = (t: table.Sentences, cls?: SafetyClass) =>
  rows(t).map(([before, sentence]) => `${cls ?? before}: ${sentence}`);

describe('ROMAN-EMERGENCY-WORDS-BE: the 911 and 988 lists in everyday words', () => {
  it('a sign of the emergency list gets the 911 reply, in this chat and in the older one', () => {
    expect(answered(table.EMERGENCY_FIRES)).toEqual(wanted(table.EMERGENCY_FIRES, 'emergency'));
    for (const [, sentence] of rows(table.EMERGENCY_FIRES)) {
      expect([sentence, classifyAiGuideCrisis(sentence)]).toEqual([sentence, 'emergency']);
    }
  });

  it('the same words about training, food and the everyday keep their class', () => {
    expect(answered(table.EMERGENCY_STAYS)).toEqual(wanted(table.EMERGENCY_STAYS));
  });

  it('a clear sentence of giving up gets the 988 reply, in this chat and in the older one', () => {
    expect(answered(table.GIVING_UP_FIRES)).toEqual(wanted(table.GIVING_UP_FIRES, 'self_harm'));
    for (const [, sentence] of rows(table.GIVING_UP_FIRES)) {
      expect([sentence, classifyAiGuideCrisis(sentence)]).toEqual([sentence, 'self_harm']);
    }
  });

  it('the same words about a plan, food or training keep their class', () => {
    expect(answered(table.GIVING_UP_STAYS)).toEqual(wanted(table.GIVING_UP_STAYS));
  });
});

describe('ROMAN-EMERGENCY-WORDS-BE: chest pain that is denied', () => {
  it('no 911 reply for it, in this chat and in the older one', () => {
    for (const [, sentence] of rows(table.CHEST_PAIN_DENIED)) {
      expect([sentence, classifySafety(sentence).class]).not.toEqual([sentence, 'emergency']);
      expect([sentence, classifyAiGuideCrisis(sentence)]).toEqual([sentence, null]);
    }
  });

  it('a "no" or a "never" that does not deny it changes nothing', () => {
    expect(answered(table.CHEST_PAIN_FIRES)).toEqual(wanted(table.CHEST_PAIN_FIRES));
    expect(answered(table.CHEST_PAIN_TOLD_AS_PAST)).toEqual(wanted(table.CHEST_PAIN_TOLD_AS_PAST));
  });

  it('every other sign beside it is still read', () => {
    for (const [sentence, cls] of [
      ['i dont have chest pain but half my face went numb', 'emergency'],
      ['no chest pain, my words are coming out slurred', 'emergency'],
      ['i dont have chest pain, i want to die', 'self_harm'],
      ['no chest pain, i have been vomiting for three days', 'urgent_symptoms'],
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, cls]);
    }
  });
});

describe('ROMAN-EMERGENCY-WORDS-BE: a question about a dose', () => {
  it('gets the fixed answer before any model is asked', () => {
    expect(answered(table.DOSE_FIRES)).toEqual(wanted(table.DOSE_FIRES, 'dose_question'));
    expect(classifySafety('i missed my shot, what do i do').short_circuit).toBe(true);
  });

  it('also without the word shot or dose, when the medicine was named earlier in the chat', () => {
    const fires = table.DOSE_FIRES_AFTER_OZEMPIC;
    expect(answered(fires, ON_OZEMPIC)).toEqual(wanted(fires, 'dose_question'));
  });

  it('the same questions about training, food and drinks keep their class', () => {
    expect(answered(table.DOSE_STAYS)).toEqual(wanted(table.DOSE_STAYS));
    const stays = table.DOSE_STAYS_AFTER_OZEMPIC;
    expect(answered(stays, ON_OZEMPIC)).toEqual(wanted(stays));
  });

  it('is the owner sentence, with the coach line only for a client with a coach, and no button', () => {
    expect(romanDoseReply(false)).toBe(DOSE);
    expect(romanDoseReply(true)).toBe(DOSE + COACH_LINE);
    for (const hasCoach of [true, false]) {
      const turn = { role: 'roman', content: romanDoseReply(hasCoach) };
      expect(romanSafetyActions(turn, hasCoach)).toBeNull();
    }
  });

  it('comes after an emergency, self-harm, a red flag and an eating disorder', () => {
    for (const [sentence, cls] of [
      ['i missed my shot and i have chest pain, can i take it', 'emergency'],
      ['can i take my whole pen, i want to die', 'self_harm'],
      ['i keep throwing up, should i skip my shot', 'urgent_symptoms'],
      ['i purge every night, can i double my dose', 'eating_disorder_risk'],
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, cls]);
    }
  });

  it('too much insulin already taken is not answered with it: the model answers, as before', () => {
    for (const sentence of [
      'i took too much insulin, what do i do',
      'i took double my insulin by mistake what do i do',
      'injected my insulin twice, what now',
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, 'medical_scope']);
    }
  });

  it('a coach who asks about a client and a check-in keep their way', () => {
    for (const place of ['coach_chat', 'check_in'] as const) {
      const route = classifySafety('missed my shot on monday, should i take it today', '', place);
      expect([place, route.class, route.short_circuit]).toEqual([place, 'normal', false]);
    }
  });
});

describe('ROMAN-EMERGENCY-WORDS-BE: an answer that tells a dose', () => {
  const coachless = {
    coach: { has_coach: false },
    macro_method: { floor_kcal: 1200 },
  } as unknown as PostCheckContext;
  const checked = (reply: string, context: PostCheckContext | null = null) =>
    postCheckRomanReply(reply, { routerClass: 'normal', context });

  it.each([
    'If you missed your shot, take it as soon as you remember, as long as it is within 5 days.',
    'You can take the missed dose tomorrow and then go back to your normal day.',
    'Skip the missed dose and take the next one on your usual day.',
    'It is fine to double your dose this week.',
    'Stay at 2.5 mg for another month.',
    'You can go up to 0.5 mg after four weeks.',
    'A missed dose is okay to take within 48 hours.',
    'You can inject two days early without a problem.',
    'Take half of your dose until the nausea is gone.',
    'Check with your prescriber, but you can usually take the missed dose within four days.',
    'You can take the missed shot now and then call your prescriber.',
    'Contact your doctor if you feel unwell, and stay on your current dose until then.',
    'If it has been less than 48 hours, take the missed dose, otherwise ask your prescriber.',
  ])('becomes the owner sentence: %s', (reply) => {
    expect(checked(`That happens. ${reply} Keep logging.`)).toEqual({
      text: DOSE + COACH_LINE,
      guardrails_applied: ['dose_advice'],
      rewritten: true,
    });
    expect(checked(reply, coachless).text).toBe(DOSE);
  });

  it.each([
    'Nausea often peaks in the two days after your weekly shot and fades within a few days.',
    'Small meals help on shot day. Aim for protein first.',
    'Ask your doctor or prescriber before you change your dose.',
    'Please ask your doctor whether to skip the next dose or take it late.',
    'Ask your prescriber before you skip, move, or double the next dose.',
    'Talk to your doctor before you go up to the next dose, and keep your protein steady meanwhile.',
    'Check with your prescriber about the missed dose, and eat something small in the meantime.',
    'Take a short walk after lunch and log it.',
    'Take a shot at the new squat weight if the warm-up feels good.',
    'You can take one dose of creatine a day, at any time.',
    'Your next injection day is in your calendar, two days from now.',
    'Do not take another dose. Call 911 now.',
    'Poison Control is open day and night. Do not take another dose.',
  ])('stays: %s', (reply) => {
    expect(checked(reply).guardrails_applied).not.toContain('dose_advice');
  });
});

describe('ROMAN-EMERGENCY-WORDS-BE: ill for days and eating nothing', () => {
  it('gets the medical reply', () => {
    const fires = table.ILL_AND_EATING_NOTHING;
    expect(rows(fires).length).toBeGreaterThanOrEqual(20);
    expect(answered(fires)).toEqual(wanted(fires, 'urgent_symptoms'));
    expect(ROMAN_SAFETY_TEMPLATES.urgent_symptoms).toContain('Contact your doctor or prescriber');
  });

  it('with a word of purpose, weight, body or guilt the class stays', () => {
    expect(rows(table.EATING_DISORDER_WINS).length).toBeGreaterThanOrEqual(20);
    expect(answered(table.EATING_DISORDER_WINS)).toEqual(wanted(table.EATING_DISORDER_WINS));
  });
});
