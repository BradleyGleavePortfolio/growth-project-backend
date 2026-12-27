/**
 * ROMAN-QUIET-BE (owner #DYN-E75, 2026-12-26): nobody is told of a safety reply any more, so no text the server offers
 * or shows says so. client-ai-v14 is v4 and client-ai-v15 is v5, each with the approved Health-notes sentence. A live
 * grant of v6 to v13 stays accepted and stored, is never asked again, and reads the same agreement without the promise;
 * `version` is that of the copy served. The number of a case is the number of the point in the order. No network, no DB.
 */
import { Logger, type DynamicModule } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { AiConsentController } from '../../src/ai-consent/ai-consent.controller';
import { AiConsentModule } from '../../src/ai-consent/ai-consent.module';
import {
  CLIENT_AI_CONSENT_ACCEPTED,
  CLIENT_AI_CONSENT_BOX_LABEL,
  CLIENT_AI_CONSENT_PARAGRAPH,
  CLIENT_AI_CONSENT_SAFETY_EXCEPTION,
  CLIENT_AI_CONSENT_V5_PARAGRAPH,
} from '../../src/ai-consent/ai-consent.constants';
import type { ClientAiConsentStatus } from '../../src/ai-consent/ai-consent.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { PrismaService } from '../../src/prisma.service';
import { renderTrustPage } from '../../src/public-pages/trust-pages.html';
import {
  ROMAN_CRISIS_TOLD_SENTENCE,
  ROMAN_HEALTH_NOTES_SENTENCE,
} from '../../src/roman/roman.feature';
import { FakeLedgerPrisma } from './_support/fake-ledger-prisma';

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const ai = (n: number): string => `client-ai-v${n}`;
const PURPOSE = 'and your coach can use AI drafts about your training.';
const withNotes = (p: string): string =>
  p.replace(PURPOSE, `${PURPOSE} ${ROMAN_HEALTH_NOTES_SENTENCE}`);
const V14 = withNotes(CLIENT_AI_CONSENT_PARAGRAPH);
const V15 = withNotes(CLIENT_AI_CONSENT_V5_PARAGRAPH);
const V14_SHA = 'bb2afc9a4bcecd760a59dc4aec62067c1649d05b57c64b49290319cbdcf911fb';
const V15_SHA = '8159853f155221ada837902e05cd4ad696ecdc2ebaad169f8d2a099d9caab2e5';
const FREE = ['client-ai-v4-coach-free', 'client-ai-v5-coach-free'];

/** Every ask an app can send, none and one the server does not know included. */
const ASKS = [
  undefined,
  'coach_free',
  'safety_exception',
  'crisis_alert',
  'health_notes',
  'another',
];
/** Accepted versions: what a live grant of each reads, by the ask health_notes and by every other. */
const LIVE = Array.from({ length: 12 }, (_, i) => i + 4).map((n) => {
  const memory = [5, 7, 9, 10, 11, 15].includes(n);
  const notes = n >= 10;
  return { n, memory, plain: memory ? ai(5) : ai(4), health: notes ? ai(memory ? 15 : 14) : null };
});

