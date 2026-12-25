import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { LANDING_PUBLIC_PREFIX_EXCLUDE } from '../src/landing-pages/public-route-prefix';

// LS lens probe for growth-project-mobile#1275, never merge: the phone's list against what the real app mounts.
const list = readFileSync(join(__dirname, 'ls-1275-list.txt'), 'utf8').trim().split('\n').slice(1);
const main = readFileSync(join(__dirname, '../src/main.ts'), 'utf8');

describe('LS 1275: the list is what the server mounts', () => {
  jest.setTimeout(120_000);
  let app: INestApplication;
  let url = '';
  let mounted: string[] = [];

  beforeAll(async () => {
    const at = main.indexOf('exclude: [');
    const literal = main.slice(at + 'exclude: '.length, main.indexOf('\n    ],', at) + 6);
    const { RequestMethod } = require('@nestjs/common');
    const exclude = new Function('LANDING_PUBLIC_PREFIX_EXCLUDE', 'RequestMethod', `return ${literal}`)(
      LANDING_PUBLIC_PREFIX_EXCLUDE,
      RequestMethod,
    );
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication();
    app.setGlobalPrefix('api', { exclude });
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    const ex = app.getHttpAdapter().getInstance();
    const stack = (ex.router ?? ex._router).stack;
    const out = new Set<string>();
    for (const layer of stack) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        const p = String(layer.route.path)
          .replace(/:[A-Za-z_][A-Za-z0-9_]*(\([^)]*\))?/g, ':id')
          .replace(/\/+$/, '');
        out.add(`${m === '_all' ? 'ALL' : m.toUpperCase()} ${p || '/'}`);
      }
    }
    mounted = [...out].sort();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it('counts', () => {
    console.log(`LSCOUNT mounted ${mounted.length} list ${list.length}`);
    expect(mounted.length).toBeGreaterThan(900);
  });

  it('has no line that is not mounted', () => {
    expect(list.filter((r) => mounted.includes(r) === false)).toEqual([]);
  });

  it('misses no mounted route', () => {
    expect(mounted.filter((r) => list.includes(r) === false)).toEqual([]);
  });

  const ID = '7f9c2a4e-1b3d-4c5e-8f6a-0b1c2d3e4f50';
  const call = async (method: string, path: string) =>
    (
      await fetch(`${url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      })
    ).status;

  it.each([
    ['GET', '/api/check-ins/ask'],
    ['GET', '/api/coach/card'],
    ['PATCH', '/api/coach/card'],
    ['GET', '/api/scheduling/coach/bookings/dates'],
    ['POST', '/api/scheduling/coach/bookings'],
    ['GET', '/api/scheduling/coach/calendar/month'],
    ['POST', `/api/coach/clients/${ID}/messages/done`],
    ['POST', `/api/coach/clients/${ID}/messages/photos/upload-url`],
    ['POST', '/api/messages/photos/upload-url'],
  ])('new line %s %s asks for a sign-in (mounted)', async (m, p) => {
    expect(await call(m, p)).toBe(401);
  });

  it.each([
    ['POST', `/api/v1/coach/programs/${ID}/weeks/${ID}/copy`],
    ['POST', `/api/v1/coach/programs/${ID}/weeks/copy/undo`],
    ['PUT', '/api/v1/wearables/samples/weights'],
    ['POST', `/api/coach/clients/${ID}/plan-days/move`],
    ['GET', '/api/bloodwork/panels'],
    ['GET', '/api/sub-coaches'],
  ])('absent line %s %s answers 404', async (m, p) => {
    expect(await call(m, p)).toBe(404);
  });
});
