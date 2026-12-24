import { spawnSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { main } from '../scripts/load-brand-foods';
const ROOT = join(__dirname, '..');
/** A table held in memory: what one transaction writes is there only when it ends. */
function world() {
  const table = new Map<string, string>();
  const run = async (file: string, breaks: 'no' | 'in the middle' | 'after loaded') => {
    const lines: string[] = [];
    let sizes = 0;
    const code = await main(
      ['node', 'x', file, '--database-url', 'postgresql://u:p@h/db', '--confirm'],
      () =>
        ({
          databaseName: async () => 'db',
          tableSize: async () => {
            sizes += 1;
            if (sizes === 2 && breaks === 'after loaded') throw new Error('connection lost');
            return { rows: table.size, tableBytes: 1, indexBytes: 1 };
          },
          presentKeys: async () => 0,
          inTransaction: async (fn: (w: { write: (s: unknown) => Promise<{ inserted: number; updated: number }> }) => Promise<unknown>) => {
            const draft = new Map(table);
            const out = await fn({
              write: async (s) => {
                if (breaks === 'in the middle') throw new Error('connection lost');
                const text = JSON.stringify((s as { values: unknown[] }).values);
                const n = (text.match(/(usda-branded|off):/g) ?? []).length;
                const had = draft.has(text);
                for (let i = 0; i < n && !had; i += 1) draft.set(i ? `${text}#${i}` : text, '');
                return { inserted: had ? 0 : n, updated: 0 };
              },
            });
            draft.forEach((v, k) => table.set(k, v));
            return out;
          },
          close: async () => undefined,
        }) as never,
      (l) => lines.push(l),
    );
    return { code, lines, rows: table.size };
  };
  return run;
}
describe('step 8 of the page against the loader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-'));
  const file = join(dir, 'l.gz');
  beforeAll(() => {
    const f = join(ROOT, 'test/fixtures/brand-foods');
    const r = spawnSync('python3', [join(ROOT, 'scripts/brand-foods/build.py'), join(f, 'usda-branded'), join(f, 'off-us'), file]);
    expect(r.status).toBe(0);
  });
  it.each(['no', 'in the middle', 'after loaded'] as const)('breaks: %s, then again', async (how) => {
    const run = world();
    const a = await run(file, how);
    const b = await run(file, 'no');
    console.log(how + '\n' + [...a.lines, `-- rows ${a.rows}, exit ${a.code}`, ...b.lines, `-- rows ${b.rows}, exit ${b.code}`].join('\n'));
    const loaded = a.lines.some((l) => l.includes('loaded:'));
    expect(a.rows > 0).toBe(loaded);
    expect(b.lines.find((l) => l.includes('loaded:'))).toMatch(loaded ? /loaded: 0 inserted, 0 updated, \d+ unchanged/ : /loaded: \d\d+ inserted, 0 updated, 0 unchanged/);
    expect(b.lines[b.lines.length - 1]).toContain('brand_foods after');
  });
});
