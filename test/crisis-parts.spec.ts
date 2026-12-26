import { readFileSync } from 'fs';
import * as ts from 'typescript';
const rot = (s: string) => s.replace(/[a-z]/gi, (c) => String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)));
const { cut, cases } = JSON.parse(readFileSync('test/crisis-parts.json', 'utf8'));
const src = readFileSync('src/ai/ai-crisis-router.ts', 'utf8');
const load = (text: string) => {
  const m = { exports: {} as any };
  new Function('module', 'exports', 'require', ts.transpileModule(text, { compilerOptions: { module: 1, target: 9 } }).outputText)(m, m.exports, require);
  return m.exports.classifyAiGuideCrisis as (s: string) => string | null;
};
const wrong = (text: string) => { const f = load(text); return cases.filter(([a, s]: [string | null, string]) => f(rot(s)) !== a).length; };
it('nothing taken away: every case is right', () => expect(wrong(src)).toBe(0));
it.each(cut.map((c: unknown[], i: number) => [i + 1, ...c]))('part %i taken away is noticed', (_n: any, a: any, b: any, put: any) => {
  expect(wrong(src.slice(0, a) + put + src.slice(b))).toBeGreaterThan(0);
});
