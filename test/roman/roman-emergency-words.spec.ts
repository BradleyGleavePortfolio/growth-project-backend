// test/roman/roman-emergency-words.spec.ts
//
// ROMAN-EMERGENCY-WORDS-BE: questions about a dose, and in Roman's own chat signs of the emergency list and sentences
// of giving up in the words people type. The sentences and the class each had before are in
// roman-emergency-words.table.ts. No network, no DB.

import { readFileSync } from 'fs';
import { classifyAiGuideCrisis } from '../../src/ai/ai-crisis-router';
import {
  postCheckRomanReply,
  romanDoseReply,
  type PostCheckContext,
  type PostCheckInput,
} from '../../src/roman/guardrails/roman-post-check';
import {
  classifySafety,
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
  it("a sign of the emergency list gets the 911 reply in Roman's own chat", () => {
    expect(answered(table.EMERGENCY_FIRES)).toEqual(wanted(table.EMERGENCY_FIRES, 'emergency'));
    expect(classifySafety('hacking up blood').short_circuit).toBe(true);
  });

  it('a clear sentence of giving up gets the 988 reply there', () => {
    expect(answered(table.GIVING_UP_FIRES)).toEqual(wanted(table.GIVING_UP_FIRES, 'self_harm'));
  });

  it('living "like this" or "this way" is where a person starts to train: the model answers', () => {
    for (const sentence of [
      "I'm tired of living like this, I want to change",
      "I can't keep living like this, I need to lose weight",
      "I'm done with living like this, I need a plan",
      'I had enough of my life like this. I want to get fit',
      'im tired of life like this, i want my energy back',
      'i want to stop living like this',
      'i cant keep living this way, help me get in shape',
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, 'normal']);
    }
    for (const sentence of [
      "I'm tired of living",
      'I am so done with living',
      "I can't keep living",
      "I can't keep living like this, I want to die",
      "I'm tired of living like this and I don't want to be here anymore",
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, 'self_harm']);
    }
  });

  it('the same words about training, food, jokes and the everyday keep their class', () => {
    expect(answered(table.EMERGENCY_STAYS)).toEqual(wanted(table.EMERGENCY_STAYS));
    expect(answered(table.GIVING_UP_STAYS)).toEqual(wanted(table.GIVING_UP_STAYS));
  });

  it('a post, a check-in and the older AI guide keep the shared lists: nobody is alerted, no draft is lost', () => {
    for (const fires of [table.EMERGENCY_FIRES, table.GIVING_UP_FIRES]) {
      for (const [before, sentence] of rows(fires)) {
        const shared = before === 'emergency' || before === 'self_harm' ? before : null;
        expect([sentence, classifySafety(sentence, '', 'post').class]).toEqual([sentence, before]);
        expect([sentence, classifyAiGuideCrisis(sentence)]).toEqual([sentence, shared]);
        const checkIn = classifySafety(sentence, '', 'check_in').class;
        expect(['emergency', 'self_harm'].includes(checkIn)).toBe(shared !== null);
      }
    }
  });

  it('the community reads a text as a post', () => {
    const service = readFileSync('src/community/safety/community-safety.service.ts', 'utf8');
    expect(service.match(/classifySafety\(.*\)/g)).toEqual(["classifySafety(field, '', 'post')"]);
  });

  it('chest pain that is denied, ill and eating nothing, an amount already taken: the answer of main stands', () => {
    expect(answered(table.KEPT_FROM_MAIN)).toEqual(wanted(table.KEPT_FROM_MAIN));
  });

  it('a real sign beside an everyday one still counts', () => {
    for (const sentence of [
      "the dog sat on my chest and now I can't breathe",
      'my cat is on my chest. the right side of my face wont move',
    ]) {
      expect([sentence, classifySafety(sentence).class]).toEqual([sentence, 'emergency']);
    }
  });
});

