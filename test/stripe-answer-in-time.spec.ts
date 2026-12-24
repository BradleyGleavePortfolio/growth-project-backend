// DISPUTE-MENDS-BE (AUDIT LS C2 of #1383): the time limit of a call to Stripe covers the whole answer.
// A server on this machine stands in for Stripe; nothing leaves it.
import { createServer, type RequestListener, type Server } from 'http';
import type { AddressInfo } from 'net';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';

const LIMIT_MS = 300;

/** The real client with its real `fetchImpl`, sent to the stand-in, with a short time limit. */
class LocalStripe extends StripeConnectApiService {
  protected override readonly stripeTimeoutMs = LIMIT_MS;
}

describe('an answer of Stripe that starts and does not end', () => {
  const key = process.env.STRIPE_SECRET_KEY;
  const { fetch } = global;
  let server: Server | undefined;

  const standIn = async (answer: RequestListener) => {
    server = createServer(answer);
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    // The address in the client is Stripe's: only here it becomes the stand-in's.
    Object.assign(global, {
      fetch: (url: string, init?: RequestInit) =>
        fetch(url.replace(/^https:\/\/api\.stripe\.com/, `http://127.0.0.1:${port}`), init),
    });
    return new LocalStripe();
  };
  beforeEach(() => void (process.env.STRIPE_SECRET_KEY = ['sk', 'test', 'standin1234'].join('_')));
  afterEach(async () => {
    Object.assign(global, { fetch });
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
    server?.closeAllConnections();
    await new Promise((done) => (server ? server.close(done) : done(undefined)));
    server = undefined;
  });

  it.each<[string, (res: Parameters<RequestListener>[1]) => unknown]>([
    ['only the head', (res) => res.flushHeaders()],
    ['the head and half of the body', (res) => res.write('{"id":"dp_1","sta')],
  ])('%s comes, and then nothing: the call ends at its limit', async (_case, start) => {
    const stripe = await standIn((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      start(res);
    });
    const began = Date.now();
    const waited = new Promise((done) => setTimeout(() => done('still waiting'), LIMIT_MS * 10));
    const ended = stripe.retrieveDispute('dp_1').then(
      () => 'an answer',
      // Inside jest the abort is an error of another realm, so the client cannot name it; outside it does.
      (err: { stripeCode?: string; name: string }) => err.stripeCode ?? err.name,
    );
    const end = await Promise.race([ended, waited]);
    expect(['request_timeout', 'AbortError']).toContain(end);
    expect(Date.now() - began).toBeLessThan(LIMIT_MS * 5);
  });

  it('a whole answer in time comes through as it is', async () => {
    const stripe = await standIn((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"id":"dp_1",');
      setTimeout(() => res.end('"status":"won"}'), LIMIT_MS / 3);
    });
    await expect(stripe.retrieveDispute('dp_1')).resolves.toEqual({ id: 'dp_1', status: 'won' });
  });

  it('a refusal keeps its number, its reason and the mark of an old answer', async () => {
    const stripe = await standIn((_req, res) => {
      res.writeHead(402, { 'Content-Type': 'application/json', 'Idempotent-Replayed': 'true' });
      res.end('{"error":{"message":"No","code":"card_declined","type":"card_error"}}');
    });
    await expect(stripe.retrieveDispute('dp_1')).rejects.toMatchObject({
      ...{ httpStatus: 402, stripeCode: 'card_declined', idempotentReplayed: true },
    });
  });

  it.each([204, 500])('an empty answer with number %s stays an empty answer', async (status) => {
    const stripe = await standIn((_req, res) => void res.writeHead(status).end());
    const answer = stripe.retrieveDispute('dp_1');
    if (status === 204) await expect(answer).resolves.toBeNull();
    else await expect(answer).rejects.toMatchObject({ httpStatus: 500 });
  });
});
