// review probe only: prints the heap limit and the peak memory of this process when it ends
const v8 = require('v8');
process.on('exit', (code) => {
  const mb = (n) => Math.round(n / 1048576);
  require('fs').writeSync(1, `\nPROBE node=${process.version} limitMB=${mb(v8.getHeapStatistics().heap_size_limit)} heapUsedMB=${mb(process.memoryUsage().heapUsed)} peakRssMB=${Math.round(process.resourceUsage().maxRSS / 1024)} code=${code}\n`);
});
