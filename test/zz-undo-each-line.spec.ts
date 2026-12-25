import { spawnSync } from 'child_process';
import * as fs from 'fs';

interface Undo { file: string; line: number; now: string; undo: string; spec: string[]; why?: string }
const list: Undo[] = JSON.parse(fs.readFileSync('test/zz-undo.json', 'utf8'));

it('each line undone once turns a test red', () => {
  const rows: string[] = [];
  let green = 0;
  for (const m of list) {
    const before = fs.readFileSync(m.file, 'utf8');
    let after: string;
    if (m.line > 0) {
      const lines = before.split('\n');
      if (lines[m.line - 1] !== m.now) throw new Error(`moved: ${m.file}:${m.line}`);
      lines[m.line - 1] = m.undo;
      after = lines.join('\n');
    } else {
      if (before.split(m.now).length !== 2) throw new Error(`not once: ${m.file} ${m.now}`);
      after = before.split(m.now).join(m.undo);
    }
    fs.writeFileSync(m.file, after);
    const { JEST_WORKER_ID: _w, ...env } = process.env;
    const r = spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/undo-result.json', ...m.spec], { env, encoding: 'utf8' });
    fs.writeFileSync(m.file, before);
    const out = JSON.parse(fs.readFileSync('/tmp/undo-result.json', 'utf8'));
    fs.rmSync('/tmp/undo-result.json');
    const red: string[] = out.testResults.flatMap((t: { assertionResults: Array<{ status: string; fullName: string }> }) =>
      t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName));
    const broken = out.testResults.filter((t: { assertionResults: unknown[] }) => t.assertionResults.length === 0).length;
    if (red.length === 0 || broken > 0) green++;
    rows.push(`UNDO ${m.file}:${m.line} [${m.why ?? ''}] exit=${r.status} broken=${broken} red=${red.length} passed=${out.numPassedTests} :: ${red.slice(0, 4).join(' | ')}`);
  }
  process.stdout.write(`\n${rows.join('\n')}\nUNDO-TOTAL ${list.length} not-red ${green}\n`);
  expect(green).toBe(0);
}, 24 * 60_000);
