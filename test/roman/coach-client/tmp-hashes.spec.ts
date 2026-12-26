import { createHash } from 'node:crypto';
import { buildRomanSystemPrompt } from '../../../src/roman/roman.prompts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
it('hashes', () => {
  const v0 = { quipsInSession: 0, exclamationUsed: false };
  const v1 = { quipsInSession: 2, exclamationUsed: true, lastTurnHadQuip: true };
  const clientData = '<client_data as_of="2026-09-30">{"first_name":"Test"}</client_data>';
  expect({
    client_plain: sha(buildRomanSystemPrompt({ surface: 'client', voice: v0 })),
    coach_plain: sha(
      buildRomanSystemPrompt({
        surface: 'coach',
        voice: v1,
        subjectContext: 'Weekly brief for the coach.',
      }),
    ),
    client_data: sha(
      buildRomanSystemPrompt({
        surface: 'client',
        voice: v0,
        routerHint: 'Hint line.',
        clientData,
      }),
    ),
    client_unavailable: sha(
      buildRomanSystemPrompt({ surface: 'client', voice: v1, clientDataUnavailable: true }),
    ),
  }).toEqual({});
});
