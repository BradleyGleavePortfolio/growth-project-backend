/**
 * LO-ALL-ON-BE-1-R own mutation (m8): the operator's pre-sync order for the two list A names whose
 * gates text carries one. All-on-be T1 checks only "A1.10", "kill: unset" and REALTIME's "#1055";
 * dropping CRISIS_ALERT's order sentence (SAFETYWORDS-M on phones, CRISISAPP live) passes m1-m7's
 * cases. This case keeps each clause in the declared text the operator reads before the apply.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

import * as fem from '../../scripts/fly-env/fly-env-manifest';

const ROOT = join(__dirname, '..', '..');
const manifest = fem.parseManifestText(
  readFileSync(join(ROOT, '.github/fly-env-desired-state.json'), 'utf8'),
);

describe('ALL-ON-BE pre-sync order in the gates text', () => {
  it('FEATURE_ROMAN_CRISIS_ALERT keeps its order: SAFETYWORDS-M on phones and CRISISAPP live before the apply', () => {
    const gate = manifest.gates.FEATURE_ROMAN_CRISIS_ALERT ?? '';
    expect([
      /Order, checked by the operator before the apply/.test(gate),
      /SAFETYWORDS-M\) is on phones/.test(gate),
      /CRISISAPP \/ CRISISAPP-M\) is live/.test(gate),
    ]).toEqual([true, true, true]);
  });

  it('FEATURE_COMMUNITY_REALTIME keeps its order: the #1055 staging check and lens note N1 before the apply', () => {
    const gate = manifest.gates.FEATURE_COMMUNITY_REALTIME ?? '';
    expect([
      /Before the operator's apply: the #1055 staging check passes/.test(gate),
      /lens note N1/.test(gate),
    ]).toEqual([true, true]);
  });
});
