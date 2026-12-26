// @ts-nocheck
/** Review help: load one source file with one condition undone; everything that imports it gets that copy. */
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import * as ts from 'typescript';

export function undone(file: string, from: string, to: string): void {
  const abs = resolve(__dirname, '../..', file);
  const src = readFileSync(abs, 'utf8');
  if (src.split(from).length !== 2) throw new Error(`the place to undo is there ${src.split(from).length - 1} times: ${file}`);
  const js = ts.transpileModule(src.replace(from, () => to), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2021,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
    },
  }).outputText;
  let m: { exports: Record<string, unknown> } | undefined;
  jest.doMock(abs, () => {
    if (m) return m.exports;
    m = { exports: {} };
    const req = (id: string) => (id.startsWith('.') ? require(resolve(dirname(abs), id)) : require(id));
    new Function('module', 'exports', 'require', '__filename', '__dirname', js)(m, m.exports, req, abs, dirname(abs));
    return m.exports;
  });
}
