/**
 * Owner #162-6 (FIX-1117-R1): "a client signs up, goes and accepts our TOS and roman permissions to
 * make their account - they can WITHDRAWL romans access, but EVERYTHING should be covered in the
 * inital acceptance of roman". The first box-2 agreement names Roman's Health-page notes and the
 * coach's AI note (the approved WEAR-AI-03 sentence, 161-1): client-ai-v10 / v11 and the P0 screens
 * consult-consent-v15 / v16 / v16-coach-free / v17-coach-free with Roman memory on, and (FIX-1117-R2)
 * client-ai-v12 / v13 and consult-consent-v17 / v18 with it off, whatever the flags. Those are records
 * since ROMAN-QUIET-BE: new sign-ups get client-ai-v14 / v15 (?variant=health_notes), the same without the
 * safety-reply exception; withdrawal stays available; no live grant is ever asked again.
 */
import { Logger, type DynamicModule } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../src/prisma.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { AiConsentModule } from '../../src/ai-consent/ai-consent.module';
import { AiConsentController } from '../../src/ai-consent/ai-consent.controller';
import { AiConsentService } from '../../src/ai-consent/ai-consent.service';
import {
  CLIENT_AI_CONSENT_ACCEPTED,
  CLIENT_AI_CONSENT_V6_PARAGRAPH,
  CLIENT_AI_CONSENT_V8_PARAGRAPH,
  CLIENT_AI_CONSENT_V7_PARAGRAPH,
  CLIENT_AI_CONSENT_V9_PARAGRAPH,
  CLIENT_AI_CONSENT_V10_PARAGRAPH,
  CLIENT_AI_CONSENT_V11_PARAGRAPH,
  CLIENT_AI_CONSENT_V12_PARAGRAPH,
  CLIENT_AI_CONSENT_V13_PARAGRAPH,
} from '../../src/ai-consent/ai-consent.constants';
import {
  CONSULT_CONSENT_COPIES,
  consultConsentAiSliceText,
  consultConsentScreenText,
} from '../../src/onboarding/consult-consent-copy';
import {
  acceptedConsentVersions,
  currentConsentVersionOf,
} from '../../src/onboarding/consultation-answers';
import { ROMAN_HEALTH_NOTES_SENTENCE } from '../../src/roman/roman.feature';
import { WEARABLE_AI_NOTES_TEXT } from '../../src/public-pages/trust-pages.html';
import { FakeLedgerPrisma } from './_support/fake-ledger-prisma';

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const WEAR_AI_03 =
  'If you allow AI help, Roman also writes short notes about your health and sleep data on your Health pages, and your coach can ask for an AI note about it.';
const PURPOSE = 'and your coach can use AI drafts about your training.';
const added = (text: string): string => text.replace(PURPOSE, `${PURPOSE} ${WEAR_AI_03}`);

// [new P0 screen, the screen it follows, its pin (the app must pin the same), the ledger copy box 2 grants]
const P0: Array<[string, string, string, string]> = [
  [
    'consult-consent-v15',
    'consult-consent-v12',
    '2472c790626ed1ca2d6d7aaa87a39cf3dc0b51371bf94d6ad1679106f34cf0c3',
    'client-ai-v10',
  ],
  [
    'consult-consent-v16',
    'consult-consent-v14',
    '6c03faf6263e93a90f67eb56e748611a29c6cab7fc2af044f3922f61aff16d0c',
    'client-ai-v11',
  ],
  [
    'consult-consent-v16-coach-free',
    'consult-consent-v13-coach-free',
    '839832214a19353323a18f8e64443bba6db7172f3982c413a65281a72a441c54',
    'client-ai-v10',
  ],
  [
    'consult-consent-v17-coach-free',
    'consult-consent-v15-coach-free',
    '4030570aae763dd4b4ca578b0472298070e8ce0eea60cc18a123d952fc767ba1',
    'client-ai-v11',
  ],
  // Memory off, coached only (a client with no coach gets no Health notes).
  [
    'consult-consent-v17',
    'consult-consent-v11',
    'ea511e82574f9ec446105028cf3547b66a5916523bd2329f60e4d9f5ce996b99',
    'client-ai-v12',
  ],
  [
    'consult-consent-v18',
    'consult-consent-v13',
    '9ce19233f793ba3d4f82a5240481b4810da0a2f5dadf5b9c7a98936a14794e72',
    'client-ai-v13',
  ],
];

