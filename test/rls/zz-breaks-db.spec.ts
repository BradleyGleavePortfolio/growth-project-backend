const V = 'src/workout-builder/plan-days.service.ts';
const D = 'src/workout-builder/plan-days.dto.ts';
const S = ['test/rls/plan-days-save-be.spec.ts'];
const WRONG = 'every request outside them is 400';
const MANY = 'goes on to the days';
const cases = [
  ['damaged stays', V, '!d.snapshot || !readable) continue', '!d.snapshot) continue', S, MANY],
];
it('undone once each', () => {
  require('../breaks.js')(cases, 'jest.rls.config.js');
}, 1_500_000);
