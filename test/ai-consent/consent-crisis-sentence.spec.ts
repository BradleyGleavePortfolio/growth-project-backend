/**
 * CRISIS-APP-COPY (owner op 1, 2026-10-15), records only since ROMAN-QUIET-BE
 * (owner #DYN-E75, 2026-12-26): the consent texts that state the Roman
 * safety-reply exception, alone or with the crisis sentence, are what somebody
 * agreed to. Nothing offers or shows them any more (consent-quiet.spec.ts);
 * their words and digests stay, so every agreement on file stays valid.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  CLIENT_AI_CONSENT_ACCEPTED,
  CLIENT_AI_CONSENT_BOX_LABEL,
  CLIENT_AI_CONSENT_V4_COACH_FREE_COPY_SHA256,
  CLIENT_AI_CONSENT_V5_COACH_FREE_COPY_SHA256,
  CLIENT_AI_CONSENT_PARAGRAPH,
  CLIENT_AI_CONSENT_V5_PARAGRAPH,
  CLIENT_AI_CONSENT_V6_PARAGRAPH,
  CLIENT_AI_CONSENT_V7_PARAGRAPH,
  CLIENT_AI_CONSENT_V8_PARAGRAPH,
  CLIENT_AI_CONSENT_V9_PARAGRAPH,
  CLIENT_AI_CONSENT_V10_PARAGRAPH,
  CLIENT_AI_CONSENT_V11_PARAGRAPH,
  CLIENT_AI_CONSENT_V12_PARAGRAPH,
  CLIENT_AI_CONSENT_V13_PARAGRAPH,
  CLIENT_AI_CONSENT_V14_PARAGRAPH,
  CLIENT_AI_CONSENT_V15_PARAGRAPH,
} from '../../src/ai-consent/ai-consent.constants';
import {
  CONSULT_CONSENT_COPIES,
  consultConsentScreenText,
} from '../../src/onboarding/consult-consent-copy';
import { currentConsentVersionOf } from '../../src/onboarding/consultation-answers';
import { ROMAN_CRISIS_TOLD_SENTENCE } from '../../src/roman/roman.feature';

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const EXCEPTION =
  'One exception: if Roman sends you an urgent medical safety reply or an eating-disorder safety reply, your coach sees the message that prompted it, so they can check in with you.';
const TOLD =
  'If Roman sends you a crisis safety reply, your coach is told that it happened, but not what you wrote, so they can check in with you.';

// Every older text, pinned: P0 full-screen digests and ledger copy digests.
const OLD_P0: Record<string, string> = {
  'consult-consent-v3': '79ceeb6b8316ee9e3f583fe678e2463584c6dda4c93b5c95746dfe5c52ef31c9',
  'consult-consent-v4': '74d0a48ad2b0a50f6f8e699fe6d131f0262f35ce1fff6248c9770d9267a5fb1a',
  'consult-consent-v5': '926b4ec8abe6d003798b44d720f625aa69871f59b4963cc5ec39f8599c2255fa',
  'consult-consent-v6': '6b15d88b6bf9b77f11c526f073936264c6253fbc54474a7cdd8c55b564f5e9ee',
  'consult-consent-v5-coach-free':
    'c56fc409ca188fdcd8a7f52209d72299e3bf19ea68bff0e01b35b1f3295826b5',
  'consult-consent-v6-coach-free':
    'a1769134cf30a3208ef56a8906603d942fb2ca058db9c33c69f4ff14f223ee00',
  'consult-consent-v7': '7711079209acecedfb50c31787787124af843f076154e9bfbd1e33550e861e09',
  'consult-consent-v8': 'b98e160e884aecdca059b90f7a88803ba84eeac79b692e83eba9f734f93274b2',
  'consult-consent-v7-coach-free':
    '82dddf635ee262e30e8a69e7a4a39be3e1255470d70b12e42a757f7578ee95a3',
  'consult-consent-v8-coach-free':
    '5369ee9c57412dd2233850a7cae2043a32645431ee3b3484a14c19b8c503c633',
  'consult-consent-v9-coach-free':
    '4a1e19730f3fab3b8a6a8119f5425cd3c0f6ed2f502d229d25dbb7fe5df35771',
};
const OLD_AI: Record<string, string> = {
  'client-ai-v4': 'fbf821401d4313c6a301a6cc08d3870bb117c293fbb970e321bf87f49abe34f4',
  'client-ai-v5': '8c19fca94c2455094c47b1802bb6693aff47d24c7b6df3b256d0a0e8e90fe8ee',
  'client-ai-v6': '52066998fbccac128c78a68dc19c45c4e067d169c4b3e5aaaa0d7821a7a1ee38',
  'client-ai-v7': '15c1b92f0c68e485d8e2c4d399c00eeb17a16291da8fae636260e085cada0842',
  'client-ai-v4-coach-free': '2a8c7973ba6047b58a0fdccb2604a796403d5b4773a6f6a73c98da3d84e68447',
  'client-ai-v5-coach-free': 'c7cd7ebd3b47e3eb0e890a8efa932610c35716aa79ad4f139b6f0c0aad7128fe',
};
// The new texts (the app pins the same values).
const NEW_P0: Record<string, string> = {
  'consult-consent-v9': '1daf2cde65d223686b4bd60f786b85866f93714176dcc8781ff94b4c9f0e30bf',
  'consult-consent-v10': '5f36acf2704699f1e7faa68d7c65b8b8ed1f1988d197774a61914b97f22ff512',
  'consult-consent-v10-coach-free':
    'b79c1f039e2832560593390b7b66a91f61b2e7be5eb55ef3509ecd7a100d7c4c',
  'consult-consent-v11-coach-free':
    '3528b10d50d8e7bb67a3065b86ba2b5cf33f3891b8194be413c78f2519e3257f',
  // W-BRAND-AGREEMENT: the same with TGP Fitness as the name.
  'consult-consent-v13': '2f22065286d2284cc70e38921da11fcafa8c11a03887025e8781347592a163d6',
  'consult-consent-v14': '82f3993ef5ce2262d15afe64a45b8d5ad63ca1fa42cd3e172e597d4fe761ba81',
  'consult-consent-v14-coach-free':
    '5cb2ef1651f012bfb7a7c1569d06ecdfd43f1c33d00208d23bdf286353dfbf56',
  'consult-consent-v15-coach-free':
    'b7eb74293aac4d20c6d19ea2b7a97bec035467f8f8897a5d8e393fd7140e6864',
};
const NEW_AI: Record<string, string> = {
  'client-ai-v8': 'af4cc4fa55aa72cab8e7c6cdcee881d6ba1f448df048088e47acd5e7d479e0ef',
  'client-ai-v9': '16074f18ce0e985e35ba7cfb3f12233cd993159585a35759c4580a730ed3c9dd',
  'client-ai-v10': '61ea52ec78fed32eae4df3ac74e696677cd78fcba0ab96266bbffae1f4e0be04',
  'client-ai-v11': 'fe3d8e294d1fc0d4868fb20969fdb9528c4f19a13a94a0339da87efc384b7b28',
  'client-ai-v12': '8f29d9a5185e3fbe01c1e4b3de445d1057b5cbe1c44e10568c81a805e8b9aac0',
  'client-ai-v13': '495b3c623df2b09c74c7163388a8e56abfc90469896537d7a785bd4fc4fd434d',
};

/** The paragraph of every coached agreement, v4 to v15; the box is the same in all of them. */
const AI_PARAGRAPHS: Record<string, string> = Object.fromEntries(
  [
    CLIENT_AI_CONSENT_PARAGRAPH,
    CLIENT_AI_CONSENT_V5_PARAGRAPH,
    CLIENT_AI_CONSENT_V6_PARAGRAPH,
    CLIENT_AI_CONSENT_V7_PARAGRAPH,
    CLIENT_AI_CONSENT_V8_PARAGRAPH,
    CLIENT_AI_CONSENT_V9_PARAGRAPH,
    CLIENT_AI_CONSENT_V10_PARAGRAPH,
    CLIENT_AI_CONSENT_V11_PARAGRAPH,
    CLIENT_AI_CONSENT_V12_PARAGRAPH,
    CLIENT_AI_CONSENT_V13_PARAGRAPH,
    CLIENT_AI_CONSENT_V14_PARAGRAPH,
    CLIENT_AI_CONSENT_V15_PARAGRAPH,
  ].map((text, i) => [`client-ai-v${i + 4}`, text]),
);
const copySha = (version: string): string =>
  sha(`${AI_PARAGRAPHS[version]}\n\n${CLIENT_AI_CONSENT_BOX_LABEL}`);

