// @ts-nocheck
/** Only the cases whose name fits are run. */
export function only(fits: RegExp): void {
  const real = global.it;
  const pick = (name: string) => (fits.test(name) ? real : real.skip);
  const mine = (name: string, fn: jest.ProvidesCallback, ms?: number) => pick(name)(name, fn, ms);
  mine.each =
    (table: never) =>
    (name: string, fn: never) =>
      pick(name).each(table)(name, fn);
  Object.assign(global, { it: mine });
}