describe('ROMAN-QUIET-BE: the agreement without the promise', () => {
  const ENV = [
    'FEATURE_AI_CONSENT_LEDGER_ENABLED',
    'FEATURE_ROMAN_MEMORY',
    'FEATURE_ROMAN_CRISIS_ALERT',
  ];
  const saved = ENV.map((k) => process.env[k]);
  let app: TestingModule;
  let db: FakeLedgerPrisma;
  let controller: AiConsentController;

  beforeEach(async () => {
    for (const k of ENV) process.env[k] = 'true'; // the live server still has the alert's name set
    db = new FakeLedgerPrisma();
    const prisma: DynamicModule = {
      module: class FakePrismaModule {},
      global: true,
      providers: [{ provide: PrismaService, useValue: db }],
      exports: [PrismaService],
    };
    app = await Test.createTestingModule({ imports: [prisma, AiConsentModule] })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = app.get(AiConsentController);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
    ENV.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  });

  const req = (id: string, coach_id: string | null = 'coach_1'): AuthedRequest => ({
    user: { id, role: 'student', coach_id } as AuthedRequest['user'],
  });
  /** The ledger row a grant of `version` left, written past the service so that an unknown one can stand too. */
  const onFile = async (user_id: string, version: string, action = 'grant'): Promise<void> => {
    await db.aiProcessingConsentEvent.create({
      data: {
        user_id,
        processor: 'anthropic',
        purpose: 'client_ai_processing',
        seq: db.rows.filter((r) => r.user_id === user_id).length + 1,
        action,
        consent_version: version,
        copy_sha256: CLIENT_AI_CONSENT_ACCEPTED[version]?.copy_sha256 ?? sha(version),
        platform: null,
        app_version: null,
        locale: null,
      },
    });
  };
  const offered = (s: ClientAiConsentStatus) => [
    s.copy.version,
    s.upgrade?.version ?? null,
    s.memory_copy?.version ?? null,
  ];

  it('6: no answer for any ask and any version on file, and neither public page, holds the exception or the crisis sentence', async () => {
    const texts: Array<[string, string]> = [
      ['/privacy', renderTrustPage('privacy')],
      ['/consumer-health-privacy', renderTrustPage('consumer-health')],
    ];
    const versions = [ai(3), ...LIVE.map((l) => ai(l.n)), ...FREE];
    for (const memory of ['true', 'false']) {
      process.env.FEATURE_ROMAN_MEMORY = memory;
      for (const coach of ['coach_1', null]) {
        for (const ask of ASKS) {
          const tag = `${ask} memory=${memory} coach=${coach}`;
          const fresh = await controller.get(req(`new ${tag}`, coach), ask);
          texts.push([`no decision, ${tag}`, JSON.stringify(fresh)]);
          for (const version of versions) {
            const who = req(`${version} ${tag}`, coach);
            await onFile(who.user.id, version);
            const answers = [await controller.get(who, ask)];
            if (version !== ai(3)) {
              const again = {
                version,
                copy_sha256: CLIENT_AI_CONSENT_ACCEPTED[version].copy_sha256,
              };
              answers.push(await controller.grant(who, again, ask));
            }
            answers.push(await controller.withdraw(who, ask), await controller.get(who, ask));
            texts.push([`${version}, ${tag}`, JSON.stringify(answers)]);
          }
        }
      }
    }
    expect(texts.length).toBe(2 + 2 * 2 * 6 * 16);
    const said = [
      CLIENT_AI_CONSENT_SAFETY_EXCEPTION,
      ROMAN_CRISIS_TOLD_SENTENCE,
      'One exception: if Roman',
      'so they can check in with you',
    ];
    expect(
      texts.filter(([, t]) => said.some((s) => t.includes(s))).map(([where]) => where),
    ).toEqual([]);
  });

  it('6: the three places end as they did before the exception was written', () => {
    expect(renderTrustPage('privacy')).toContain(
      'TGP staff can access them only for support, safety and debugging.</li>',
    );
    expect(renderTrustPage('privacy')).toMatch(
      /Your coach never sees your conversations with Roman or his notes about you\. You can turn Roman.s memory off/,
    );
    expect(renderTrustPage('consumer-health')).toContain(
      'Your Roman conversations are never shared with your coach.</li>',
    );
  });

  it('7: client-ai-v14 is v4 and v15 is v5 with the Health-notes sentence; both digests are the ones the app holds', async () => {
    const { copy, memory_copy } = await controller.get(req('u_new'), 'health_notes');
    expect([copy.version, copy.paragraph.text, copy.sha256]).toEqual([ai(14), V14, V14_SHA]);
    expect([memory_copy?.version, memory_copy?.paragraph.text, memory_copy?.sha256]).toEqual([
      ai(15),
      V15,
      V15_SHA,
    ]);
    for (const [c, text] of [
      [copy, V14],
      [memory_copy, V15],
    ] as const) {
      expect(c?.box_label.text).toBe(CLIENT_AI_CONSENT_BOX_LABEL);
      expect(c?.paragraph.sha256).toBe(sha(text));
      expect(c?.sha256).toBe(sha(`${text}\n\n${CLIENT_AI_CONSENT_BOX_LABEL}`));
      expect(text.split(ROMAN_HEALTH_NOTES_SENTENCE)).toHaveLength(2);
    }
    expect(CLIENT_AI_CONSENT_ACCEPTED[ai(14)]).toEqual({ copy_sha256: V14_SHA, scope: 'base' });
    expect(CLIENT_AI_CONSENT_ACCEPTED[ai(15)]).toEqual({ copy_sha256: V15_SHA, scope: 'memory' });
  });

  it.each(ASKS)(
    '8: nobody asked yet, ask %s: health_notes offers v14 and v15, any other v4 and v5',
    async (ask) => {
      const health = ask === 'health_notes';
      const pair = health ? [ai(14), ai(15)] : [ai(4), ai(5)];
      expect(offered(await controller.get(req('u_new'), ask))).toEqual([pair[0], null, pair[1]]);
      const alone = ask === 'coach_free' ? FREE : pair;
      const free = await controller.get(req('u_new', null), ask);
      expect(offered(free)).toEqual([alone[0], null, alone[1]]);
      expect(free).toMatchObject({ granted: false, state: 'not_granted', version: null });
    },
  );

  it.each(LIVE)(
    '8: a live client-ai-v$n reads the copy without the promise and is not asked again',
    async (l) => {
      const who = req(`u_${l.n}`);
      await onFile(who.user.id, ai(l.n));
      for (const ask of ASKS) {
        const health = ask === 'health_notes';
        const now = await controller.get(who, ask);
        const copy = health && l.health ? l.health : l.plain;
        const memory = l.memory ? null : health ? ai(15) : ai(5);
        expect([ask, ...offered(now)]).toEqual([ask, copy, memory, memory]);
        expect(now).toMatchObject({
          granted: true,
          state: 'granted',
          needs_reconsent: false,
          scope: l.memory ? 'memory' : 'base',
        });
      }
      expect(db.rows.map((r) => [r.consent_version, r.copy_sha256])).toEqual([
        [ai(l.n), CLIENT_AI_CONSENT_ACCEPTED[ai(l.n)].copy_sha256],
      ]);
    },
  );

  it('8: v1 to v3 were never accepted copies and still ask again; every later version, on every ask, is granted and its version is the current one', async () => {
    const seen: Array<[string, string | undefined, boolean, boolean]> = [];
    for (let n = 1; n <= 15; n += 1) {
      const who = req(`w_${n}`);
      await onFile(who.user.id, ai(n));
      for (const ask of ASKS) {
        const s = await controller.get(who, ask);
        seen.push([ai(n), ask, s.granted, s.version === s.current_version]);
      }
    }
    const live = (v: string) => ![ai(1), ai(2), ai(3)].includes(v);
    expect(seen).toEqual(seen.map(([v, ask]) => [v, ask, live(v), live(v)]));
  });

  it('8: with no live grant `version` stays the one decided on: withdrawn, and an older copy', async () => {
    await onFile('u_w', ai(11));
    const withdrawn = await controller.withdraw(req('u_w'), 'health_notes');
    expect(withdrawn).toMatchObject({ state: 'withdrawn', version: ai(11), granted: false });
    expect(offered(withdrawn)).toEqual([ai(14), null, ai(15)]);
    expect(offered(await controller.withdraw(req('u_w')))).toEqual([ai(4), null, ai(5)]);
    await onFile('u_3', ai(3));
    expect(await controller.get(req('u_3'))).toMatchObject({
      state: 'needs_reconsent',
      version: ai(3),
      current_version: ai(4),
    });
  });

  it('8: an app that still names v6 to v13 is accepted, and the row keeps what it agreed to', async () => {
    for (const { n } of LIVE) {
      const body = { version: ai(n), copy_sha256: CLIENT_AI_CONSENT_ACCEPTED[ai(n)].copy_sha256 };
      const s = await controller.grant(req(`p_${n}`), body, 'health_notes');
      expect([s.granted, s.version === s.current_version]).toEqual([true, true]);
    }
    expect(db.rows.map((r) => r.consent_version)).toEqual(LIVE.map(({ n }) => ai(n)));
    expect(db.rows.map((r) => r.copy_sha256)).toEqual(
      LIVE.map(({ n }) => CLIENT_AI_CONSENT_ACCEPTED[ai(n)].copy_sha256),
    );
  });
});
