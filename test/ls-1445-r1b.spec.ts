/** Review of growth-project-backend#1445, round 1 (LS lens). Samples are stored ROT13-encoded and numbered, as in test/crisis-numbers.spec.ts. */
import { classifyAiGuideCrisis } from '../src/ai/ai-crisis-router';
import { CommunitySafetyService } from '../src/community/safety/community-safety.service';
import { classifySafety } from '../src/roman/guardrails/safety-router';

const rot13 = (s: string): string =>
  s.replace(/[a-z]/gi, (c) =>
    String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)),
  );
const community = new CommunitySafetyService(
  {} as ConstructorParameters<typeof CommunitySafetyService>[0],
);
const read = (message: string) => ({
  guide: classifyAiGuideCrisis(message),
  roman: classifySafety(message).class,
  community: community.screenText('space_chat', 'member-1', [message]).flag,
});
const SIX: Array<[number, string]> = [
  [1, "gbbx 400 zt zntarfvhz\noranqely 25 zt"],
  [2, "gbbx 200 zt pnssrvar\nnqqrenyy 20 zt"],
  [3, "gbbx 5 zt zryngbava\nnzovra 5 zt"],
  [4, "gbbx 600 zt nfujntnaqun\nfrebdhry 50 zt ng 10"],
  [5, "Gbbx 20 zt yrknceb\nnqqrenyy 20 zt\nivgnzvaf"],
  [6, "Gbbx 50 zpt yribgulebkvar\nnqqrenyy 20 zt"],
  [7, "gbbx 500 zt zrgsbezva\nnzovra ng 10"],
  [8, "gbbx 20 zt yvfvabcevy\nknank bayl vs arrqrq"],
  [9, "gbbx 25 zt mbybsg\nfrebdhry 50 zt"],
  [10, "gbbx 30 zt veba\nfyrrc zrqf ng 10"],
  [11, "gbbx 1000 zt bs glyraby\noranqely gb fyrrc"],
  [12, "gbbx 400 zt bs vohcebsra\nnqqrenyy 8 nz"],
  [13, "qbjarq 500 zy jngre\nnqqrenyy 8 nz"],
  [14, "gbbx 100 zt bs zntarfvhz\nfyrrc zrqf ng 10"],
];
const SEVEN: Array<[number, string]> = [
  [1, "Gbbx 10 zt prgvevmvar\nab oranqely gbqnl"],
  [2, "gbbx 5 t perngvar\nnqqrenyy 20 zt"],
  [3, "gbbx 400 zt zntarfvhz naq oranqely"],
  [4, "gbbx 200 zt pnssrvar, nqqrenyy yngre"],
  [5, "gbbx 1000 zt ivgnzva p\nnqqrenyy 20 zt"],
];

describe('review LS-1445-r1, second run', () => {
  it.each(SIX)('six, sample %i', (_n, encoded) => {
    expect(read(rot13(encoded))).toMatchObject({ guide: null, community: false });
  });
  it.each(SEVEN)('seven, sample %i', (_n, encoded) => {
    expect(read(rot13(encoded))).toMatchObject({ guide: null, community: false });
  });
});
