import { readFileSync } from 'fs';
import { join } from 'path';
import { ENV_RULES } from '../../common/env-validation';
import { FEATURE_FLAG_KEYS, FeatureFlagsResponseSchema } from '../feature-flags.dto';
import { FeatureFlagsService } from '../feature-flags.service';

/**
 * DM-PARITY-CC-SWITCH-BE (203-D67): the server switch that puts the coaching
 * chat's old screens back on every installed build without a store build.
 *
 * `messaging_space_rows_off` in GET /me/feature-flags is ON only while the
 * production env FEATURE_MESSAGING_SPACE_ROWS_OFF is exactly "true". Unset
 * (the default, and what the manifest declares) reads OFF, so the phone shows
 * the space-style rows; the phone also reads an absent key as OFF
 * (growth-project-mobile src/hooks/useFeatureFlags.ts `resolve`). The switch
 * is the same for every role and stands alone: it is not behind the community
 * gate or messaging_core_v2 (the phone combines the two itself).
 */

const KEY = 'messaging_space_rows_off';
const ENV = 'FEATURE_MESSAGING_SPACE_ROWS_OFF';
const ROLES = ['student', 'coach', 'owner'] as const;
const ROOT = join(__dirname, '..', '..', '..');
const SAVED_ENVS = [ENV, 'FEATURE_COMMUNITY_API', 'FEATURE_MESSAGING_CORE_V2'] as const;

/** One flag of the evaluated map, read by name (undefined when the key is missing). */
function flagOf(flags: Record<string, boolean>, key: string): boolean | undefined {
  return flags[key];
}

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('DM-PARITY-CC-SWITCH-BE: messaging_space_rows_off', () => {
  const saved: Record<string, string | undefined> = {};
  let service: FeatureFlagsService;

  beforeEach(() => {
    for (const k of SAVED_ENVS) saved[k] = process.env[k];
    for (const k of SAVED_ENVS) delete process.env[k];
    service = new FeatureFlagsService();
  });

  afterEach(() => {
    for (const k of SAVED_ENVS) setEnv(k, saved[k]);
  });

  it('is one of the flag keys the phone is sent, and the response contract requires it', () => {
    expect([...FEATURE_FLAG_KEYS]).toContain(KEY);
    const flags = service.evaluate({ userId: 'u1', role: 'student' });
    expect(Object.keys(flags)).toContain(KEY);
    const evaluated_at = new Date().toISOString();
    expect(() => FeatureFlagsResponseSchema.parse({ flags, evaluated_at })).not.toThrow();
    const withoutKey = Object.fromEntries(Object.entries(flags).filter(([k]) => k !== KEY));
    expect(() => FeatureFlagsResponseSchema.parse({ flags: withoutKey, evaluated_at })).toThrow();
  });

  it('reads OFF for every role while the env is unset, "false", "TRUE", "1" or empty', () => {
    for (const value of [undefined, 'false', 'TRUE', 'True', '1', 'on', '']) {
      setEnv(ENV, value);
      for (const role of ROLES)
        expect([value, role, flagOf(service.evaluate({ userId: 'u1', role }), KEY)]).toEqual([
          value,
          role,
          false,
        ]);
    }
  });

  it('reads ON for every role only while the env is exactly "true"', () => {
    setEnv(ENV, 'true');
    for (const role of ROLES)
      expect([role, flagOf(service.evaluate({ userId: 'u1', role }), KEY)]).toEqual([role, true]);
  });

  it('stands alone: the community gate and messaging_core_v2 do not change it', () => {
    for (const community of [undefined, 'false', 'true'])
      for (const coreV2 of [undefined, 'false', 'true'])
        for (const value of [undefined, 'true']) {
          setEnv('FEATURE_COMMUNITY_API', community);
          setEnv('FEATURE_MESSAGING_CORE_V2', coreV2);
          setEnv(ENV, value);
          expect([
            community,
            coreV2,
            value,
            flagOf(service.evaluate({ userId: 'u1', role: 'coach' }), KEY),
          ]).toEqual([community, coreV2, value, value === 'true']);
        }
  });

  it('production manifest: declared "unset" (off) with a gate line; registered true/false, unset = off', () => {
    const manifest = JSON.parse(
      readFileSync(join(ROOT, '.github/fly-env-desired-state.json'), 'utf8'),
    ) as { flags: Record<string, string>; gates: Record<string, string> };
    expect(manifest.flags[ENV]).toBe('unset');
    expect(manifest.gates[ENV]).toEqual(expect.stringContaining('messaging_space_rows_off'));
    const rule = ENV_RULES.find((r) => r.name === ENV);
    expect(rule?.values).toEqual(['true', 'false']);
    expect(rule?.unsetIs).toBe('off');
    expect(rule?.default).toMatch(/^unset → off/);
  });

  it('the launch-flags runbook carries its generated kill row', () => {
    const runbook = readFileSync(join(ROOT, 'docs/runbooks/launch-flags.md'), 'utf8');
    expect(runbook).toContain(
      `${ENV} | off | fly secrets unset -a backend-spring-lake-3890 ${ENV} | "${ENV}": "unset"`,
    );
  });
});
