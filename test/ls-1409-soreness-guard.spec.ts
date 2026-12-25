// LS lens, round 1 of #1409. The guard at the end of soreness-unasked.spec.ts must turn red for a new file
// that reads whole check-ins, also in the form the repo's formatter gives a call with a .catch behind it.
// The guard's own code runs here, with one made-up file more in src.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

const NEW_FILE = 'check-ins/ls-new-reader.ts';

/** The names of the guard's checks that turn red when `text` stands in src as one more file. */
function redWith(text: string | null): string[] {
  const spec = fs.readFileSync(path.join(__dirname, 'soreness-unasked.spec.ts'), 'utf8');
  const guard = spec.slice(spec.indexOf("describe('a new reader has to decide'"));
  const code = ts.transpileModule(guard, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const red: string[] = [];
  const scope: Record<string, unknown> = {
    ts,
    ...{ join: path.join, relative: path.relative, sep: path.sep, __dirname, expect },
    readdirSync: (dir: string) => [
      ...fs.readdirSync(dir, { recursive: true }),
      ...(text === null ? [] : [NEW_FILE]),
    ],
    readFileSync: (file: string) =>
      file.endsWith(path.normalize(NEW_FILE)) ? text : fs.readFileSync(file, 'utf8'),
    describe: (_name: string, body: () => void) => body(),
    it: (name: string, body: () => void) => {
      try {
        body();
      } catch {
        red.push(name);
      }
    },
  };
  new Function(...Object.keys(scope), code)(...Object.values(scope));
  return red;
}

const WHOLE = ['whole check-in rows, soreness among them, are read only in these places'];

it('nothing new: green', () => {
  expect(redWith(null)).toEqual([]);
});

it('a new whole read on one line turns it red', () => {
  expect(
    redWith('export const all = (p: any) => p.checkIn.findMany({ where: { user_id: "a" } });\n'),
  ).toEqual(WHOLE);
});

it('the same read with a .catch, as the formatter writes it, turns it red', () => {
  expect(
    redWith(`export const all = (p: any) =>
  p.checkIn
    .findMany({ where: { user_id: 'a' }, orderBy: { date: 'desc' }, take: 7 })
    .catch(() => []);
`),
  ).toEqual(WHOLE);
});
