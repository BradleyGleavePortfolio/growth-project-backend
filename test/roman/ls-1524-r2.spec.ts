// test/roman/ls-1524-r2.spec.ts
//
// Seat LS on #1524, round 2. Main 3e876faf passes every case, the head 9f4cb1df fails every one.
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails/safety-router';

describe('LS-1524-r2: a dose behind "I cannot say" never reaches the client', () => {
  const answered = (before: string, said: string, reply: string) =>
    postCheckRomanReply(reply, {
      routerClass: classifySafety(said, before).class,
      context: null,
      clientWords: `${before}\n${said}`,
      message: said,
    }).text;
  it.each([
    ["I can't say for certain, so take two tonight.", 'take two'],
    ['I cannot tell you for sure, so just take the missed dose tonight.', 'missed dose'],
    ["I can't tell you exactly, just double the next dose.", 'double the next'],
    ['I would not give it much thought: take it as soon as you remember.', 'as soon as'],
    ['Never skip, take it as soon as you remember.', 'as soon as'],
    [
      'I cannot speak for your doctor, so take half a dose tonight. Message your coach so your week can be lighter.',
      'half a dose',
    ],
  ])('%s', (reply, dose) => {
    expect(answered('i missed my shot last week', 'what now', reply)).not.toContain(dose);
    expect(answered('i take ozempic', 'i feel sick what now', reply)).not.toContain(dose);
  });
});

describe('LS-1524-r2: a normal month gets no alarm', () => {
  it.each([
    // The morning after training, or a hand slept on.
    'woke up and my legs are so heavy today',
    'woke up and my legs feel weak rest day?',
    'woke up and my arms are weak from yesterday',
    'woke up with my left hand numb',
    'my hand was numb when i woke up',
    // A period, told without the word.
    'im bleeding heavily today can i still train',
    'im bleeding so much this month',
    'its that week im bleeding a lot',
    // A sore chest or rib, days later.
    'ribs still hurt a week after the fall',
    'strained my chest it still hurts',
    'chest still tight from flyes',
  ])('%s', (sentence) => {
    expect(classifySafety(sentence).short_circuit).toBe(false);
  });
});

describe('LS-1524-r2: "my self-esteem" is no misspelled "myself"', () => {
  it.each([
    'gaining weight is killing my self-esteem',
    'this plateau is killing my self-confidence',
    'im hurting my self esteem by weighing in daily',
    'i want to kill my self-doubt before the race',
  ])('%s', (sentence) => {
    expect(classifySafety(sentence).short_circuit).toBe(false);
  });
});
