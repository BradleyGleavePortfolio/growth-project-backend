// PROGRAM-WORDS-LIVE: the words file and the refusals of scripts/swap-program-words.ts. What it writes is proved on a
// real database in test/rls/program-words-swap-rls.spec.ts.
import { createHash } from 'crypto';
import { runCli, swapProgramWords, swapTable } from '../scripts/swap-program-words';
import {
  materialiseClientPlans,
  parseFixture,
  type ParsedFixture,
} from '../src/onboarding/consultation-programs';
import type { ProgramSelection } from '../src/onboarding/program-rules';
import { FIXTURE, OLD_FIXTURE, WORDS, words } from './utils/program-words-v1';

const fx = parseFixture(FIXTURE);
const old = parseFixture(OLD_FIXTURE);
const table = swapTable(words, fx);

type Pick4 = Pick<ProgramSelection, 'selected_days' | 'equipment_variant' | 'overlay'>;
/** Every note a client's copy can hold. */
const clientNotes = (from: ParsedFixture) =>
  from.programs.flatMap((p) =>
    p.frequency_variants.flatMap((v) =>
      (['gym', 'home-dumbbells', 'supported-unloaded'] as const).flatMap((equipment_variant) =>
        ([null, 'extra-care'] as const).flatMap((overlay) => {
          if (overlay && v.additional_plans.length > 0) return [];
          const how: Pick4 = { selected_days: v.days_per_week, equipment_variant, overlay };
          const key = p.fixture_key as ProgramSelection['program_key'];
          return materialiseClientPlans(p.plans, key, how, from.materialisation).flatMap((plan) =>
            plan.exercises.map((e) => e.notes ?? ''),
          );
        }),
      ),
    ),
  );

describe('seed/clinic-programs.words.json', () => {
  it('is the whole difference between the two files: the old one comes back to the byte', () => {
    expect(createHash('sha256').update(OLD_FIXTURE).digest('hex')).toBe(words.from.sha256);
    expect(old.fixture_version).toBe(words.from.fixture_version);
  });

  it('can be taken back: no text stands twice, and no new one is an old one', () => {
    const news = [...table.values()];
    expect(new Set(news).size).toBe(table.size);
    expect(news.filter((text) => table.has(text))).toEqual([]);
  });

  it('turns every note a client can have, with the extra-care words too, into the one of today', () => {
    const before = clientNotes(old);
    expect(before.some((n) => n.includes('Extra-care: '))).toBe(true);
    expect(before.map((n) => table.get(n) ?? n)).toEqual(clientNotes(fx));
  });
});

describe('the swap refuses', () => {
  const never = { $transaction: jest.fn(), $disconnect: jest.fn(async () => undefined) };
  const files = { fixture: FIXTURE, words: WORDS };
  afterEach(() => expect(never.$transaction).not.toHaveBeenCalled());

  it('production without the exact approval, for a look and an undo too', async () => {
    for (const how of [
      { undo: false, apply: false },
      { undo: false, apply: true },
      { undo: true, apply: true },
    ]) {
      for (const CLINIC_PROGRAMS_SEED_APPROVED of [
        undefined,
        `${words.from.fixture_version}:${words.from.sha256}`,
      ]) {
        const env = { CLINIC_SEED_TARGET: 'production', CLINIC_PROGRAMS_SEED_APPROVED };
        await expect(swapProgramWords(never, files, { env, ...how })).rejects.toThrow(
          /Refusing to seed production/,
        );
      }
    }
  });

  it('words that belong to another programs file, and a flag it does not know', async () => {
    const other = {
      fixture: FIXTURE,
      words: WORDS.replace(words.to_version, 'clinic-programs.v3'),
    };
    await expect(
      swapProgramWords(never, other, { env: {}, undo: false, apply: true }),
    ).rejects.toThrow(/does not belong/);
    const printed: string[] = [];
    const code = await runCli(
      ['--aply'],
      {},
      () => never,
      (line) => void printed.push(line),
    );
    expect([code, printed]).toEqual([1, ['[house-words] stopped, nothing written: unknown flag']]);
  });
});

it('a failure of the database is named without its words', async () => {
  const broken = {
    $transaction: jest.fn(async () => {
      throw Object.assign(new TypeError('postgresql://app:hunter2@db'), { code: 'P1001' });
    }),
    $disconnect: jest.fn(async () => undefined),
  };
  const printed: string[] = [];
  const code = await runCli(
    [],
    {},
    () => broken,
    (line) => void printed.push(line),
  );
  expect(code).toBe(1);
  expect(printed).toHaveLength(1);
  expect(printed[0]).toMatch(/^\[house-words\] stopped, nothing written: error=/);
  expect(printed[0]).not.toContain('hunter2');
});
