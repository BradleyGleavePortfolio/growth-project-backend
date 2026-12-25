// Undoes one line at a time and runs the suites that must turn red. Lines printed: BREAK|name|n red|first red case
const { readFileSync, writeFileSync } = require('fs');
const { spawnSync } = require('child_process');
module.exports = (cases, config) => {
  for (const [name, file, from, to, specs, filter] of cases) {
    const src = readFileSync(file, 'utf8');
    if (src.split(from).length !== 2) { console.log(`BREAK|${name}|NOT FOUND ${src.split(from).length - 1}`); continue; }
    writeFileSync(file, src.replace(from, () => to));
    try {
      const run = spawnSync('npx', ['jest', '--config', config, '--ci', '--runInBand', '--testTimeout=60000', '--json', '--silent', ...specs, ...(filter ? ['-t', filter] : [])], { encoding: 'utf8', maxBuffer: 1 << 28 });
      const text = run.stdout.slice(run.stdout.indexOf('{"num'));
      const all = JSON.parse(text).testResults;
      const red = all.flatMap((s) => s.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
      const dead = all.filter((s) => s.assertionResults.length === 0).length;
      console.log(`BREAK|${name}|${dead ? 'SUITE DID NOT RUN' : red.length + ' red'}|${red.slice(0, 2).join(' ; ')}`);
    } catch (e) { console.log(`BREAK|${name}|FAILED ${String(e).slice(0, 200)}`); } finally { writeFileSync(file, src); }
  }
};
