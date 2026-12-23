// @ts-nocheck
/** Review of #1376: the readable line as a client gets it, around both clock changes, in zones that are hard to say. */
import { ANA, ASK, HEAD, offerWorld, onMonday } from './utils/time-offer-world';

afterEach(() => jest.useRealTimers());

const CASES: Array<[string, string, string[]]> = [
  ['America/Los_Angeles', '2026-10-05T15:00:00Z', ['2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z', '2026-11-01T10:30:00Z']],
  ['America/New_York', '2027-03-08T15:00:00Z', ['2027-03-14T06:30:00Z', '2027-03-14T07:00:00Z', '2027-03-15T13:00:00Z']],
  ['Asia/Kolkata', '2026-10-05T15:00:00Z', ['2026-10-08T18:00:00Z']],
  ['Australia/Lord_Howe', '2026-10-05T15:00:00Z', ['2026-10-08T18:00:00Z', '2026-10-09T18:00:00Z', '2026-10-10T18:00:00Z']],
  ['Pacific/Kiritimati', '2026-10-05T15:00:00Z', ['2026-12-31T12:00:00Z']],
];

it.each(CASES)('%s', async (zone, now, starts) => {
  onMonday();
  jest.setSystemTime(new Date(now));
  const w = offerWorld();
  for (const u of w.db.users) if (u.id === HEAD) u.coach_profile = { ...(u.coach_profile ?? {}), timezone: zone, booking_min_notice_minutes: 5, booking_window_days: 365 };
  const client = w.db.users.find((u) => u.id === ANA);
  client.timezone = zone;
  client.profile = { ...(client.profile ?? {}), timezone: zone };
  w.db.availability = [];
  for (let d = 0; d < 7; d++) w.db.addWindow(HEAD, d, 0, 1440, null);
  const sent = await w.send(starts.map((s) => new Date(s).toISOString()), { session_type_id: ASK });
  // eslint-disable-next-line no-console
  console.log(`LS-L ${zone}\n${sent.body}`);
  const lines = String(sent.body).split('\n').filter((l) => /\d:\d\d/.test(l));
  expect(lines).toHaveLength(starts.length);
  expect(new Set(lines).size).toBe(starts.length);
  expect(sent.body).not.toMatch(/\b(we|us|our)\b|!|undefined|null|Invalid/i);
});
