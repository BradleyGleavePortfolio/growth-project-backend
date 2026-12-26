/* Seat LS: each part of the change undone alone, against the builder's own cases. Throwaway, never merged. */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

jest.setTimeout(240000);
const ROUTER = join(__dirname, '../src/ai/ai-crisis-router.ts');
const source = readFileSync(ROUTER, 'utf8');
const cases = readFileSync(join(__dirname, 'crisis-numbers.spec.ts'), 'utf8');
const js = (text: string) =>
  ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
const load = (text: string) => {
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', js(text))(module, module.exports, require);
  return module.exports;
};
/** The builder's file run against a router; the names of its red cases. */
function redCases(router: string): { ran: number; red: string[] } {
  let ran = 0;
  const red: string[] = [];
  let at = '';
  const each = (run: (name: string, f: () => void) => void) => (table: unknown[]) => (title: string, f: (...a: unknown[]) => void) =>
    table.forEach((row, i) => {
      const args = Array.isArray(row) ? row : [row];
      run(`${title} [${i}] ${args.length > 1 ? String(args[args.length - 2]) : ''}`, () => f(...args));
    });
  const describeStub = Object.assign((name: string, f: () => void) => { at = name; f(); }, {
    each: each((name, f) => { at = name; f(); }),
  });
  const one = (name: string, f: () => void) => {
    ran++;
    try { f(); } catch { red.push(`${at} / ${name}`); }
  };
  const itStub = Object.assign(one, { each: each(one) });
  jest.isolateModules(() => {
    jest.doMock('../src/ai/ai-crisis-router', () => load(router));
    new Function('module', 'exports', 'require', 'describe', 'it', 'expect', js(cases))(
      { exports: {} }, {}, require, describeStub, itStub, expect,
    );
    jest.dontMock('../src/ai/ai-crisis-router');
  });
  return { ran, red };
}
/** Replaces the nth place (1-based) of `from`; the place must be there. */
const swap = (from: string, to: string, nth = 1) => {
  const parts = source.split(from);
  if (parts.length <= nth) throw new Error(`no place ${nth} of ${from}`);
  return parts.slice(0, nth).join(from) + to + parts.slice(nth).join(from);
};
const OLD = '[5-9]|[1-9]\\\\d+';
const PARTS: Array<[string, () => string]> = [
  ['01 separator, first of three', () => swap("(?:[, .]\\\\d{3})+'", "(?:[ .]\\\\d{3})+'")],
  ['02 separator, second of three', () => swap("(?:[, .]\\\\d{3})+'", "(?:[,.]\\\\d{3})+'")],
  ['03 separator, third of three', () => swap("(?:[, .]\\\\d{3})+'", "(?:[, ]\\\\d{3})+'")],
  ['04 more than one group', () => swap("(?:[, .]\\\\d{3})+'", "(?:[, .]\\\\d{3})'")],
  ['05 the count in the list of pills', () => swap('(${COUNT}|a bunch of', `(${OLD}|a bunch of`)],
  ['06 the count in the list of names', () => swap('a handful of|${COUNT}|', `a handful of|${OLD}|`)],
  ['07 the count in the wish', () => swap("    COUNT +\n", `    '([5-9]|[1-9]\\\\d+)' +\n`)],
  ['08 the word in the first list', () => swap('${WORD}(', '(\\\\w+ )?(', 1)],
  ['09 the word in the list of pills', () => swap('${WORD}(', '(\\\\w+ )?(', 2)],
  ['10 the word in the list of names', () => swap('${WORD}(', '(\\\\w+ )?(', 3)],
  ['11 the word in the wish', () => swap("    WORD +\n", "    '(\\\\w+ )?' +\n")],
  ['12 the everyday dose as a whole', () => swap('(?!${EVERYDAY_DOSE})', '')],
  ['13 the everyday dose, first half', () => swap('(?:mg|milligrams?)\\\\b|', '(?:zz)\\\\b|')],
  ['14 the everyday dose, short unit', () => swap('(?:mg|milligrams?)', '(?:milligrams?)')],
  ['15 the everyday dose, long unit', () => swap('(?:mg|milligrams?)\\\\b|', '(?:mg)\\\\b|')],
  ['16 the everyday dose, its limit', () => swap('\\\\b[1-4][, .]', '\\\\b[1-9][, .]')],
  ['17 the second half, iu', () => swap('|iu|units?)', '|units?)')],
  ['18 the second half, units', () => swap('|iu|units?)', '|iu)')],
  ['19 the second half, mcg', () => swap('(?:mcg|micrograms?', '(?:micrograms?')],
  ['20 the second half, micrograms', () => swap('(?:mcg|micrograms?', '(?:mcg')],
  ['21 the second half, what follows', () => swap(' (?:pills|tablets|capsules)\\\\b)', '\\\\b)')],
];

it('the file as it stands: every case of the builder is green', () => {
  const { ran, red } = redCases(source);
  console.log(`CASES ${ran} red ${red.length}`);
  expect(ran).toBeGreaterThan(250);
  expect(red).toEqual([]);
});
it.each(PARTS)('undone alone: %s', (name, broken) => {
  const text = broken();
  expect(text).not.toBe(source);
  const { red } = redCases(text);
  console.log(`PART ${name}: ${red.length} red, first: ${red[0]}`);
  expect(red.length).toBeGreaterThan(0);
});
