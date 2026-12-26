/**
 * The traces of the error reporter carry the same trimmed request fields as its error reports.
 *
 * Part 1 asks a real server (fixtures/sentry-trace-fields.cjs) and reads what the reporter would
 * send. Part 2 puts one made-up value in every place of an event, known to the SDK today or not.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { ErrorEvent, Event } from '@sentry/node';
import { buildSentryOptions, SentryTransactionEvent } from '../../src/observability/sentry-config';

type Report = { type: string; event: Event; trace?: { transaction?: string } };
type Answer = { status: number; items: Report[] };

describe('what a real server sends to the reporter', () => {
  let run: Record<string, Answer> & { seen: string[] };
  const kept = (name: string, type: string) =>
    run[name].items.filter((item) => item.type === type).map((item) => item.event);
  /** The trace of the request itself, not of a local stand-in it called. */
  const own = (name: string) =>
    kept(name, 'transaction').filter(({ contexts }) => {
      return contexts?.trace?.op === 'http.server' && !contexts.trace.parent_span_id;
    })[0];
  const madeUp = (value: unknown) => [
    ...new Set(JSON.stringify(value).match(/made-up-[a-z-]+|203\.0\.113\.9/g) ?? []),
  ];

  beforeAll(() => {
    const file = join(__dirname, 'fixtures/sentry-trace-fields.cjs');
    const limits = { timeout: 110_000, maxBuffer: 32 * 1024 * 1024 };
    const result = spawnSync(process.execPath, [file], { encoding: 'utf8', ...limits });
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    run = JSON.parse(result.stdout);
  }, 120_000);

  it('gets every request and every report of the five cases', () => {
    expect(run.seen.slice(0, 5).sort()).toEqual(
      ['/auth/v1/user', '/axios', '/chat/completions', '/fetch', '/v1/messages'].sort(),
    );
    const names = ['ok', 'fail', 'odd', 'own', 'early'];
    expect(names.map((name) => run[name].status)).toEqual([201, 500, 500, 201, 400]);
    expect(names.map((name) => kept(name, 'event').length)).toEqual([0, 1, 1, 1, 0]);
    expect(names.every((name) => own(name))).toBe(true);
  });

  it('a trace tells the route, the method, the status, the duration and the release', () => {
    const trace = own('ok');
    expect(trace).toMatchObject({ transaction: 'POST /probe/ok/:id', release: 'release-1' });
    expect(Number(trace.timestamp)).toBeGreaterThan(Number(trace.start_timestamp));
    expect(trace.request).toEqual({
      method: 'POST',
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/probe\/ok\/:id$/),
    });
    expect(trace.contexts?.response).toEqual({ status_code: 201 });
    expect(trace.contexts?.trace).toMatchObject({
      op: 'http.server',
      status: 'ok',
      data: {
        'http.method': 'POST',
        'http.route': '/probe/ok/:id',
        'http.target': '/probe/ok/:id',
        'http.response.status_code': 201,
      },
    });
    expect(trace.tags).toMatchObject({ service: 'growth-project-backend', runtime: 'node' });
    // The facts the reporter samples by travel beside the trace.
    const sent = run.ok.items.find(({ event }) => event.event_id === trace.event_id);
    expect(sent?.trace?.transaction).toBe('POST /probe/ok/:id');
  });

  it('a trace tells which outgoing request, model call and Redis command took how long', () => {
    const spans = (own('ok').spans ?? []).map((span) => [span.op, span.description]);
    const told = spans.map(([op, text]) => `${op} ${text?.replace(/:\d+\//, '/')}`);
    expect(told).toEqual(
      expect.arrayContaining([
        'http.client POST http://127.0.0.1/fetch/:id',
        'http.client POST http://127.0.0.1/axios/:id',
        'http.client GET http://127.0.0.1/auth/v1/user',
        'gen_ai.chat chat model-x',
        'db.redis redis-get',
      ]),
    );
  });

  it.each(['ok', 'fail', 'odd', 'own', 'early'])('the traces of case "%s" stay trimmed', (name) => {
    // The whole item: the facts beside the trace name it too.
    expect(madeUp(run[name].items.filter((item) => item.type === 'transaction'))).toEqual([]);
  });

  it.each(['fail', 'odd', 'own'])('the error report of case "%s" stays trimmed', (name) => {
    expect(madeUp(run[name].items.filter((item) => item.type !== 'transaction'))).toEqual([]);
  });

  it('an error whose message is not text still gives its own report', () => {
    const [report] = kept('odd', 'event');
    expect(report.exception?.values?.map(({ type }) => type)).toEqual(['Error']);
    expect(report.tags).toMatchObject({ 'http.path': '/probe/odd/:id' });
  });

  it('a request that met no route is named without its address', () => {
    expect(own('early').transaction).toBe('POST /[unmatched]');
    const sent = run.early.items.find(({ event }) => event.event_id === own('early').event_id);
    expect(sent?.trace?.transaction).toBe('POST /[unmatched]');
  });
});