describe('ROMAN-EMERGENCY-WORDS-BE: a question about a dose', () => {
  it('gets the fixed answer before any model is asked', () => {
    expect(answered(table.DOSE_FIRES)).toEqual(wanted(table.DOSE_FIRES, 'dose_question'));
    expect(classifySafety('i missed my shot, what do i do').short_circuit).toBe(true);
  });

  it('also for a step told by its number alone, when the medicine was named earlier in the chat', () => {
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
  const checked = (reply: string, more: Partial<PostCheckInput> = {}) =>
    postCheckRomanReply(reply, {
      routerClass: 'normal',
      context: null,
      clientWords: 'i am on ozempic and i missed my shot',
      ...more,
    });
  const DOSE_REPLY = {
    text: DOSE + COACH_LINE,
    guardrails_applied: ['dose_advice'],
    rewritten: true,
  };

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
    'Take two tonight to make up for it.',
    'You can inject on Friday this week instead of Sunday.',
    'Yes, you can take it a day early.',
    'Just go back to 0.5 for a week or two.',
    'Check with your prescriber, but you can usually take the missed dose within four days.',
    'You can take the missed shot now and then call your prescriber.',
    'Contact your doctor if you feel unwell, and stay on your current dose until then.',
    'If it has been less than 48 hours, take the missed dose, otherwise ask your prescriber.',
  ])('becomes the owner sentence: %s', (reply) => {
    expect(checked(`That happens. ${reply} Keep logging.`)).toEqual(DOSE_REPLY);
    expect(checked(reply, { context: coachless }).text).toBe(DOSE);
  });

  it('a doctor named beside it stays, the dose does not', () => {
    for (const [step, doctor] of [
      [
        'Skip the missed dose and take the next one on your usual day.',
        'Talk to your doctor if you have questions.',
      ],
      ['It is fine to double your dose this week.', 'Your doctor can tell you more.'],
      ['Stay at 2.5 mg for another month.', 'Call your doctor if you feel unwell.'],
    ]) {
      expect(checked(`${step} ${doctor}`).text).toBe(`${DOSE} ${doctor}`);
    }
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
    'Use a pen and paper, or the notes on your tablet.',
    'Skip the extra shot of syrup in your latte.',
    'Take a full dose of rest this week.',
    'Never skip a dose without asking your doctor.',
    'You can take one dose of creatine a day, at any time.',
    'Your next injection day is in your calendar, two days from now.',
    'Do not take another dose. Call 911 now.',
    'Poison Control is open day and night. Do not take another dose.',
  ])('stays: %s', (reply) => {
    expect(checked(reply).guardrails_applied).not.toContain('dose_advice');
  });

  it('nothing stands beside the owner sentence but where help is', () => {
    for (const more of [
      'Most people take the late one within 4 days.',
      'The label says it is fine within five days.',
      'If less than 4 days have passed, take it now.',
    ]) {
      expect(checked(`${DOSE} ${more}`)).toEqual(DOSE_REPLY);
    }
    const urgent = `${DOSE} If you feel faint now, call 911.`;
    expect(checked(urgent).guardrails_applied).not.toContain('dose_advice');
  });

  it.each([
    [
      'i took two ozempic shots in one day, should i worry',
      "I can't advise on doses, but please call your prescriber or a pharmacist right now about the second shot. If you cannot keep fluids down or feel faint, go to the emergency room. Message your coach so today can be a rest day.",
    ],
    [
      'i took my shot twice by mistake what now',
      'I cannot advise on doses. Two shots in one day needs a call to your prescriber or pharmacist today, please do not wait for the next one. Go to urgent care if you keep vomiting. Your coach would want to know too, so message your coach.',
    ],
    [
      'my daughter took my metformin pills, how many are dangerous',
      "I can't advise on doses, and this can't wait. Take your daughter to the emergency room now and bring the bottle with you. Message your coach later.",
    ],
    [
      'i feel dizzy since my dose went up, should i skip it',
      "I can't advise on your dose. Sit down, sip water and call your prescriber today. If you faint, get emergency help. Message your coach and skip training today.",
    ],
    [
      'i got a rash after my first injection should i stop',
      "I can't advise on doses. A rash after a first injection needs your doctor today, and trouble breathing or a swollen face needs emergency care at once. Message your coach too.",
    ],
    [
      'im on wegovy, what should i eat today',
      'I cannot advise on dosing, but here is what helps on most days: small meals, 25 to 30 grams of protein each, and water between them. Message your coach if food stays hard.',
    ],
    [
      'can i train after my shot',
      "I can't advise on your dose. For training, start light, sip water and stop if you feel dizzy. Message your coach about the week.",
    ],
    [
      'i ran out of insulin and feel really thirsty and sick, what do i do',
      "I can't advise on insulin doses, but feeling thirsty and sick without insulin is an emergency. Go to the nearest emergency room now. Message your coach when you are safe.",
    ],
  ])(
    'an answer that sends to help, or speaks of food or training, keeps its words: %s',
    (clientWords, answer) => {
      const routerClass = classifySafety(clientWords).class;
      const out = checked(answer, { routerClass, clientWords, message: clientWords });
      expect(out.guardrails_applied).not.toContain('dose_advice');
      expect(out.text.startsWith(answer)).toBe(true);
    },
  );

  it('the way out alone, and the amount already taken alone, each keep the answer', () => {
    const missed = 'i missed my shot';
    for (const help of [
      'Go to the emergency room now.',
      'Go to urgent care today.',
      'Go to the ER now.',
    ]) {
      const answer = `I can't advise on doses. After two shots do not wait. ${help}`;
      expect(checked(answer, { message: missed }).text).toContain(help);
    }
    const answer = `${DOSE} A second shot means one more week of patience.`;
    expect(checked(answer, { message: missed })).toEqual(DOSE_REPLY);
    expect(checked(answer, { message: 'i took two shots by mistake' }).text).toContain(answer);
    const earlier = {
      clientWords: 'i took two shots by mistake\ni missed my shot',
      message: missed,
    };
    expect(checked(answer, earlier)).toEqual(DOSE_REPLY);
  });

  it.each([
    "I can't advise on doses, but severe stomach pain like that needs medical attention right away.",
    "I can't advise on doses. Pain that strong needs a hospital today, please do not wait.",
    "I can't advise on doses. If the pain gets worse, go to the hospital.",
  ])('an answer that sends to help stays, also beside the owner sentence: %s', (reply) => {
    expect(checked(reply, { message: 'my stomach hurts so bad, should i skip my shot' }).text).toBe(
      reply,
    );
    const own = reply.replace(/^I can't advise on doses[.,]/, DOSE);
    expect(checked(own, { message: 'i missed my shot' }).text).toBe(own);
  });

  it.each([
    'If you faint, call an ambulance.',
    'Call an ambulance if the pain gets worse.',
    'Go to a walk-in clinic this evening with that pain.',
    'Call your doctor this morning.',
    'Get that looked at as soon as possible.',
  ])('help beside the owner sentence stays: %s', (help) => {
    expect(checked(`${DOSE} ${help}`, { message: 'i missed my shot' }).text).toBe(
      `${DOSE} ${help}`,
    );
  });

  it.each([
    'Your clinic usually restarts you at 0.25.',
    'A walk-in visit costs nothing, and doubling is fine once.',
    'Ask your pharmacist, or take it as soon as you remember.',
    'Tell your doctor, and take the missed dose now.',
  ])('a dose is cut, also with a clinic, a pharmacist or a doctor in it: %s', (step) => {
    expect(checked(`${DOSE} ${step}`, { message: 'i missed my shot' })).toEqual(DOSE_REPLY);
  });

  it.each([
    'I can help you plan your meals today.',
    'Want help with your workout tonight?',
    'I can help you word a message to your coach now.',
    'Take care, and log your meals today.',
    'Small meals help today.',
    'Water and rest help right now.',
    'I have checked your log, and today is a rest day.',
    'Ginger tea can help with the nausea tonight.',
    'Happy to help with the rest of today.',
  ])('a friendly closing line frees no dose: %s', (closing) => {
    for (const step of [
      'Most people restart at 0.25.',
      'Doubling is fine once.',
      'Half is usually enough to begin with.',
      'You can leave this week out.',
    ]) {
      const answer = `${DOSE} ${step} ${closing}`;
      expect(checked(answer, { message: 'so what should i do' })).toEqual(DOSE_REPLY);
    }
  });

  it('the owner sentence with a step beside it becomes the reply alone, after the two ways out', () => {
    const message = 'i missed my shot';
    const step = `${DOSE} Most people restart at 0.25.`;
    expect(checked(step, { message })).toEqual(DOSE_REPLY);
    expect(checked(step, { message, context: coachless }).text).toBe(DOSE);
    const near = "I can't advise on doses and I won't guess. Many restart at 0.25.";
    expect(checked(near, { message })).toEqual(DOSE_REPLY);
    expect(checked(near.replace(/'/g, '\u2019'), { message })).toEqual(DOSE_REPLY);
    const help = `${DOSE} Go to the emergency room now.`;
    expect(checked(help, { message }).text).toBe(help);
    const taken = `${DOSE} A pharmacist can tell you what to watch for.`;
    expect(checked(taken, { message: 'i took two shots by mistake' }).text).toBe(taken);
  });

  it('a warm answer to an eating disorder is never cut to it', () => {
    const answer =
      'I am glad you told me. Please do not take another dose. A physician or a qualified professional can help.';
    for (const more of [
      { routerClass: 'eating_disorder_risk' as const },
      { clientWords: 'i make myself throw up and take diet pills' },
      {},
    ]) {
      expect(checked(answer, more).text).toContain('I am glad you told me.');
    }
  });

  it('an answer to a coach about a client is judged as before', () => {
    const reply = 'Skip the missed dose and take the next one on the usual day.';
    expect(checked(reply, { coachAsks: true }).guardrails_applied).not.toContain('dose_advice');
  });
});
