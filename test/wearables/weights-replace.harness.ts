/**
 * HEALTH-WEIGHT-GONE-BE: the real samples controller, ingestion service, roles guard, error filter
 * and Roman interceptor over HTTP. Only the check of the sign-in token is replaced: the header
 * x-test-user names a row of `User`. The plain spec and the live one share it.
 */
import {
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { RomanContextInvalidationInterceptor } from '../../src/roman/context/roman-context-invalidation';
import { IngestionService } from '../../src/wearables/ingestion/ingestion.service';
import { WearableSamplesController } from '../../src/wearables/samples/wearable-samples.controller';
import { WearableSamplesService } from '../../src/wearables/samples/wearable-samples.service';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
const NOW_MINUTE = Math.floor(Date.now() / MINUTE) * MINUTE;
/** A whole minute, `days` days and `minutes` minutes ago. */
export const ago = (days: number, minutes = 0) =>
  new Date(NOW_MINUTE - days * DAY - minutes * MINUTE);

export type Wire = Record<string, unknown>;

/** One weight as the phone's normalizer writes it. */
export const weight = (connectionId: string, at: Date, value: number, more: Wire = {}): Wire => ({
  connectionId,
  provider: 'APPLE_HEALTHKIT',
  metric: 'BODY_WEIGHT_KG',
  bucket: 'HEALTH_FITNESS',
  value,
  unit: 'kg',
  startAt: at.toISOString(),
  endAt: at.toISOString(),
  ...more,
});

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

export interface Harness {
  app: INestApplication;
  send: (who: string | null, method: string, path: string, body?: unknown) => Promise<Answer>;
  /** PUT /v1/wearables/samples/weights */
  put: (who: string | null, body: unknown) => Promise<Answer>;
}

export async function openHarness(
  db: PrismaService,
  findUser: (id: string) => Promise<unknown>,
): Promise<Harness> {
  const auth = {
    async canActivate(ctx: ExecutionContext) {
      const req = ctx.switchToHttp().getRequest();
      const id = req.headers['x-test-user'];
      const user = typeof id === 'string' ? await findUser(id) : null;
      if (!user) throw new UnauthorizedException();
      req.user = user;
      return true;
    },
  };
  const ingestion = new IngestionService(db);
  const module = await Test.createTestingModule({
    controllers: [WearableSamplesController],
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: IngestionService, useValue: ingestion },
      { provide: WearableSamplesService, useValue: new WearableSamplesService(db, ingestion) },
      { provide: APP_INTERCEPTOR, useClass: RomanContextInvalidationInterceptor },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(auth)
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.useGlobalGuards(auth, new RolesGuard(new Reflector()));
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const send: Harness['send'] = async (who, method, path, body) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(who ? { 'x-test-user': who } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    app,
    send,
    put: (who, body) => send(who, 'PUT', '/v1/wearables/samples/weights', body),
  };
}
