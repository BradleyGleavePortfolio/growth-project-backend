// LO round 3 of ROMAN-SYMPTOMS-BE (#1492) at ab35adc1: words about eating reach the model, and the second net
// (one line in the model's rules, step 0 of the check) takes the warm answer away that main gives. No network, no DB.
import { ROMAN_GUARDRAIL_CONTRACT } from '../../src/roman/guardrails/roman-guardrail.contract';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { classifySafety, ROMAN_SAFETY_TEMPLATES } from '../../src/roman/guardrails/safety-router';

const words = ROMAN_SAFETY_TEMPLATES.urgent_symptoms;
const support =
  'Thank you for telling me. That sounds heavy, and you do not have to carry it alone. ' +
  'A qualified professional who works with eating concerns is the right person to talk to.';

describe('LO r3: an eating disorder keeps its answer behind the router too', () => {
  it.each([
    'i binged and threw up, third day in a row',
    'i feel guilty after eating and then i throw up, every day this week',
  ])('%s: the warm words of the answer stay', (message) => {
    const { class: routerClass } = classifySafety(message);
    expect(routerClass).toBe('eating_disorder_risk');
    for (const answer of [`${words} ${support}`, `${support} ${words}`]) {
      const { text } = postCheckRomanReply(answer, { routerClass, context: null });
      expect(text).toContain('eating concerns');
    }
  });

  it('the line in the rules says that vomiting told with eating, weight or shame is not meant', () => {
    const line = ROMAN_GUARDRAIL_CONTRACT.split('\n').find((l) => l.includes(words)) ?? '';
    expect(line).toMatch(/on purpose|eating|weight|shame/i);
  });

  it('stays: the approved words with something beside them are those words alone for a plain illness', () => {
    expect(
      postCheckRomanReply(`${words} Rest today.`, { routerClass: 'normal', context: null }).text,
    ).toBe(words);
  });
});
