/**
 * SEVERAL-CLIENTS-BE: the coach routes for one and for several clients over HTTP, with the API's own validation
 * pipe and role guards; only the login is a stand-in (`authorization: <user id> <role>`).
 */
import { type ExecutionContext, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CoachDailyMealPlansController } from '../../src/real-meal-plans/real-meal-plans.controller';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { WorkoutBuilderController } from '../../src/workout-builder/workout-builder.controller';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';

/** The answer of POST .../assignments/several, as the phone reads it. */
export interface SeveralAnswer {
  results: Array<{
    client_id: string;
    status: string;
    code?: string;
    message?: string;
    assignment_id?: string;
    also_on?: { name: string; ends_on: string | null } | null;
    held?: { starts_on: string; ends_on: string | null };
  }>;
  summary: { total: number; assigned: number; already_assigned: number; failed: number };
}

export async function severalClientsApp(
  meals: RealMealPlansService,
  builder: WorkoutBuilderService,
) {
  const canActivate = (ctx: ExecutionContext) => {
    const req = ctx.switchToHttp().getRequest();
    const [id, role] = req.headers.authorization.split(' ');
    return (req.user = { id, role });
  };
  const module = await Test.createTestingModule({
    controllers: [CoachDailyMealPlansController, WorkoutBuilderController],
    providers: [
      { provide: RealMealPlansService, useValue: meals },
      { provide: WorkoutBuilderService, useValue: builder },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate })
    .compile();
  const nest = module.createNestApplication({ logger: false });
  const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
  nest.useGlobalPipes(new ValidationPipe(strict));
  await nest.listen(0, '127.0.0.1');
  const at = await nest.getUrl();
  const post = async <T = SeveralAnswer>(by: string, path: string, body: object, key = '') => {
    const headers = { 'content-type': 'application/json', authorization: `${by} coach` };
    if (key) Object.assign(headers, { 'idempotency-key': key });
    const sent = { method: 'POST', headers, body: JSON.stringify(body) };
    const res = await fetch(`${at}${path}`, sent);
    const data: T = await res.json();
    return { status: res.status, data };
  };
  return { post, close: () => nest.close() };
}

/** Each result as "status" or "status:code", in the order of the answer. */
export const outcomes = (a: SeveralAnswer) =>
  a.results.map((r) => (r.code ? `${r.status}:${r.code}` : r.status));
