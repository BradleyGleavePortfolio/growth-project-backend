import type { ArgumentsHost } from '@nestjs/common';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { wordsToKeep } from '../src/packages/message-words';

/** What leaves the server for a refused text, through the real filter. */
const answer = (typed: string) => {
  let sent: { status?: number; body?: Record<string, unknown> } = {};
  const response = {
    status: (status: number) => ({ json: (body: Record<string, unknown>) => (sent = { status, body }) }),
  };
  const request = { method: 'POST', url: '/v1/x', headers: {}, route: { path: '/v1/x' } };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
  } as unknown as ArgumentsHost;
  try {
    wordsToKeep(typed);
  } catch (e) {
    new HttpExceptionFilter().catch(e, host);
  }
  return sent;
};
/** The rule of the phone (src/types/common.ts errorMessage), for an answer below 500. */
const alertText = (body: Record<string, unknown> | undefined) =>
  typeof body?.message === 'string' ? body.message : 'Please try again.';

it('LO-R2 2: the alert on the phone holds the whole sentence', () => {
  const { status, body } = answer('Hey {cleitnname}');
  process.stdout.write(`LO2 envelope | ${JSON.stringify(body)}\n`);
  expect(status).toBe(400);
  expect(body?.word).toBe('{cleitnname}');
  expect(alertText(body)).toBe(
    "{cleitnname} cannot be filled in. Write {first name} for the client's name, or take the brackets out.",
  );
});
