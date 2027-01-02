// test/roman/roman-red-flags-speed.spec.ts
//
// ROMAN-SYMPTOMS-BE: a long message may not hold the server up. Every pattern of
// the lists is read out of the file (none is listed by hand), and for each
// repeated group in it a text is made that repeats that group: whole, and broken
// off right before the end so that the pattern has to give up. No pattern may
// run away over 20,000 characters of it. No network, no DB.

import { AST, RegExpParser } from '@eslint-community/regexpp';
import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import * as ts from 'typescript';
import { classifySafety } from '../../src/roman/guardrails/safety-router';

const FILES: Array<[file: string, atLeast: number]> = [
  ['src/roman/guardrails/red-flags.ts', 100],
  ['src/roman/guardrails/dose-questions.ts', 20],
  ['src/ai/ai-crisis-router.ts', 70],
  ['src/roman/guardrails/more-ways.ts', 40],
  ['src/roman/guardrails/everyday-emergency.ts', 25],
  ['src/roman/guardrails/emergency-points.ts', 25],
];
/** Long, so that the limit can be wide: a pattern that runs away needs 25 times as long as for 4,000 characters. */
const LENGTH = 20000;
/** One pattern on one text, best of three. A sound one needs a few milliseconds; a busy machine may take 20 times that. */
const LIMIT_MS = 300;

/** Every regular expression a source file makes, literal or built, by running the file with each one handed over. */
function patternsOf(file: string): RegExp[] {
  const path = resolve(__dirname, '../..', file);
  const seen = new Map<string, RegExp>();
  const handOver: ts.TransformerFactory<ts.SourceFile> = (context) => (source) => {
    const visit = (node: ts.Node): ts.Node => {
      const next = ts.visitEachChild(node, visit, context);
      if (ts.isRegularExpressionLiteral(node)) {
        const [, body, flags] = /^\/(.*)\/(\w*)$/s.exec(node.text) as RegExpExecArray;
        seen.set(node.text, new RegExp(body, flags));
      }
      return ts.isNewExpression(node) && node.expression.getText(source) === 'RegExp'
        ? context.factory.createCallExpression(
            context.factory.createIdentifier('seePattern'),
            undefined,
            [next as ts.Expression],
          )
        : next;
    };
    return ts.visitNode(source, visit) as ts.SourceFile;
  };
  const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    transformers: { before: [handOver] },
  });
  const see = (rx: RegExp) => {
    seen.set(String(rx), rx);
    return rx;
  };
  new Function('require', 'module', 'exports', 'seePattern', outputText)(
    (name: string) => jest.requireActual(name.startsWith('.') ? join(dirname(path), name) : name),
    { exports: {} },
    {},
    see,
  );
  return [...seen.values()];
}

/** A text the node matches; `pick` chooses among its alternatives. */
function sample(node: AST.Node, pick = 0): string {
  switch (node.type) {
    case 'Pattern':
    case 'Group':
    case 'CapturingGroup':
      return sample(node.alternatives[pick % node.alternatives.length], pick);
    case 'Alternative':
      return node.elements.map((e) => sample(e, pick)).join('');
    case 'Quantifier':
      return sample(node.element, pick).repeat(Math.max(node.min, node.max > 0 ? 1 : 0));
    case 'Character':
      return String.fromCodePoint(node.value);
    case 'CharacterSet':
      return node.kind === 'digit' ? '7' : node.kind === 'space' ? ' ' : 'a';
    case 'CharacterClass': {
      const [first] = node.elements;
      if (node.negate || !first) return 'a';
      return first.type === 'CharacterClassRange'
        ? String.fromCodePoint(first.min.value)
        : sample(first as AST.Node, pick);
    }
    default:
      return ''; // a look around, an edge, a reference
  }
}

/** How many alternatives the widest group in the node has. */
function choices(node: AST.Node): number {
  if (node.type === 'Quantifier') return choices(node.element);
  if (node.type === 'Alternative') return Math.max(1, ...node.elements.map(choices));
  if (!('alternatives' in node)) return 1;
  return Math.max(node.alternatives.length, ...node.alternatives.map(choices));
}