describe('the consent texts that state the exception are records, unchanged (CRISIS-APP-COPY, ROMAN-QUIET-BE)', () => {
  it('every older text keeps its digest', () => {
    for (const [v, pin] of Object.entries(OLD_P0)) {
      expect(CONSULT_CONSENT_COPIES[v].text_sha256).toBe(pin);
      expect(sha(consultConsentScreenText(CONSULT_CONSENT_COPIES[v].copy))).toBe(pin);
    }
    for (const [v, pin] of Object.entries({ ...OLD_AI, ...NEW_AI })) {
      expect(CLIENT_AI_CONSENT_ACCEPTED[v].copy_sha256).toBe(pin);
      if (!v.endsWith('coach-free')) expect(copySha(v)).toBe(pin);
    }
    expect([
      CLIENT_AI_CONSENT_V4_COACH_FREE_COPY_SHA256,
      CLIENT_AI_CONSENT_V5_COACH_FREE_COPY_SHA256,
    ]).toEqual([OLD_AI['client-ai-v4-coach-free'], OLD_AI['client-ai-v5-coach-free']]);
  });

  it('the sentence is word for word the approved one; the new texts are their twins with only it added', () => {
    expect(ROMAN_CRISIS_TOLD_SENTENCE).toBe(TOLD);
    const twins: Array<[string, string]> = [
      ['consult-consent-v7', 'consult-consent-v9'],
      ['consult-consent-v8', 'consult-consent-v10'],
      ['consult-consent-v8-coach-free', 'consult-consent-v10-coach-free'],
      ['consult-consent-v9-coach-free', 'consult-consent-v11-coach-free'],
      ['consult-consent-v11', 'consult-consent-v13'],
      ['consult-consent-v12', 'consult-consent-v14'],
      ['consult-consent-v12-coach-free', 'consult-consent-v14-coach-free'],
      ['consult-consent-v13-coach-free', 'consult-consent-v15-coach-free'],
    ];
    for (const [off, on] of twins) {
      const text = consultConsentScreenText(CONSULT_CONSENT_COPIES[on].copy);
      expect(text).toBe(
        consultConsentScreenText(CONSULT_CONSENT_COPIES[off].copy).replace(
          EXCEPTION,
          `${EXCEPTION} ${TOLD}`,
        ),
      );
      expect(sha(text)).toBe(NEW_P0[on]);
      expect(CONSULT_CONSENT_COPIES[on].text_sha256).toBe(NEW_P0[on]);
      expect(
        currentConsentVersionOf(
          {
            agreed: true,
            copy_version: on,
            agreed_at: '2026-10-15T08:00:00.000Z',
            text_sha256: NEW_P0[on],
          },
          {},
        ),
      ).toBe(on);
    }
    for (const [off, on, scope] of [
      ['client-ai-v6', 'client-ai-v8', 'base'],
      ['client-ai-v7', 'client-ai-v9', 'memory'],
    ]) {
      expect(AI_PARAGRAPHS[on]).toBe(AI_PARAGRAPHS[off].replace(EXCEPTION, `${EXCEPTION} ${TOLD}`));
      expect(CLIENT_AI_CONSENT_ACCEPTED[on]).toEqual({ copy_sha256: NEW_AI[on], scope });
    }
  });

  it('the list is complete: v4 to v15; the exception and the crisis sentence are in the older copies alone', () => {
    expect(
      [...Object.keys(AI_PARAGRAPHS), 'client-ai-v4-coach-free', 'client-ai-v5-coach-free'].sort(),
    ).toEqual(Object.keys(CLIENT_AI_CONSENT_ACCEPTED).sort());
    const texts: Array<[string, string]> = [
      ...Object.entries(CONSULT_CONSENT_COPIES).map(([v, e]): [string, string] => [
        v,
        consultConsentScreenText(e.copy),
      ]),
      ...Object.entries(AI_PARAGRAPHS),
    ];
    const holds = (part: string) =>
      texts
        .filter(([, t]) => t.includes(part))
        .map(([v]) => v)
        .sort();
    expect(holds(EXCEPTION).filter((v) => v.startsWith('client-ai'))).toEqual(
      [6, 7, 8, 9, 10, 11, 12, 13].map((n) => `client-ai-v${n}`).sort(),
    );
    expect(holds(TOLD)).toEqual([
      'client-ai-v11',
      'client-ai-v13',
      'client-ai-v8',
      'client-ai-v9',
      'consult-consent-v10',
      'consult-consent-v10-coach-free',
      'consult-consent-v11-coach-free',
      'consult-consent-v13',
      'consult-consent-v14',
      'consult-consent-v14-coach-free',
      'consult-consent-v15-coach-free',
      'consult-consent-v16',
      'consult-consent-v17-coach-free',
      'consult-consent-v18',
      'consult-consent-v9',
    ]);
    // In source, outside tests: only the two consent modules state it.
    const root = join(__dirname, '..', '..', 'src');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)],
      );
    const files = walk(root)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.includes('__tests__'))
      .filter((f) => readFileSync(f, 'utf8').includes('sees the message that prompted it'));
    expect(files.map((f) => relative(root, f).split(sep).join('/')).sort()).toEqual([
      'ai-consent/ai-consent.constants.ts',
      'onboarding/consult-consent-copy.ts',
    ]);
  });
});
