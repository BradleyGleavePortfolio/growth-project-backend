import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const P = 'src/messaging/chat-photos.ts';
const M = 'src/messaging/messaging.service.ts';
const CASES = 'goes while|waits for the first|longer than its 15|has no default|while the first still copies';
/** name, file, what goes, what comes, the text to search after */
const BREAKS: [string, string, string, string, string][] = [
  ['1 the upload seen as taken: the look is not handed on', P, 'create, still)', 'create, async () => undefined)', 'await this.unused('],
  ['2 the claim is taken: the look is not handed on', P, 'create, still)', 'create, async () => undefined)', 'await this.claim('],
  ['3 usedBefore does not ask', P, '      await still(tx);\n', '', "{ body: 'Photo' });"],
  ['4 no look after P2003', M, "      if (code === 'P2003') await this.assertStillOpen(this.prisma, thread, senderId);\n", '', 'insertThreadMessage('],
  ['5 a look after P2003 for photos alone', M, "if (code === 'P2003')", "if (payload.photos && code === 'P2003')", 'insertThreadMessage('],
  ['6 a look after P2003 for words alone', M, "if (code === 'P2003')", "if (!payload.photos && code === 'P2003')", 'insertThreadMessage('],
  ['7 still has its default again', P, 'still: Still,', 'still: Still = async () => undefined,', 'async save('],
  ['8 usedBefore with the limit of Prisma', P, 'again, TRANSACTION)', 'again)', 'usedBefore('],
  ['9 usedBefore tells P2028 as it is', P, "codeOf(err) === 'P2028' ? unavailable() : err", 'err', 'if (err !== used'],
  ['10 save tells P2028 as it is', P, "codeOf(err) === 'P2028' ? unavailable() : err", 'err', 'P2028: the copies'],
];
it('breaks', () => {
  const out: string[] = [];
  for (const [name, file, text, to, from] of BREAKS) {
    const old = readFileSync(file, 'utf8');
    const at = old.indexOf(from);
    const i = at < 0 ? -1 : old.indexOf(text, at);
    if (i < 0) { out.push(`● BREAK ${name}: NOT APPLIED`); continue; }
    writeFileSync(file, old.slice(0, i) + to + old.slice(i + text.length));
    let json = '';
    try {
      json = execFileSync('npx', ['jest', '--config', 'jest.rls.config.js', '--json', '--runInBand', '--testTimeout=60000', '-t', CASES,
        'test/rls/chat-photo-late-rls.spec.ts', 'test/rls/chat-photo-erase-rls.spec.ts'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 });
    } catch (e) { json = String((e as { stdout?: string }).stdout ?? ''); }
    writeFileSync(file, old);
    let line = 'NO RESULT';
    try {
      const r = JSON.parse(json.slice(json.indexOf('{"num')));
      const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) =>
        t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
      line = `${red.length} red, ${r.numPassedTests} green: ${red.join(' || ')}`;
      if (r.numRuntimeErrorTestSuites) line = 'SUITE DID NOT RUN ' + line;
    } catch { /* the line says it */ }
    out.push(`● BREAK ${name}: ${line}`);
  }
  throw new Error('\n' + out.join('\n'));
}, 2400000);
