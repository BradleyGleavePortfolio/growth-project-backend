const L = 'src/workout-builder/plan-day-later.ts';
const V = 'src/workout-builder/plan-days.service.ts';
const [A, T] = [['test/plan-day-later.spec.ts'], ['test/plan-days-tell-be.spec.ts']];
const cases = [
  ['behind its own neighbour', L, 'if (own) return placed.indexOf(own.row);', '', A],
];
it('undone once each', () => {
  require('./breaks.js')(cases, 'jest.config.js');
}, 1_500_000);
