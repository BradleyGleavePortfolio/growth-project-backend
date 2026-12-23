// @ts-nocheck
// Review scratch (LO round 5): the same words on the Postgres editions production may run. Never merge.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { wordRoot, KEPT_AS_WRITTEN } from '../../src/food/food-word-root';
jest.setTimeout(900_000);
const R = join(__dirname, '..', '..');
const lines = (p) => gunzipSync(readFileSync(join(R, p))).toString().split('\n').slice(1).filter(Boolean).map((l) => JSON.parse(l));
const kept = (w) => KEPT_AS_WRITTEN.some((k) => (k.ending ? w.endsWith(k.word) : w === k.word));
const words = new Set(
  [...lines('prisma/data/usda-foods.jsonl.gz'), ...lines('test/fixtures/brand-foods-search/list-rows.jsonl.gz'), ...lines('test/fixtures/lo5/usda-cut.jsonl.gz')]
    .flatMap((r) => `${r.name} ${r.brand ?? ''}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
);
const real = [...words];
for (const w of real) for (const e of ['ed', 'ing', 's', 'es', 'ies', 'ly', 'er', 'ful', 'ness', 'ation', 'ogist', 'ied', 'eed']) words.add(w + e);
it('editions', async () => {
  mkdirSync('/tmp/rls-suites', { recursive: true });
  const out = '/tmp/rls-suites/lo5-versions.txt';
  writeFileSync(out, '');
  for (const v of ['15', '17', '18']) {
    spawnSync('docker', ['run', '-d', '--name', `lo5pg${v}`, '-e', 'POSTGRES_PASSWORD=postgres', '-p', `54${v}:5432`, `postgres:${v}`], { encoding: 'utf8', timeout: 240000 });
    for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', `lo5pg${v}`, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0) break; await new Promise((r) => setTimeout(r, 1000)); }
    const prisma = new PrismaClient({ datasources: { db: { url: `postgresql://postgres:postgres@127.0.0.1:54${v}/postgres` } } });
    const [{ v: version }] = await prisma.$queryRaw`SELECT version() AS v`;
    for (const [name, list] of [['words of the lists', real], ['with endings', [...words]]]) {
      const differ = []; let compared = 0;
      for (let i = 0; i < list.length; i += 20000) {
        const rows = await prisma.$queryRaw`SELECT w, tsvector_to_array(to_tsvector('english', w)) AS r FROM unnest(${list.slice(i, i + 20000)}::text[]) w`;
        for (const { w, r } of rows) if (r.length === 1) { compared++; if (!kept(w) && wordRoot(w) !== r[0]) differ.push(`${w}: ${wordRoot(w)}, not ${r[0]}`); }
      }
      appendFileSync(out, `LO5V ${version.slice(0, 20)} | ${name}: ${list.length} words, ${compared} compared, ${differ.length} differ | ${differ.slice(0, 60).join('; ')}\n`);
    }
    await prisma.$disconnect();
    spawnSync('docker', ['rm', '-f', `lo5pg${v}`]);
  }
  expect(readFileSync(out, 'utf8').split('\n').length).toBe(7);
});