const VALUE = 'made-up-value';
const HEADERS = {
  authorization: `Bearer ${VALUE}`,
  AUTHORIZATION: VALUE,
  Cookie: `a=${VALUE}`,
  'X-Api-Key': VALUE,
  'x-brand-new': VALUE,
};
const ATTRIBUTES = {
  'http.request.header.authorization': VALUE,
  'http.request.header.x_brand_new': VALUE,
  'http.request.header.cookie.a': VALUE,
  'http.response.header.set_cookie': VALUE,
  'http.request.body.data': VALUE,
  'http.client_ip': VALUE,
  'url.query': VALUE,
  'db.query.text': `get ${VALUE}`,
  'gen_ai.request.messages': VALUE,
  authorization: VALUE,
  cookie: VALUE,
  brand_new: VALUE,
};
const LINKS = [{ span_id: 'c', trace_id: 'd', attributes: ATTRIBUTES }];
const TRACE = { span_id: 'a', trace_id: 'b' };
const SPAN = {
  ...TRACE,
  start_timestamp: 1,
  op: 'http.client',
  description: 'GET https://v.test/x',
};
/** Facts beside the trace: the name of a caller's trace stays, a field of its own does not. */
const FACTS = { transaction: 'Home', ...{ brand_new: VALUE } };
const PERSON = `/people/${VALUE}%40example.test`;
const PLACES: Array<[string, Partial<Event>]> = [
  ['request.headers', { request: { headers: HEADERS } }],
  ['request.cookies', { request: { cookies: { a: VALUE } } }],
  ['request.data as text', { request: { data: VALUE } }],
  ['request.data as an object', { request: { data: { password: VALUE } } }],
  ['request.query_string', { request: { query_string: `token=${VALUE}` } }],
  ['request.env', { request: { env: { REMOTE_ADDR: VALUE } } }],
  ['request.url', { request: { url: `https://api.test/join/${VALUE}?token=${VALUE}` } }],
  [
    'the attributes of the trace',
    { contexts: { trace: { ...TRACE, data: ATTRIBUTES, links: LINKS } } },
  ],
  ['the attributes of a span', { spans: [{ ...SPAN, data: ATTRIBUTES, links: LINKS }] }],
  ['the path of an outgoing call', { spans: [{ ...SPAN, data: { 'url.path': PERSON } }] }],
  [
    'the text of an outgoing call',
    { spans: [{ ...SPAN, description: `GET https://v.test${PERSON}`, data: {} }] },
  ],
  ['the notes of the SDK', { sdkProcessingMetadata: { normalizedRequest: { headers: HEADERS } } }],
  ['the facts beside the trace', { sdkProcessingMetadata: { dynamicSamplingContext: FACTS } }],
  ['the response', { contexts: { response: { status_code: 200, headers: HEADERS } } }],
  ['a context of its own', { contexts: { brand_new: { token: VALUE } } }],
  ['tags', { tags: { authorization: VALUE, brand_new: VALUE } }],
  ['extra', { extra: { token: VALUE } }],
  ['logentry.params', { logentry: { message: 'it failed', params: [VALUE] } }],
  ['breadcrumbs', { breadcrumbs: [{ message: VALUE, data: { 'http.query': VALUE } }] }],
  ['user', { user: { ip_address: VALUE, email: VALUE } }],
];

describe('one made-up value in every place of an event', () => {
  const options = buildSentryOptions('https://public@example.invalid/1', { NODE_ENV: 'test' });

  it.each(PLACES)('a trace leaves out %s', async (_place, part) => {
    const event: SentryTransactionEvent = { ...part, type: 'transaction', transaction: 'GET /x' };
    const out = await options.beforeSendTransaction?.(event, {});
    expect(out?.type).toBe('transaction');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('an outgoing address keeps its host and its plain words', async () => {
    const url = `https://v.test:8443/v1/pay_items/${VALUE}-1/files/x.json/Ab?token=${VALUE}`;
    const event: SentryTransactionEvent = { type: 'transaction', transaction: `GET ${url}` };
    event.spans = [{ ...SPAN, description: `GET ${url}`, data: { 'url.full': url } }];
    const out = await options.beforeSendTransaction?.(event, {});
    const kept = 'https://v.test:8443/v1/pay_items/:id/files/x.json/:id';
    expect(out?.transaction).toBe(`GET ${kept}`);
    expect(out).toMatchObject({
      spans: [{ description: `GET ${kept}`, data: { 'url.full': kept } }],
    });
  });

  it.each(PLACES)('an error report leaves out %s', async (_place, part) => {
    const event: ErrorEvent = { ...part, type: undefined, message: 'it failed' };
    const out = await options.beforeSend?.(event, {});
    expect(out?.message).toBe('it failed');
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it.each([
    [`Headers.append: "${VALUE}\nx" is an invalid header value.`],
    [`refused: Bearer ${VALUE}-long-enough`],
    [`refused eyJhbGciOiJIUzI1NiJ9.${VALUE}.c2lnbmF0dXJl`],
  ])('an error text keeps its words without a sign-in value (%#)', async (text) => {
    const event: ErrorEvent = { type: undefined, exception: { values: [{ value: text }] } };
    const out = await options.beforeSend?.(event, {});
    expect(out?.exception?.values?.[0].value).toMatch(/^(Headers\.append|refused).*\[REDACTED\]/);
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });
});
