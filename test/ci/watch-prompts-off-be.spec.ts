/**
 * WATCH-PROMPTS-OFF-BE (#CABO-E35, owner 12-30: coach prompts from wearable data stay off until
 * wearable connections are settled): the production switch list takes
 * FEATURE_COMMUNITY_WEARABLE_PROMPTS off. Its gate says who turned it off and what the next apply
 * does, the registry row goes OFF, and the Env Sync plan over a server that still holds the switch
 * takes that one name away. The other lines are pinned in switch-on-be.spec.ts and photos-on-be.spec.ts. What a
 * coach's app gets with the switch off: test/watch-prompts-off-be-paths.spec.ts.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

import * as fem from '../../scripts/fly-env/fly-env-manifest';
import { parseRegistry } from '../prod-readiness/registry-loader';

const read = (file: string): string => readFileSync(join(__dirname, '..', '..', file), 'utf8');
const manifest = fem.parseManifestText(read('.github/fly-env-desired-state.json'));
const rules = fem.extractEnvRules(read('src/common/env-validation.ts'));
const rows = parseRegistry(read('prod-switches.yml')).switches;

const PROMPTS = 'FEATURE_COMMUNITY_WEARABLE_PROMPTS';
/** Another feature: Roman's notes on wearable data. This change leaves them as they are. */
const NOTES = ['wearable_insight.client', 'wearable_insight.coach'];

describe('WATCH-PROMPTS-OFF-BE: coach prompts from wearable data off in the production switch list', () => {
  it('WP1 the prompts are "unset", which means off; the notes and the health data switches stay', () => {
    expect([PROMPTS, manifest.flags[PROMPTS]]).toEqual([PROMPTS, 'unset']);
    expect(rules.get(PROMPTS)?.unsetIs).toBe('off');
    expect(manifest.flags.AI_GATEWAY_CAPABILITIES.split(',')).toEqual(
      expect.arrayContaining(NOTES),
    );
    for (const n of ['FEATURE_WEARABLES_INGEST_POST', 'FEATURE_WEARABLES_CLOUD_CONNECTORS'])
      expect([n, manifest.flags[n]]).toEqual([n, 'true']);
  });

  it("WP2 the gate names the owner's word, what the next apply does and the kill; it no longer declares it on", () => {
    const gate = manifest.gates[PROMPTS];
    for (const part of [
      '#CABO-E35',
      'the next apply takes it off',
      'Needs FEATURE_COMMUNITY_API=true',
      'Unset = off',
      'emergency kill: unset',
    ])
      expect([part, gate.includes(part)]).toEqual([part, true]);
    expect(gate).not.toContain('Declared "true"');
  });

  it('WP3 the Env Sync plan over a server that still holds the prompts takes that one name away', () => {
    expect(fem.validateManifest(manifest, rules)).toEqual([]);
    const fly = new Map<string, string>([[PROMPTS, 'Deployed']]);
    const results: Record<string, string> = { [PROMPTS]: 'present' };
    const sources: Record<string, string> = {};
    for (const [n, v] of [...Object.entries(manifest.flags), ...Object.entries(manifest.secrets)]) {
      sources[n] = 'ok';
      if (v === 'unset') continue;
      fly.set(n, 'Deployed');
      results[n] = 'match';
    }
    const p = fem.planChanges(manifest, fly, { results }, sources);
    expect(p.unset).toEqual([PROMPTS]);
    expect([p.setFlags, p.setSecrets, p.errors]).toEqual([[], [], []]);
    expect(p.rows.filter((r) => r.action !== 'keep').map((r) => [r.name, r.action])).toEqual([
      [PROMPTS, 'unset'],
    ]);
  });

  it('WP4 registry: the row is OFF, never flipped on by itself, and says who turned it off', () => {
    const row = rows.find((r) => r.name === PROMPTS);
    expect([row?.prod_default, row?.auto_flip_on_in_prod]).toEqual(['OFF', false]);
    expect(row?.description).toContain('#CABO-E35');
  });
});
