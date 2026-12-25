// LS-1401-1 attack: an answer of Stripe that is cut, packed, long or no JSON.
import { createServer, type RequestListener, type Server } from 'http';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';

class LocalStripe extends StripeConnectApiService {
  protected override readonly stripeTimeoutMs = 400;
}

describe('LS-1401-1 the answer of Stripe', () => {
  const key = process.env.STRIPE_SECRET_KEY;
  const { fetch } = global;
  let server: Server;
  const standIn = async (answer: RequestListener) => {
    server = createServer(answer);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    Object.assign(global, {
      fetch: (url: string, init?: RequestInit) =>
        fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init),
    });
    return new LocalStripe();
  };
  beforeEach(() => void (process.env.STRIPE_SECRET_KEY = ['sk', 'test', 'standin1234'].join('_')));
  afterEach(async () => {
    Object.assign(global, { fetch });
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const json = { 'Content-Type': 'application/json' };

  it.each([200, 400, 404])(
    'number %s, and the line is cut in the middle of the body: never a refusal of Stripe, never an answer',
    async (status) => {
      const stripe = await standIn((_q, res) => {
        res.writeHead(status, { ...json, 'Content-Length': '400' });
        res.write('{"error":{"message":"No su');
        setTimeout(() => res.destroy(), 50);
      });
      const end = await stripe.retrieveDispute('dp_1').then(
        () => 'an answer',
        (err: { httpStatus?: number }) => err.httpStatus ?? 'unknown',
      );
      expect(end).toBe('unknown');
    },
  );
  it('a packed answer with a long body comes through whole', async () => {
    const id = 'x'.repeat(300_000);
    const stripe = await standIn((_q, res) => {
      res.writeHead(200, { ...json, 'Content-Encoding': 'gzip' });
      res.end(gzipSync(JSON.stringify({ id })));
    });
    await expect(stripe.retrieveDispute('dp_1')).resolves.toEqual({ id });
  });
  it('a page instead of JSON, with an error number: the number is kept', async () => {
    const stripe = await standIn((_q, res) => void res.writeHead(502).end('<html>Bad gateway</html>'));
    await expect(stripe.retrieveDispute('dp_1')).rejects.toMatchObject({ httpStatus: 502 });
  });
  it('ten answers that hang at once each end at the limit', async () => {
    const stripe = await standIn((_q, res) => {
      res.writeHead(200, json);
      res.write('{');
    });
    const began = Date.now();
    const ends = await Promise.allSettled([...Array(10)].map(() => stripe.retrieveDispute('dp_1')));
    expect(ends.every((end) => end.status === 'rejected')).toBe(true);
    expect(Date.now() - began).toBeLessThan(2_000);
  });
});
