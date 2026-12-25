// @ts-nocheck
/** LS lens round 1 of #1419: own breaks, each with the suites of the change, and the code before the change. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'fs';

const P = 'src/messaging/chat-photos.ts';
const M = 'src/messaging/messaging.service.ts';
const A = 'src/messaging/message-actions.service.ts';
const I = 'src/community/images/community-image-store.ts';
const V = 'src/community/voice/voice-erasure.ts';
const old = (f) => readFileSync(`test/rls/ls-old/${f.split('/').pop()}.txt`, 'utf8');
const say = (what) => process.stdout.write(`LSBRK ${JSON.stringify(what)}\n`);
const RLS = ['chat-photo-messages', 'chat-photos-race', 'chat-photos'].map((n) => `test/rls/${n}-rls.spec.ts`);

const jest1 = (config, specs) => {
  const out = `/tmp/ls-${Date.now()}.json`;
  spawnSync('npx', ['jest', '--config', config, ...specs, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { env: process.env, stdio: 'ignore' });
  try {
    const r = JSON.parse(readFileSync(out, 'utf8'));
    unlinkSync(out);
    const red = r.testResults.flatMap((t) => (t.assertionResults.length ? t.assertionResults.filter((x) => x.status === 'failed').map((x) => x.title.slice(0, 90)) : [`SUITE ${t.message.slice(0, 200)}`]));
    return { total: r.numTotalTests, red };
  } catch (e) {
    return { total: 0, red: [`crashed ${e.message}`] };
  }
};
const suites = () => {
  const a = jest1('jest.rls.config.js', RLS);
  const b = jest1('jest.config.js', ['test/community/images/image-error-page.spec.ts']);
  return { total: a.total + b.total, red: [...a.red, ...b.red] };
};

const BREAKS = [
  ['claim skips rows that are there', P, "data: copies.map((target) => ({ ...row, target })),", "skipDuplicates: true, data: copies.map((target) => ({ ...row, target })),"],
  ['the message closes the claim of its first photo only', P, 'target: { in: copies } },\n            data', 'target: { in: copies.slice(0, 1) } },\n            data'],
  ['any fault of the ledger reads as key_used', P, "if ((err as { code?: string }).code === 'P2002') return false;\n      throw err;", 'return false;'],
  ['not claimed is refused before the row, so a second try never waits for the first', P, "const row = (made.row = await create(tx, { body, card }));\n          if (!claimed) throw refused('key_used');", "if (!claimed) throw refused('key_used');\n          const row = (made.row = await create(tx, { body, card }));"],
  ['a claim that is due at once', P, 'Date.now() + 3_600_000', 'Date.now()'],
  ['only a 5xx page counts as an error page, a 429 does not', I, 'if (!res.ok)', 'if (res.status >= 500)'],
  ['a card without a view leaves as it is stored', M, 'card: snapshot ? { ...r.card, snapshot } : null', 'card: snapshot ? { ...r.card, snapshot } : r.card'],
  ['the coach hears a replay without its photos', M, 'if (duplicate && photos) return this.withCard(chat, created);\n', ''],
  ['the client hears a replay without its photos', M, 'if (replayed && photos) return this.withCard(chat, created);\n', ''],
  ['a refused photo does not look for the message its own earlier try saved', M, 'if (key && (taken || payload.photos))', 'if (key && taken)'],
  ['photos do not read while coach cards are off', M, '[SHARE_CARD_TYPE, TIME_OFFER_CARD_TYPE, PHOTO_CARD_TYPE]', '[SHARE_CARD_TYPE, TIME_OFFER_CARD_TYPE]'],
  ['the photo check stands aside of the 404 on the client route', M, 'if (share || photos) await this.assertClientOfCoach', 'if (share) await this.assertClientOfCoach'],
  ['a delete that lost the race writes the work again', A, 'if (res.count > 0) work = await', 'work = await'],
  ['a delete records the work outside its transaction', A, "work = await recordVoiceErasures(tx, photos", "work = await recordVoiceErasures(this.prisma, photos"],
  ['a delete does not wait for its clean-up', A, 'if (work.length > 0) await this.messaging', 'if (work.length > 0) void this.messaging'],
  ['the empty edit is asked before the photo', A, "if (isWordlessPhoto(row.card, row.sender_id)) {", "if ((rawBody ?? '').trim() && isWordlessPhoto(row.card, row.sender_id)) {"],
  ['the row of a claim keeps no note why its file is there', P, ", last_error: 'kept: its message was saved'", ''],
  ['the audit row names no number of photos (client)', M, "...(photos ? { photo_count: photos.length } : {}),\n        body_length: body?.length ?? 0,\n        voice_duration_sec: voice?.duration_sec ?? null,\n      },\n    });\n    this.analytics.capture(clientId", "body_length: body?.length ?? 0,\n        voice_duration_sec: voice?.duration_sec ?? null,\n      },\n    });\n    this.analytics.capture(clientId"],
];

describe('LS breaks', () => {
  it('green as it is, red with the code before, red with each break', () => {
    say(['as it is', suites()]);
    const files = [P, I, V];
    const now = files.map((f) => readFileSync(f, 'utf8'));
    files.forEach((f) => writeFileSync(f, old(f)));
    say(['THE CODE BEFORE', suites()]);
    files.forEach((f, i) => writeFileSync(f, now[i]));
    for (const [name, file, from, to] of BREAKS) {
      const text = readFileSync(file, 'utf8');
      if (text.split(from).length !== 2) {
        say([name, `NOT APPLIED: ${text.split(from).length - 1} places`]);
        continue;
      }
      writeFileSync(file, text.replace(from, () => to));
      const r = suites();
      writeFileSync(file, text);
      say([name, r.red.length ? 'RED' : 'SURVIVES', r.total, r.red]);
    }
  }, 1_500_000);
});