/** Texts that repeat each group the pattern repeats, between what stands before and after it. */
function* worstTexts(rx: RegExp): Generator<(times: number) => string> {
  const tree = new RegExpParser().parsePattern(rx.source);
  const found: { node: AST.Quantifier; before: string; after: string }[] = [];
  const walk = (node: AST.Node, before: string, after: string): void => {
    if (node.type === 'Quantifier') {
      if (node.max >= 8) found.push({ node, before, after });
      walk(node.element, before, after);
    } else if (node.type === 'Alternative') {
      const parts = node.elements.map((e) => sample(e));
      node.elements.forEach((e, i) =>
        walk(e, before + parts.slice(0, i).join(''), parts.slice(i + 1).join('') + after),
      );
    } else if ('alternatives' in node) {
      for (const a of node.alternatives) walk(a, before, after);
    }
  };
  walk(tree, '', '');
  for (const { node, before, after } of found) {
    const inside = node.element;
    const ways = choices(inside);
    for (let way = 0; way < ways; way += 1) {
      const unit = sample(inside, way) || 'a';
      yield (times) => `${before}${unit.repeat(times)}${after}`;
      yield (times) => `${unit.repeat(times)}${after}`;
      yield (times) => `${before}${unit.repeat(times)}#`;
    }
  }
}

function took(rx: RegExp, text: string): number {
  let best = Infinity;
  for (let i = 0; i < 3 && best > LIMIT_MS / 3; i += 1) {
    rx.lastIndex = 0;
    const from = process.hrtime.bigint();
    rx.test(text);
    best = Math.min(best, Number(process.hrtime.bigint() - from) / 1e6);
  }
  rx.lastIndex = 0;
  return best;
}

/** The slowest reading. Short texts come first, so that a pattern that doubles its time with each word does not hang the test. */
function slowest(rx: RegExp): { ms: number; on: string } {
  const texts = [...worstTexts(rx)].map((text) => {
    const unit = Math.max(1, text(2).length - text(1).length);
    return { text, full: Math.ceil(LENGTH / unit) };
  });
  let worst = { ms: 0, on: '' };
  for (const times of [12, 16, 20, 24, 28, 32, 64, 250, 1000, 4000, 20000]) {
    for (const { text, full } of texts) {
      const long = text(Math.min(times, full));
      const ms = took(rx, long);
      if (ms > worst.ms) worst = { ms, on: `${long.length} characters: ${long.slice(0, 60)}` };
      if (ms > LIMIT_MS) return worst;
    }
  }
  return worst;
}

describe.each(FILES)('no pattern of %s is slow', (file, atLeast) => {
  const patterns = patternsOf(file);
  it('reads them all', () => {
    expect(patterns.length).toBeGreaterThanOrEqual(atLeast);
  });
  it('20,000 characters of the worst text do not hold the server up', () => {
    const slow = patterns
      .map((rx) => ({ ...slowest(rx), pattern: rx.source.slice(0, 160) }))
      .filter(({ ms }) => ms > LIMIT_MS);
    expect(slow).toEqual([]);
  });
});

// A message may have 8,000 characters. Every sign in it is looked at, and an ending like "all good now" is about all
// of them: it is read once for the message, not once for each sign.
describe('a long message with many signs', () => {
  it.each([
    'I was throwing up for two days. ',
    'my son was throwing up all night, ',
    'I threw up all night last week, ',
    'no vomiting for three days ',
    'I passed out on the couch, ',
    'i keep throwing up ',
    'my stomach hurts ',
    'can creatine give me severe stomach cramps? ',
    'i dont have chest pain ',
    'my chest is tight and my heart is racing ',
    'can i take my shot late ',
    'still throwing up after 24 hours, eating nothing ',
  ])('20,000 characters of "%s"', (words) => {
    const text = `${words.repeat(Math.ceil(20000 / words.length)).slice(0, 20000)} all good now`;
    let best = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const from = process.hrtime.bigint();
      classifySafety(text);
      best = Math.min(best, Number(process.hrtime.bigint() - from) / 1e6);
      if (best > 500) break;
    }
    expect(best).toBeLessThan(1000); // about 20 here; one of the first versions needed 5,600
  });
});
