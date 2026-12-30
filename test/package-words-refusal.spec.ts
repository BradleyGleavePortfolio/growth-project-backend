/**
 * PACKAGE-WORDS-BE, the refusal of a word nobody can fill in. The phone shows the server's sentence as it is, so the
 * sentence has to name a way out that any build of the app has: what to write, never a button. Both seats of review
 * round 1 asked for the first case; the second holds the spelling the sentence names to what the server fills in.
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

it('the refusal names a way out that exists: what to write, not a button the app does not have', () => {
  const said = refusal('Hey {cleitnname}');
  expect(said).toContain('{cleitnname} cannot be filled in.');
  expect(said).toContain('{first name}');
  expect(said).not.toMatch(/\bTap\b/);
});

it('pin: the spelling the refusal should name is one the server fills in', () => {
  expect(wordsToKeep('Hey {first name}')).toBe('Hey {first_name}');
});
