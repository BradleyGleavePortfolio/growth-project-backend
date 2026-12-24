/** Throwaway, never committed: what the look lists, the press takes, in every zone and at every hour. */
import { PRESS, iso, samAndClients } from './utils/coach-booking-world';
import { utcFromLocal, localPartsInTz } from '../src/scheduling/slot-computer.service';
const say: string[] = [];
it('e) the look, then the press', async () => {
  const world = await samAndClients();
  const seen: Record<string, number> = {};
  for (const tz of ['America/Los_Angeles', 'America/New_York', 'America/Phoenix', 'Pacific/Honolulu', 'Europe/London', 'America/Santiago', 'Australia/Lord_Howe']) {
    Object.assign(world.user('sam').coach_profile ?? {}, { timezone: tz });
    world.db.coachZones.set('sam', tz);
    for (const [y, m, d] of [[2027, 1, 4], [2027, 1, 3], [2027, 3, 7], [2027, 3, 14], [2027, 9, 26], [2027, 10, 31], [2027, 11, 7], [2027, 8, 29]]) {
      for (const minute of [0, 30, 90, 150, 540, 1410]) {
        for (const later of [0, 60]) for (const takenFirst of [false, true]) {
          const first = new Date(utcFromLocal(y, m, d, minute, tz).getTime() + later * 60_000);
          world.db.sessions = []; world.inbox.length = 0;
          if (takenFirst) world.add('of-ana', first);
          const look = await world.look({ start_at: iso(first), count: '12' });
          const starts = look.body.dates.flatMap((x) => (x.skipped ? [] : [x.start_at]));
          const press = await world.book({ starts });
          const mine = world.db.sessions.filter((s) => s.client_id === 'jordan').map((s) => iso(s.start_at as Date));
          const same = JSON.stringify(mine) === JSON.stringify(starts);
          const key = `look ${look.status} press ${press.status} ${press.body.code ?? ''} the same dates ${same}`;
          seen[key] = (seen[key] ?? 0) + 1;
          if (press.status !== 201) say.push(`e ${tz} ${y}-${m}-${d} ${minute} +${later} taken ${takenFirst}: ${starts.slice(0, 3)}`);
          else {
            const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(new Date(starts[0]));
            if (!world.inbox[0].body.includes(`every ${day}.`)) say.push(`e WORDS ${world.inbox[0].body}`);
            if (world.inbox[0].body.length > 160) say.push(`e LONG ${world.inbox[0].body}`);
            void localPartsInTz;
          }
        }
      }
    }
  }
  say.push(`e ${JSON.stringify(seen)}`);
  // 11:30 PM in Los Angeles for a client in every zone.
  world.db.coachZones.set('sam', 'America/Los_Angeles');
  Object.assign(world.user('sam').coach_profile ?? {}, { timezone: 'America/Los_Angeles' });
  for (const zone of ['America/New_York', 'America/Phoenix', 'Pacific/Honolulu', 'Asia/Tokyo']) {
    world.db.sessions = []; world.inbox.length = 0;
    world.db.suppliedZones.set('jordan', zone);
    await world.book({ id: PRESS, starts: ['2027-01-05T07:30:00.000Z', '2027-01-12T07:30:00.000Z'] });
    say.push(`e ${zone}: ${world.inbox[0].body}`);
  }
  await world.close();
  process.stdout.write(`\nSAY ${say.slice(0, 60).join('\nSAY ')}\nSAY END\n`);
}, 240_000);