describe('owner #162-6: the first box-2 agreement names the Health-page notes', () => {
  it('uses the approved WEAR-AI-03 sentence word for word, once, after the purpose sentence; nothing else changes', () => {
    expect(ROMAN_HEALTH_NOTES_SENTENCE).toBe(WEAR_AI_03);
    expect(WEARABLE_AI_NOTES_TEXT).toBe(WEAR_AI_03);
    expect(CLIENT_AI_CONSENT_V10_PARAGRAPH).toBe(added(CLIENT_AI_CONSENT_V7_PARAGRAPH));
    expect(CLIENT_AI_CONSENT_V11_PARAGRAPH).toBe(added(CLIENT_AI_CONSENT_V9_PARAGRAPH));
    expect(CLIENT_AI_CONSENT_V12_PARAGRAPH).toBe(added(CLIENT_AI_CONSENT_V6_PARAGRAPH));
    expect(CLIENT_AI_CONSENT_V13_PARAGRAPH).toBe(added(CLIENT_AI_CONSENT_V8_PARAGRAPH));
    for (const p of [
      CLIENT_AI_CONSENT_V10_PARAGRAPH,
      CLIENT_AI_CONSENT_V11_PARAGRAPH,
      CLIENT_AI_CONSENT_V12_PARAGRAPH,
      CLIENT_AI_CONSENT_V13_PARAGRAPH,
    ]) {
      expect(p.split(WEAR_AI_03)).toHaveLength(2);
    }
    expect(CLIENT_AI_CONSENT_ACCEPTED['client-ai-v10']?.scope).toBe('memory');
    expect(CLIENT_AI_CONSENT_ACCEPTED['client-ai-v11']?.scope).toBe('memory');
    expect(CLIENT_AI_CONSENT_ACCEPTED['client-ai-v12']?.scope).toBe('base');
    expect(CLIENT_AI_CONSENT_ACCEPTED['client-ai-v13']?.scope).toBe('base');
  });

  it.each(P0)(
    'P0 %s is %s with only the sentence added, pinned, accepted by default',
    (version, before, pin, ai) => {
      const text = consultConsentScreenText(CONSULT_CONSENT_COPIES[version].copy);
      expect(text).toBe(added(consultConsentScreenText(CONSULT_CONSENT_COPIES[before].copy)));
      expect(sha(text)).toBe(pin);
      expect(CONSULT_CONSENT_COPIES[version].text_sha256).toBe(pin);
      expect(sha(consultConsentAiSliceText(CONSULT_CONSENT_COPIES[version].copy))).toBe(
        CLIENT_AI_CONSENT_ACCEPTED[ai].copy_sha256,
      );
      expect(acceptedConsentVersions({})).toContain(version);
      const record = {
        agreed: true,
        copy_version: version,
        agreed_at: '2026-10-20T08:00:00.000Z',
        text_sha256: pin,
      };
      expect(currentConsentVersionOf(record, {})).toBe(version);
      // The screen it follows keeps its own digest (installed builds, no re-ask).
      expect(
        currentConsentVersionOf(
          { ...record, text_sha256: CONSULT_CONSENT_COPIES[before].text_sha256 },
          {},
        ),
      ).toBeNull();
    },
  );
});

