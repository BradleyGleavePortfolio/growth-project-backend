/** STEP-1200, never merged: what the phone sends now, through the server's own pipe, DTO, service and sentences. */
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { UpdateBookingOptionsDto } from '../src/scheduling/dto/scheduling.dto';
import { SchedulingBookingOptionsService } from '../src/scheduling/scheduling-booking-options.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }); // as in main.ts
const COACH: ActorContext = { id: 'coach-1', role: 'coach', email: null, coach_id: null };
const NAMES = ['min_notice_minutes', 'booking_window_days', 'buffer_before_minutes', 'buffer_after_minutes', 'daily_max_sessions', 'cancel_notice_hours'] as const;
const START = { min_notice_minutes: 720, booking_window_days: 60, buffer_before_minutes: 0, buffer_after_minutes: 15, daily_max_sessions: 8, cancel_notice_hours: 24 };
const OTHER = { min_notice_minutes: 60, booking_window_days: 90, buffer_before_minutes: 5, buffer_after_minutes: 20, daily_max_sessions: null, cancel_notice_hours: 48 };

async function server() {
  const db = new SchedulingFakeDb();
  db.addUser({ id: 'coach-1', name: 'Coach Kim', role: 'coach' });
  const svc = new SchedulingBookingOptionsService(asPrisma(db));
  const patch = async (body: object) => {
    const dto: UpdateBookingOptionsDto = await pipe.transform(JSON.parse(JSON.stringify(body)), { type: 'body', metatype: UpdateBookingOptionsDto });
    const view = await svc.updateMyBookingOptions(COACH, dto);
    return Object.fromEntries(NAMES.map((name) => [name, view[name]]));
  };
  expect(await patch(START)).toEqual(START);
  return patch;
}

it('every one of the 64 parts of the six rules, none of them too: what is sent is taken, what is not sent stays', async () => {
  for (let bits = 0; bits < 64; bits += 1) {
    const patch = await server();
    const part = Object.fromEntries(NAMES.filter((_n, i) => bits & (1 << i)).map((name) => [name, OTHER[name]]));
    expect(await patch(part)).toEqual({ ...START, ...part });
  }
});

it('two saves of one rule each, the second from a page that knew nothing of the first: both stand', async () => {
  const patch = await server();
  await patch({ buffer_after_minutes: 20 });
  expect(await patch({ cancel_notice_hours: 48 })).toEqual({ ...START, buffer_after_minutes: 20, cancel_notice_hours: 48 });
});

it('the one refusal across two rules names Minimum notice, whichever of the two was sent', async () => {
  const said = async (first: object, second: object) => {
    const patch = await server();
    await patch(first);
    const err = await patch(second).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    return (err as BadRequestException).getResponse();
  };
  const both = [await said({ min_notice_minutes: 2880 }, { booking_window_days: 1 }), await said({ booking_window_days: 1 }, { min_notice_minutes: 2880 })];
  for (const body of both) expect(body).toMatchObject({ code: 'INVALID_BOOKING_OPTIONS', message: 'Minimum notice (2 days) must be shorter than how far ahead clients may book (1 day).' });
});
