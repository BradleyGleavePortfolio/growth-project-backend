/**
 * LO round 1 on growth-project-backend 1405. The refusal of an unknown word names what the coach can do next. The
 * app a coach holds in v0.5 (phone main 610f6c3d, and every open phone change) has no "Add first name" to tap, and
 * the job that brings it, PACKAGE-DAYS-M, is not in v0.5. So the sentence has to say the way that works in any
 * build: writing {first name}.
 */
import { wordsToKeep } from '../src/packages/message-words';

const refusal = (typed: string): string => {
  try {
    wordsToKeep(typed);
  } catch (e) {
    return (e as { getResponse(): { message: string } }).getResponse().message;
  }
  return 'saved';
};

it('the refusal names a way out that the app of v0.5 has', () => {
  const said = refusal('Hey {cleitnname}');
  expect(said).toContain('{cleitnname}');
  expect(said).toContain('{first name}');
  expect(said).not.toMatch(/\bTap\b/);
});

it('pin: the spelling the refusal should name is one the server fills in', () => {
  expect(wordsToKeep('Hey {first name}')).toBe('Hey {first_name}');
});
