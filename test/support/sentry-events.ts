// What leaves the server for Sentry: the real client with the app's own options and filter. Only the
// transport is a double, so nothing is sent.
import * as Sentry from '@sentry/node';
import { buildSentryOptions } from '../../src/observability/sentry-config';
import { stub } from '../utils/trial-fakes';

type Row = Record<string, any>;

/** Starts the client for this file, and reads the events since the last look (without its stamps). */
export function sentryEvents(): () => Promise<Row[]> {
  let sent: Row[] = [];
  beforeAll(() => {
    Sentry.init({
      ...buildSentryOptions('https://public@example.invalid/1', {
        NODE_ENV: 'test',
        SENTRY_RELEASE: 'release-1',
      }),
      defaultIntegrations: false,
      tracesSampleRate: 0,
      transport: () => ({
        send: async (envelope) => {
          for (const [header, item] of envelope[1])
            if (header.type === 'event') sent.push(stub(item));
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    });
  });
  beforeEach(() => {
    sent = [];
  });
  afterAll(() => Sentry.close());
  return async () => {
    await Sentry.flush(2000);
    const out = sent.map(({ event_id: _id, timestamp: _at, sdk: _sdk, ...event }) =>
      JSON.parse(JSON.stringify(event)),
    );
    sent = [];
    return out;
  };
}
