/**
 * LS round 1 on PACKAGE-WORDS-BE. A coach who types a word nobody can fill in reads the server's sentence as it is
 * (the phone shows `message` of a refused save). It has to name a way out the coach has: the app has no button
 * "Add first name", so the sentence must not send the coach to it, and it should say what to write in its place.
 */
import { wordsToKeep } from '../src/packages/message-words';

it('the refusal names a way out that exists: what to write, not a button the app does not have', () => {
  let said = '';
  try {
    wordsToKeep('Hey {cleitnname}');
  } catch (e) {
    said = (e as { getResponse(): { message: string } }).getResponse().message;
  }
  expect(said).toContain('{cleitnname} cannot be filled in.');
  expect(said).not.toMatch(/Tap Add first name/);
  expect(said).toContain('{first name}');
});
