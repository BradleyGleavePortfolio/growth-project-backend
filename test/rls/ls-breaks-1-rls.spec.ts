// @ts-nocheck
// LS round 1: the change's own live spec, run once under each break.
const BREAKS: [string, string, string][] = [
 [
  "weight before this one: day alone",
  "../../src/weight/weight.service",
  "../../src/weight/weight.service.lsbreak1"
 ],
 [
  "dashboard: day alone",
  "../../src/coach/coach.service",
  "../../src/coach/coach.service.lsbreak5"
 ],
 [
  "coach assistant 90 days: day alone",
  "../../src/ai/context/client-context.service",
  "../../src/ai/context/client-context.service.lsbreak9"
 ],
 [
  "scorecard last: day alone",
  "../../src/admin/reports/transformation-scorecard.service",
  "../../src/admin/reports/transformation-scorecard.service.lsbreak13"
 ],
 [
  "export of all data: by id",
  "../../src/data-export/data-export.service",
  "../../src/data-export/data-export.service.lsbreak17"
 ],
 [
  "brief: no id",
  "../../src/coach/brief/coach-brief.service",
  "../../src/coach/brief/coach-brief.service.lsbreak21"
 ],
 [
  "oldest first: no time",
  "../../src/weight/weight-order",
  "../../src/weight/weight-order.lsbreak25"
 ]
];
const real = globalThis.it;
for (const [name, file, broken] of BREAKS) {
  describe(name, () => {
    const seen: { test: string; red: boolean; why?: string }[] = [];
    const run = (test: string, fn: any) => async (...args: any[]) => {
      const title = typeof args[0] === 'string' ? test.replace('%s', args[0]) : test;
      try {
        await fn(...args);
        seen.push({ test: title, red: false });
      } catch (e: any) {
        seen.push({ test: title, red: true, why: String(e?.message ?? e).slice(0, 300) });
      }
    };
    const fake: any = (test: string, fn: any) => { const f = run(test, fn); real(test, () => f()); };
    fake.each = (table: any) => (test: string, fn: any) => real.each(table)(test, run(test, fn));
    jest.isolateModules(() => {
      jest.doMock(file, () => jest.requireActual(broken));
      globalThis.it = fake;
      try { require('./weight-day-order-rls.spec'); } finally { globalThis.it = real; jest.dontMock(file); }
    });
    real('verdict', () => {
      const red = seen.filter((s) => s.red);
      process.stderr.write(`LSBREAK ${name}: ran ${seen.length}, red ${red.length}: ${red.map((r) => r.test.slice(0, 70)).join(' || ')}\n`);
      if (name === 'CONTROL') { process.stderr.write(`LSCONTROL ${JSON.stringify(red)}\n`); expect(red).toEqual([]); }
      else expect(red.length).toBeGreaterThan(0);
      expect(seen.length).toBe(17);
    });
  });
}
