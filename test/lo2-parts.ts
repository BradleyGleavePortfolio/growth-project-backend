/** Seat LO, round 2: the router with one part undone, by number. */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

const PARTS: Array<[string, string]> = [["",""],["JHtUSE9VU0FORFN9XFx3KiApP2A=","JHtUSE9VU0FORFN9ICk/YA=="],["Y29uc3QgVEhPVVNBTkRTID0gJ1sxLTldXFxkKig/Oig/OiwgP3w=","Y29uc3QgVEhPVVNBTkRTID0gJ1sxLTldXFxkKig/Oig/Oix8"],["KD8hKD88PSwgP1xcZHszfSA/XFx3KykgJHtTVFJPTkd9KQ==",""],["KD88PSwgP1xcZHszfSA/XFx3KykgJHtTVFJPTkd9","ICR7U1RST05HfQ=="],["KD86bWdzP3xtaWxsaWdyYW1zPylcXGIoPyE=","KD86bWd8bWlsbGlncmFtcz8pXFxiKD8h"],["YCg/PD1cXGJbMS00XQ==","YCg/PD1bMS00XQ=="],["ICAnKD88PVxcZCAoPzoyMDB8MjIwfDI1MHwzMDB8MzI1fDM3NXw0MDB8NTAwfDYwMHw2NTB8ODAwKSkoPz0gKD86dHlsZW5vbHxhY2V0YW1pbm9waGVufHBhcmFjZXRhbW9sfGFkdmlsfG1vdHJpbnxpYnVwcm9mZW58YWxldmV8bmFwcm94ZW58YXNwaXJpbnxleGNlZHJpbilzP1xcYiknLAo=",""],["ODAwKSkoPz0gKD86dHlsZW5vbHxhY2V0YW1pbm9waGVufHBhcmFjZXRhbW9sfGFkdmlsfG1vdHJpbnxpYnVwcm9mZW58YWxldmV8bmFwcm94ZW58YXNwaXJpbnxleGNlZHJpbilzP1xcYikn","ODAwKSkn"],["ezEsNn0nOw==","Kyc7"]];
export function load(part: number): Record<string, unknown> {
  const text = (s: string) => Buffer.from(s, 'base64').toString();
  const [from, to] = PARTS[part].map(text);
  const source = readFileSync(join(__dirname, '../src/ai/ai-crisis-router.ts'), 'utf8');
  if (part && source.split(from).length !== 2) throw new Error('the part is not there once');
  const js = ts.transpileModule(part ? source.split(from).join(to) : source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const out: Record<string, unknown> = {};
  new Function('exports', js)(out);
  return out;
}
