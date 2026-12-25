import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const D = 'src/account-deletion/account-deletion.service.ts';
const M = 'src/account-deletion/account-deletion.manifest.ts';
const X = 'src/data-export/data-export.service.ts';
const P = 'src/public-pages/trust-pages.html.ts';
const ENTRY = `  {
    model: 'CoachMessageCard',
    field: 'message.sender_id',
    where: { card_type: PHOTO_CARD_TYPE },
    action: del,
  },
`;
const all: Array<[string, string, (s: string) => string]> = [
  ['M0 nothing undone', D, (s) => s],
  ['M1 no manifest entry', M, (s) => s.replace(ENTRY, '')],
  ['M2 every card, not only photos', M, (s) => s.replace(ENTRY, ENTRY.replace(/ {4}where.*\n/, ''))],
  ['M3 the entry after the sender is off', M, (s) => {
    const t = s.replace(ENTRY, '');
    const at = t.indexOf("field: 'client_id'", t.indexOf("model: 'CoachMessage',"));
    const line = t.lastIndexOf('\n', t.lastIndexOf('{', at)) + 1;
    return t.slice(0, line) + ENTRY + t.slice(line);
  }],
  ['M4 the photos are read, not recorded', D, (s) => s.replace(/ +\.\.\.photosReceived\.flatMap.*\n/, '')],
  ['M5 not only this client', D, (s) => s.replace(/( +const photosReceived[\s\S]*?) +client_id: userId,\n/, '$1')],
  ['M6 own photos too', D, (s) => s.replace(/( +const photosReceived[\s\S]*?) +sender_id: \{ not: userId \},\n/, '$1')],
  ['M7 every message is read', D, (s) => s.replace(/ +card: \{ card_type: PHOTO_CARD_TYPE \},\n/, '')],
  ['M8 the key against the wrong folder', D, (s) => s.replace('chatPhotoErasures(m.card, m.sender_id)', 'chatPhotoErasures(m.card, userId)')],
  ['M9 recorded outside the transaction', D, (s) => s.replace(/(const voiceWork = await recordVoiceErasures\(\s+)tx,/, '$1this.prisma,')],
  ['M10 the download reads no card', X, (s) => s.replace(/ +include: \{ card: \{ select: \{ card_type: true, snapshot: true \} \} \},\n/, '')],
  ['M11 the card itself goes out', X, (s) => s.replace('return photos.length > 0 ? { ...msg, photos } : msg;', 'return photos.length > 0 ? { ...msg, card, photos } : { ...msg, card };')],
  ['M12 the key goes out', X, (s) => s.replace('.map(({ width, height, size_bytes }) => {\n            return { width, height, size_bytes };', '.map((one) => {\n            return one;')],
  ['M13 an empty list on every message', X, (s) => s.replace('return photos.length > 0 ? { ...msg, photos } : msg;', 'return { ...msg, photos };')],
  ['M14 no line in the list', P, (s) => s.replace(/ +'Photos in your coaching chat .*\n/, '')],
  ['M15 a deleted message says nothing of photos', P, (s) => s.replace('for both of you, with its photos, and', 'for both of you, and')],
  ['M16 the old date', P, (s) => s.replace("POLICY_LAST_REVIEWED = '2026-12-26'", "POLICY_LAST_REVIEWED = '2026-12-22'")],
];
const jest_ = (...args: string[]) => {
  const run = spawnSync('npx', ['jest', ...args, '--runInBand', '--testTimeout=60000'], { encoding: 'utf8' });
  const red = (run.stdout + run.stderr).split('\n').filter((l) => /^\s+(✕|●)|^Tests:|Test suite failed/.test(l));
  return { status: run.status, red: [...new Set(red.map((l) => l.trim()))] };
};
it.each(all)('%s', (name, file, undo) => {
  const was = readFileSync(file, 'utf8');
  const now = undo(was);
  if (!name.startsWith('M0')) expect(now).not.toBe(was);
  writeFileSync(file, now);
  try {
    const out = file === P
      ? jest_('--config', 'jest.config.js', 'test/privacy-words-be.spec.ts', 'test/privacy-coach-be.spec.ts')
      : jest_('--config', 'jest.rls.config.js', 'test/rls/chat-photo-erase-rls.spec.ts');
    process.stdout.write(`UNDO ${name} -> exit ${out.status}\n${out.red.map((l) => `UNDO    ${l}`).join('\n')}\n`);
    if (name.startsWith('M0')) expect(out.status).toBe(0);
    else expect(out.status).not.toBe(0);
  } finally {
    writeFileSync(file, was);
  }
}, 240_000);
