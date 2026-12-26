import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const BREAKS: Array<[string, string | null, any]> = [
 [
  "01 the pressed one is not taken by its id",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "[{ id }, { start_at: { gt: start_at > now ? start_at : now } }]",
    "[{ start_at: { gt: start_at > now ? start_at : now } }]"
   ]
  ]
 ],
 [
  "02 what has started is taken too",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "gt: start_at > now ? start_at : now",
    "gt: start_at"
   ]
  ]
 ],
 [
  "03 what stands before the pressed one is taken too",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "gt: start_at > now ? start_at : now",
    "gt: now"
   ]
  ]
 ],
 [
  "04 the clock of the cancel is read before the lock",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "      // Read under the lock: what started while this waited stays, it took place.\n      const now = new Date();\n",
    ""
   ],
   [
    "    const { own, cancelled } = await this.runBookingTx(",
    "    const now = new Date();\n    const { own, cancelled } = await this.runBookingTx("
   ]
  ]
 ],
 [
  "05 the number of the notice is not what the update gave back",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "count: cancelled.length,",
    "count: 2,"
   ]
  ]
 ],
 [
  "06 one alone reads as several",
  "src/notifications/emitters/booking.emitter.ts",
  [
   [
    "count > 1 ? severalCancelledBody",
    "count > 0 ? severalCancelledBody"
   ]
  ]
 ],
 [
  "07 the kind is not cut",
  "src/notifications/emitters/booking.emitter.ts",
  [
   [
    "const room = 160 -",
    "const room = 960 -"
   ]
  ]
 ],
 [
  "08 the status before is the one of the pressed session",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "from.get(row.id) ?? existing.status",
    "from.size < 0 ? 'canceled' : existing.status"
   ]
  ]
 ],
 [
  "09 the reason is not in the audit row",
  "src/scheduling/scheduling-session-lifecycle.service.ts",
  [
   [
    "await this.finishCancels(actor, cancelled, reason);",
    "await this.finishCancels(actor, cancelled, null);"
   ]
  ]
 ],
 [
  "10 the booking reads its clock before the lock",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "    let now: Date;\n",
    "    const now = new Date();\n"
   ],
   [
    "        now = new Date();\n",
    ""
   ]
  ]
 ],
 [
  "11 the calendar reads a clock of its own",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "        excludeSessionId: null,\n        now,\n",
    "        excludeSessionId: null,\n"
   ]
  ]
 ],
 [
  "12 the lapse reads the clock before the lock",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "    let now: Date;\n",
    "    let now: Date;\n    const early = new Date();\n"
   ],
   [
    "expireLapsedForCoach(tx, actor.id, now)",
    "expireLapsedForCoach(tx, actor.id, early)"
   ]
  ]
 ],
 [
  "13 the welcome call reads the clock before the lock",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "    let now: Date;\n",
    "    let now: Date;\n    const early = new Date();\n"
   ],
   [
    "count },\n          now,\n        );\n        minutes",
    "count },\n          early,\n        );\n        minutes"
   ]
  ]
 ],
 [
  "14 the window reads the clock before the lock",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "    let now: Date;\n",
    "    let now: Date;\n    const early = new Date();\n"
   ],
   [
    "assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);\n        assertWithinBookingWindow(last",
    "assertWithinBookingWindow(first, early, OUTER_BOOKING_BOUNDS);\n        assertWithinBookingWindow(last"
   ]
  ]
 ],
 [
  "15 cancelled ones are counted",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "          status: { in: [...OCCUPYING_SESSION_STATUSES, 'completed', 'no_show'] },\n",
    ""
   ]
  ]
 ],
 [
  "16 what took place is not counted",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "[...OCCUPYING_SESSION_STATUSES, 'completed', 'no_show']",
    "[...OCCUPYING_SESSION_STATUSES]"
   ]
  ]
 ],
 [
  "17 all cancelled: no start left",
  "src/scheduling/scheduling-coach-booking.service.ts",
  [
   [
    "(row[row.length - 1] ?? session).start_at",
    "row[row.length - 1].start_at"
   ]
  ]
 ],
 [
  "18 the weekday is the one of UTC",
  "src/notifications/emitters/booking.emitter.ts",
  [
   [
    "{ timeZone: tz, weekday: 'long' }",
    "{ timeZone: tz && 'UTC', weekday: 'long' }"
   ]
  ]
 ],
 [
  "19 the day is not said",
  "src/notifications/emitters/booking.emitter.ts",
  [
   [
    "`, from ${day} on`",
    "''"
   ]
  ]
 ],
 [
  "20 nothing undone",
  "src/notifications/emitters/booking.emitter.ts",
  []
 ]
];
const FILES = ["src/scheduling/scheduling-session-lifecycle.service.ts", "src/scheduling/scheduling-coach-booking.service.ts", "src/notifications/emitters/booking.emitter.ts"];
it('each break turns a named case red', () => {
  const kept = new Map<string, string>(FILES.map((f) => [f, readFileSync(f, 'utf8')]));
  const out: string[] = [];
  for (const [name, file, change] of BREAKS) {
    let red = '';
    try {
      if (file === null) for (const [f, s] of Object.entries(change)) writeFileSync(f, s as string);
      else {
        let s = kept.get(file) as string;
        for (const [a, b] of change) {
          if (s.split(a).length !== 2) throw new Error(`not once: ${a}`);
          s = s.replace(a, () => b);
        }
        writeFileSync(file, s);
      }
      const run = spawnSync('npx', ['jest', ...["test/session-series.spec.ts", "test/scheduling-coach-booking-press.spec.ts"], '--json', '--silent'], { encoding: 'utf8', maxBuffer: 1e9 });
      const at = run.stdout.indexOf('{"numFailed');
      if (at < 0) throw new Error((run.stderr + run.stdout).slice(-400));
      const suites = JSON.parse(run.stdout.slice(at)).testResults;
      const cases = suites.flatMap((t: any) => t.assertionResults);
      const failed = cases.filter((c: any) => c.status === 'failed').map((c: any) => c.title);
      const broken = suites.filter((t: any) => t.assertionResults.length === 0).map((t: any) => t.message.slice(0, 300));
      red = `${failed.length} of ${cases.length}: ${failed.slice(0, 5).join(' ## ')} ${broken.join(' ')}`;
    } catch (e) {
      red = `ERROR ${(e as Error).message}`;
    } finally {
      for (const [f, s] of kept) writeFileSync(f, s);
    }
    out.push(`error TS BREAK ${name} | red ${red}`.replace(/\n/g, ' '));
  }
  process.stdout.write(`${out.join('\n')}\n`);
}, 3_000_000);
