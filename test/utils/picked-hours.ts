/**
 * QUIET-ZERO: nobody has quiet hours unless they picked them. The suites about a push that waits overnight give the
 * person these: 21:00 to 08:00, the window every push had before.
 */
export const HOURS_21_TO_8 = { start: '21:00', end: '08:00' };
export const PICKED_21_TO_8 = {
  quiet_hours_enabled: true,
  quiet_hours_start: HOURS_21_TO_8.start,
  quiet_hours_end: HOURS_21_TO_8.end,
};
