// LO lens probe on the payment lock: every way to write the four addresses, with every method, sent raw
// over HTTP to the two real controllers behind the real guard, plus a stand-in that answers every other
// address. What the guard lets through must be one of the four handlers, about the caller's own rows.
import 'reflect-metadata';
import * as http from 'http';
import type { AddressInfo } from 'node:net';
import { All, Controller, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { DunningLockoutGuard } from '../src/checkout/dunning-v2/dunning-lockout.guard';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { MessagesSafetyController } from '../src/messages-safety/messages-safety.controller';
import { MessagesSafetyService } from '../src/messages-safety/messages-safety.service';
import { ClientPackagesController } from '../src/packages/packages.controller';
import { PackagesService } from '../src/packages/packages.service';
import { TrialUsageService } from '../src/packages/trials/trial-usage.service';
import { PrismaService } from '../src/prisma.service';

const COACH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LOCKED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

@Controller()
class Neighbour {
  @All('*splat')
  any() {
    return { neighbour: true };
  }
}

describe('LO: the lock and the router read the four addresses the same way', () => {
  let app: INestApplication;
  let port = 0;
  const calls: string[] = [];
  const prior = process.env.FEATURE_DUNNING_V2;

  beforeAll(async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    const db = {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          calls.push(`coach ${where.id}`);
          return where.id === COACH ? { id: COACH, name: 'Kim', profile: null } : null;
        },
      },
      clientPurchase: { findMany: async () => [] },
      dunningState: { findFirst: async () => ({ id: 'ds', purchase_id: 'cp' }) },
    };
    const safety = {
      blockUser: async (me: string, id: string) => (calls.push(`block ${me} ${id}`), { ok: 'block' }),
      unblockUser: async (me: string, id: string) => (calls.push(`unblock ${me} ${id}`), { ok: 'unblock' }),
      listBlocks: async (me: string) => (calls.push(`list ${me}`), [{ ok: 'list' }]),
      reportMessage: async () => (calls.push('report'), { ok: 'report' }),
    };
    const signIn = {
      canActivate: (ctx: ExecutionContext) => {
        ctx.switchToHttp().getRequest().user = { id: LOCKED, role: 'student', coach_id: COACH };
        return true;
      },
    };
    const module = await Test.createTestingModule({
      controllers: [MessagesSafetyController, ClientPackagesController, Neighbour],
      providers: [
        { provide: MessagesSafetyService, useValue: safety },
        { provide: PrismaService, useValue: db },
        { provide: AuditService, useValue: { write: async () => undefined } },
        { provide: AnalyticsService, useValue: { capture: () => undefined } },
        { provide: PackagesService, useValue: { listPublicForCoach: async () => (calls.push('packages'), []) } },
        { provide: TrialUsageService, useValue: { offersForClient: async () => new Map() } },
        { provide: APP_GUARD, useValue: signIn },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: DunningLockoutGuard },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => {
    await app?.close();
    if (prior === undefined) delete process.env.FEATURE_DUNNING_V2;
    else process.env.FEATURE_DUNNING_V2 = prior;
  });

  const send = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end();
    });

  const FOUR: Array<[string, string]> = [
    ['POST', `/api/users/${COACH}/block`],
    ['DELETE', `/api/users/${COACH}/block`],
    ['GET', '/api/users/blocks'],
    ['GET', '/api/v1/clients/me/coach'],
  ];
  const enc = (s: string, i: number) =>
    s.slice(0, i) + '%' + s.charCodeAt(i).toString(16).padStart(2, '0') + s.slice(i + 1);

  it('what gets through is one of the four, for the caller, whatever the spelling', async () => {
    const paths = new Set<string>();
    for (const [, p] of FOUR) {
      const tails = ['', '/', '//', '/.', '/..', '/x', '/../me', '%2f', '%2F', '%00', '%0a', '%20', '.json', ';a=b', '?x=1', '?', '??', '?/../..', ',', '*', '(.*)', '/%2e%2e', '%3f', '%23', '\\', '\\..', '+', '/block', '/packages', '/packages/p1'];
      for (const t of tails) paths.add(p + t);
      for (let i = 1; i < p.length; i += 1) paths.add(enc(p, i));
      for (let i = 1; i < p.length; i += 1) if (p[i] === '/') {
        paths.add(p.slice(0, i) + '/' + p.slice(i));
        paths.add(p.slice(0, i) + '/.' + p.slice(i));
        paths.add(p.slice(0, i) + '/x/..' + p.slice(i));
      }
      paths.add(p.toUpperCase());
      paths.add('/' + p);
      paths.add('http://x.example.com' + p);
      paths.add(p.replace('/api/', '/api/v1/'));
      paths.add(p.replace('/api/', '/api/v2/'));
      paths.add(p.replace('/api/', '/api/api/'));
      paths.add(p.replace('/api/', '/api/admin/'));
      paths.add(p.replace('/api/v1/', '/api/'));
      paths.add(p.replace(COACH, 'me'));
      paths.add(p.replace(COACH, COACH.replace(/-/g, '')));
      paths.add(p.replace(COACH, `{${COACH}}`));
      paths.add(p.replace(COACH, `urn:uuid:${COACH}`));
      paths.add(p.replace(COACH, `${COACH},${LOCKED}`));
      paths.add(p.replace(COACH, `${COACH}/${LOCKED}`));
      paths.add(p.replace('/me/', `/${COACH}/`));
      paths.add(p.replace('/me/', '/me%2f../'));
    }
    const open: string[] = [];
    let sent = 0;
    for (const path of paths)
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        calls.length = 0;
        const { status, text } = await send(method, path, { 'x-http-method-override': 'POST' });
        sent += 1;
        if (status === 403) {
          expect(calls).toEqual([]);
          continue;
        }
        // Not 403: the address is no address of ours (400/404), one of the four, or the stand-in.
        const what = text.includes('neighbour') ? 'NEIGHBOUR' : `${status} ${calls.join('+')}`;
        open.push(`${method} ${path} -> ${what}`);
      }
    console.log(`sent ${sent}, not locked:\n${open.sort().join('\n')}`);
    const real = open.filter((l) => !l.includes('NEIGHBOUR') && !/-> (400|404) $/.test(l));
    for (const line of real) {
      expect(line).toMatch(
        new RegExp(
          `-> (201 block ${LOCKED} ${COACH}|200 unblock ${LOCKED} ${COACH}|200 list ${LOCKED}|200 coach ${COACH})$`,
          'i',
        ),
      );
      expect(line).toMatch(/^(POST|DELETE) .*\/users\/[0-9a-f-]{36}\/block(\?.*)? ->|^GET .*\/users\/blocks(\?.*)? ->|^GET .*\/v1\/clients\/me\/coach(\?.*)? ->/i);
    }
    expect(real.length).toBeGreaterThanOrEqual(FOUR.length * 2);
    // The stand-in is reached only with the version segment moved: addresses the server does not mount.
    for (const l of open.filter((x) => x.includes('NEIGHBOUR')))
      expect(l).toMatch(/^(POST|DELETE) \/api\/v1\/users\/|^GET \/api\/v1\/users\/blocks |^GET \/api\/clients\/me\/coach /);
  }, 60000);
});