describe('owner #162-6: new sign-ups get it, withdrawal stays, nobody is asked again', () => {
  const saved = {
    ledger: process.env.FEATURE_AI_CONSENT_LEDGER_ENABLED,
    memory: process.env.FEATURE_ROMAN_MEMORY,
  };
  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  let controller: AiConsentController;
  let service: AiConsentService;
  const req = (id: string, coach_id: string | null = 'coach_1'): AuthedRequest => ({
    user: { id, role: 'student', coach_id } as AuthedRequest['user'],
  });
  const grantOf = (version: string) => ({
    version,
    copy_sha256: CLIENT_AI_CONSENT_ACCEPTED[version].copy_sha256,
  });

  beforeEach(async () => {
    process.env.FEATURE_AI_CONSENT_LEDGER_ENABLED = 'true';
    process.env.FEATURE_ROMAN_MEMORY = 'true';
    const fakePrismaModule: DynamicModule = {
      module: class FakePrismaModule {},
      global: true,
      providers: [{ provide: PrismaService, useValue: new FakeLedgerPrisma() }],
      exports: [PrismaService],
    };
    const moduleRef = await Test.createTestingModule({
      imports: [fakePrismaModule, AiConsentModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = moduleRef.get(AiConsentController);
    service = moduleRef.get(AiConsentService);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restore('FEATURE_AI_CONSENT_LEDGER_ENABLED', saved.ledger);
    restore('FEATURE_ROMAN_MEMORY', saved.memory);
  });

  // Fresh sign-ups (Sol B1 round 2): memory on and off x coach and no coach.
  it.each([
    ['on', 'coach', 'client-ai-v15', 'memory'],
    ['on', 'no coach', 'client-ai-v15', 'memory'],
    ['off', 'coach', 'client-ai-v14', 'base'],
    ['off', 'no coach', 'client-ai-v14', 'base'],
  ])(
    'a fresh sign-up, memory %s, %s, accepts %s, which names the Health notes; withdrawal stops both insight audiences',
    async (memory, who, version, scope) => {
      if (memory === 'off') delete process.env.FEATURE_ROMAN_MEMORY;
      const r = req('u_fresh', who === 'coach' ? 'coach_1' : null);
      const offered = await controller.get(r, 'health_notes');
      expect(offered).toMatchObject({
        granted: false,
        state: 'not_granted',
        needs_reconsent: false,
        memory_on: memory === 'on',
      });
      // The app shows memory_copy while memory is on, else copy (CONSENTV7).
      const shown = memory === 'on' ? offered.memory_copy : offered.copy;
      if (memory === 'off') expect(offered.memory_copy).toBeNull();
      expect(shown?.version).toBe(version);
      expect(shown?.paragraph.text.split(WEAR_AI_03)).toHaveLength(2);
      const granted = await controller.grant(r, grantOf(version), 'health_notes');
      expect(granted).toMatchObject({ granted: true, state: 'granted', version, scope });
      expect(granted.copy.version).toBe(version);
      expect(granted.copy.paragraph.text).toContain(WEAR_AI_03);
      for (const audience of ['client', 'coach'] as const) {
        expect(await service.hasClientAiConsent('u_fresh', 'base', audience)).toBe(true);
      }
      expect(await service.hasClientAiConsent('u_fresh', 'memory', 'client')).toBe(memory === 'on');
      const withdrawn = await controller.withdraw(r, 'health_notes');
      expect(withdrawn).toMatchObject({ granted: false, state: 'withdrawn', version });
      expect(withdrawn.memory_copy?.version ?? null).toBe(memory === 'on' ? 'client-ai-v15' : null);
      for (const audience of ['client', 'coach'] as const) {
        expect(await service.hasClientAiConsent('u_fresh', 'base', audience)).toBe(false);
      }
    },
  );

  it.each([4, 5, 6, 7, 8, 9, 10, 11, 12, 13])(
    'a live client-ai-v%i grant is not asked again and keeps its scope',
    async (n) => {
      const version = `client-ai-v${n}`;
      await service.grant('u_old', grantOf(version));
      const status = await controller.get(req('u_old'), 'health_notes');
      expect(status).toMatchObject({ granted: true, needs_reconsent: false });
      expect(await service.hasClientAiConsent('u_old', 'base', 'client')).toBe(true);
      // Only a memory-off holder turning memory on later sees the new memory copy.
      const scope = CLIENT_AI_CONSENT_ACCEPTED[version].scope;
      expect(status.scope).toBe(scope);
      expect(await service.hasClientAiConsent('u_old', 'memory', 'client')).toBe(
        scope === 'memory',
      );
      expect(status.upgrade?.version ?? null).toBe(scope === 'base' ? 'client-ai-v15' : null);
    },
  );

  it('installed builds: no variant, safety_exception and crisis_alert all read the plain copies', async () => {
    for (const ask of [undefined, 'safety_exception', 'crisis_alert']) {
      expect((await controller.get(req('u_new'), ask)).memory_copy?.version).toBe('client-ai-v5');
    }
    delete process.env.FEATURE_ROMAN_MEMORY;
    for (const ask of [undefined, 'safety_exception', 'crisis_alert']) {
      expect((await controller.get(req('u_new'), ask)).copy.version).toBe('client-ai-v4');
    }
    expect((await controller.get(req('u_new', null), 'coach_free')).copy.version).toBe(
      'client-ai-v4-coach-free',
    );
  });
});
