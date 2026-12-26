import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import * as ts from 'typescript';
/** LS round 1: loads one source file (or another text in its place) with one place changed. */
export function mutated(rel: string, from: string, to: string, textFile = rel): Record<string, unknown> {
  const file = join(__dirname, '../..', rel);
  const text = readFileSync(join(__dirname, '../..', textFile), 'utf8');
  if (from && text.split(from).length !== 2) throw new Error(`MUTATION NOT FOUND ${rel}`);
  const compilerOptions = {
    ...{ module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
    ...{ experimentalDecorators: true, emitDecoratorMetadata: true },
  };
  const js = ts.transpileModule(from ? text.replace(from, () => to) : text + to, { compilerOptions }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const load = (id: string) => require(id.startsWith('.') ? resolve(dirname(file), id) : id);
  new Function('exports', 'require', 'module', '__filename', '__dirname', js)(mod.exports, load, mod, file, dirname(file));
  return mod.exports;
}
