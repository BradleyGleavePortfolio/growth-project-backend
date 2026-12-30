import {
  memberFirstName,
  memberFullName,
  savedNameOrNull,
} from '../../src/community/member-display-name';

// NAMES-SMALL-BE: a saved name that is an address reads as "Member", as none does.
describe('the name of a person in the community', () => {
  it.each<[string, string | null | undefined, string, string, string | null]>([
    ['a name of two words', ' Dana  Whitfield ', 'Dana', 'Dana  Whitfield', 'Dana  Whitfield'],
    ['a name of one word', 'Cher', 'Cher', 'Cher', 'Cher'],
    ['an at sign that is no address', 'Dana @home', 'Dana', 'Dana @home', 'Dana @home'],
    ['none', null, 'Member', 'Member', null],
    ['blank', '  ', 'Member', 'Member', null],
    ['an address', 'dana@example.test', 'Member', 'Member', null],
    ['an address, padded, in capitals', ' DANA@EXAMPLE.TEST ', 'Member', 'Member', null],
    ['an address behind a name', 'Dana dana@example.test', 'Member', 'Member', null],
    ['an address before a name', 'dana@example.test Whitfield', 'Member', 'Member', null],
  ])('%s', (_what, saved, first, full, orNull) => {
    expect([memberFirstName(saved), memberFullName(saved)]).toEqual([first, full]);
    expect(savedNameOrNull(saved, true)).toBe(orNull);
  });
});
