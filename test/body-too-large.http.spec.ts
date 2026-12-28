/**
 * COMMUNITY-GUARDS-BE: a body over the server's limit is the caller's mistake: 413 in the shape of every other error,
 * on every route, and no report to Sentry. Over real HTTP: the body parser throws before any route is known.
 */
import 'reflect-metadata';
import { Body, Controller, type INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';

const captured = jest.fn();
jest.mock('@sentry/node', () => ({
  withScope: (report: (scope: object) => void) =>
    report({ setTag: () => undefined, setExtra: () => undefined }),
  captureException: (...a: unknown[]) => captured(...a),
}));

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: { text?: string }) {
    return { length: body.text?.length ?? 0 };
  }
}

describe('a body that is too large', () => {
  let app: INestApplication;
  let url = '';

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    // As src/main.ts makes the app.
    app = mod.createNestApplication({ rawBody: true, logger: false });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
  });

  const text = 'a'.repeat(200 * 1024);
  const post = async (path: string, body: string, type = 'application/json') => {
    const res = await fetch(url + path, {
      method: 'POST',
      body,
      headers: { 'content-type': type },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it.each(['/echo', '/a/route/that/does/not/exist'])(
    'answers 413 on %s, as other errors read',
    async (path) => {
      const res = await post(path, JSON.stringify({ text }));
      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        statusCode: 413,
        message: expect.any(String),
        error: 'Payload Too Large',
        timestamp: expect.any(String),
        path,
      });
      expect(captured).not.toHaveBeenCalled();
    },
  );

  it('answers 413 to a form that is too large', async () => {
    const res = await post('/echo', `text=${text}`, 'application/x-www-form-urlencoded');
    expect([res.status, res.body.statusCode]).toEqual([413, 413]);
  });

  it('a body within the limit still goes through, and broken JSON stays a 400', async () => {
    expect(await post('/echo', '{"text":"ok"}')).toEqual({ status: 201, body: { length: 2 } });
    expect((await post('/echo', '{"text":')).status).toBe(400);
  });
});
