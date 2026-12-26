// @ts-nocheck
// LS round 1: the change's own live spec, run once under each break.
const BREAKS: [string, string, string][] = [
 [
  "coach list: day alone",
  "../../src/coach/coach.service",
  "../../src/coach/coach.service.lsbreak2"
 ],
 [
  "alerts: every weigh-in counts",
  "../../src/coach/coach.service",
  "../../src/coach/coach.service.lsbreak6"
 ],
 [
  "Roman trend: day alone",
  "../../src/roman/context/roman-client-context.service",
  "../../src/roman/context/roman-client-context.service.lsbreak10"
 ],
 [
  "digest week: day alone",
  "../../src/notifications/digest.service",
  "../../src/notifications/digest.service.lsbreak14"
 ],
 [
  "export of the account: none",
  "../../src/users/account.service",
  "../../src/users/account.service.lsbreak18"
 ],
 [
  "brief: a day to come counts",
  "../../src/coach/brief/coach-brief.service",
  "../../src/coach/brief/coach-brief.service.lsbreak22"
 ],
 [
  "oldest first: no id",
  "../../src/weight/weight-order",
  "../../src/weight/weight-order.lsbreak26"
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
