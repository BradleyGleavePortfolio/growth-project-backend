// COACH-ROMAN-CLIENT-BE, point a: which client a coach means, found in code from the names and the words alone.

import { late } from './coach-world';

type Client = { id: string; name: string };
type Found = { kind: string; client: Client; question: string };
type Finder = { findCoachClient(clients: Client[], message: string, asked?: boolean): Found };

const roster = (...names: string[]) => names.map((name) => ({ id: name, name }));
/** The name that was found, the question back, or null when nobody is named. */
const found = (names: string[], message: string, asked = false): string | null => {
  const hit = late<Finder>('context/roman-coach-client').findCoachClient(
    roster(...names),
    message,
    asked,
  );
  return hit.kind === 'one' ? hit.client.name : hit.kind === 'unclear' ? hit.question : null;
};

describe('COACH-ROMAN-CLIENT-BE: one client by name', () => {
  const TEAM = [
    'Sarah Kim',
    'Ben Ode',
    'Will Stone',
    'Mark Lund',
    'José Núñez',
    "Mia O'Neil",
    'Ana-Lena Voss',
  ];
  it.each<[string, string | null]>([
    ['How is Sarah doing?', 'Sarah Kim'],
    ["what about sarah's week", 'Sarah Kim'],
    ['what about Sarah\u2019s week', 'Sarah Kim'],
    ['SARAH KIM', 'Sarah Kim'],
    ['and Kim?', 'Sarah Kim'],
    ['Sarah Kim: is Kim on track?', 'Sarah Kim'],
    ['How is Jose doing', 'José Núñez'],
    ['nunez, last week', 'José Núñez'],
    ['how is oneil', "Mia O'Neil"],
    ["O'Neil's weight", "Mia O'Neil"],
    ['ana lena voss please', 'Ana-Lena Voss'],
    // Everyday words that are names too.
    ['Will Sarah train today', 'Sarah Kim'],
    ['will Mark be fine', 'Mark Lund'],
    ['How is Will doing?', 'Will Stone'],
    ['will this work', null],
    ['Will this work', null],
    ['Fine. Will it rain?', null],
    ['WILL THIS WORK', null],
    ['WHAT WILL WORK', null],
    ['how is will stone', 'Will Stone'],
    ['mark the last set', null],
    // Not a whole word.
    ['the benefits of a kimono', null],
    ['How do I price a package?', null],
    ['', null],
  ])('%j finds %j', (message, name) => expect(found(TEAM, message)).toBe(name));

  it.each<[string[], string, string | null]>([
    [['Sarah'], 'how is sarah', 'Sarah'],
    [['Sarah', 'Sarah Kim'], 'how is Sarah Kim', 'Sarah Kim'],
    [['', '  ', '!!'], 'how is Sarah', null],
    [[], 'how is Sarah', null],
    [['Sarah Ann Kim', 'Sarah Kim Jr.'], 'Sarah Ann Kim', 'Sarah Ann Kim'],
    [['Sarah Ann Kim', 'Sarah Lee'], 'Sarah Kim', 'Sarah Ann Kim'],
    // The second Kim here is no Kim Berg, and the second Sarah no other Sarah.
    [['Sarah Ann Kim', 'Kim Berg'], 'how is Sarah Kim', 'Sarah Ann Kim'],
    [['Sarah Ann Kim', 'Sarah Lee'], 'how is Sarah Ann', 'Sarah Ann Kim'],
    [['Sarah Kim', 'Sarah Bell'], 'How is Sarah Kim? Did Sarah train?', 'Sarah Kim'],
    [['Sarah Kim Jr.'], 'how is Kim', 'Sarah Kim Jr.'],
    [['\u0141ukasz Nowak'], 'how is lukasz', '\u0141ukasz Nowak'],
    [['Kim B'], 'what is plan b', null],
    // First name before last name.
    [['Kim Berg', 'Sarah Kim'], 'how is Kim', 'Kim Berg'],
    // The coach speaks to Roman and of the coach's own work.
    [['Roman Diaz'], 'Hey Roman, how do I plan a deload?', null],
    [['Roman Diaz'], 'How is Roman Diaz?', 'Roman Diaz'],
    [['Coach'], 'as a coach, what should i do', null],
    [['Coach'], 'How is Coach doing?', 'Coach'],
    [['Al I'], 'what can I do', null],
    [['Jasmine Rice'], 'chicken with rice', null],
    [['Max Berg'], 'what is a good max squat', null],
    [['Max Berg'], 'what is the squat of Max', 'Max Berg'],
  ])('%j: %j finds %j', (names, message, name) => expect(found(names, message)).toBe(name));
});

describe('COACH-ROMAN-CLIENT-BE: words that are names too', () => {
  it.each<[string[], string, string | null]>([
    // A thing, a time or a unit, also with a capital letter.
    [['John Smith'], 'squats on the Smith, or free?', null],
    [['John Smith'], 'granny Smith apples or berries', null],
    [['John Smith'], 'How is John on the Smith machine?', 'John Smith'],
    [['Quick Vale'], 'Did the Quick Workout save?', null],
    [['Faith Hill'], 'program hill sprints', null],
    [['Monday Okoro'], 'What should I do on Monday?', null],
    [['Monday Okoro'], 'Is Monday, Wednesday and Friday a good split?', null],
    [['Sunday Ade'], "What goes into this Sunday's run?", null],
    [['May Lee'], 'Plan a deload in May', null],
    [['May Lee'], 'A test on the bike, May 5?', null],
    [['May Lee'], 'How is May doing?', 'May Lee'],
    [['Min Park'], 'rest 2 min between sets', null],
    [['Cal Reed'], 'how many cal in rice', null],
    [['Min Park'], 'how is min', 'Min Park'],
    // The whole message, the name with 's, and the full name.
    [['Mark Lund'], 'Mark?', 'Mark Lund'],
    [['May Lee'], "May's week?", 'May Lee'],
    [['Will Stone'], "Will's numbers last week", 'Will Stone'],
    [['Grace Poe'], "grace's week", 'Grace Poe'],
    [['Grace'], 'Grace', 'Grace'],
    [['Max'], 'max', 'Max'],
    [['John Smith'], 'how is john smith', 'John Smith'],
    [['Grace'], 'how is grace', null],
    [['An Vo'], 'an', null],
    [['Kim B'], 'B', null],
    [['Roman Diaz'], 'Roman?', null],
    [['Roman Diaz'], "Roman's advice?", null],
    [['Ann Day'], "one day's rest", null],
    [['How Li'], "How's the week?", null],
  ])('%j: %j finds %j', (names, message, name) => expect(found(names, message)).toBe(name));
});

describe('COACH-ROMAN-CLIENT-BE: terms of the gym and the season that hold a name', () => {
  it.each<[string, string, string | null]>([
    ['John Smith', 'How do I do a Smith row?', null],
    ['John Smith', 'Are Smith rows good for the back?', null],
    ['John Smith', 'Do you like the incline Smith press?', null],
    ['John Smith', 'Smith incline press or dumbbells?', null],
    ['John Smith', 'How many reps on Smith squats?', null],
    ['John Smith', 'a Smith lunge or a free one', null],
    ['John Smith', 'Is the Smith bar lighter?', null],
    ['John Smith', 'Smith deadlifts or free ones?', null],
    ['John Smith', 'Smith split squats?', null],
    ['John Smith', 'Smith hip thrusts?', null],
    ['John Smith', 'Smith calf raises for volume?', null],
    ['John Smith', 'How is Smith doing?', 'John Smith'],
    ['John Smith', "Smith's row numbers?", 'John Smith'],
    ['Leroy Black', 'Any ideas for Black Friday?', null],
    ['Leroy Black', 'How did Black do on Friday?', 'Leroy Black'],
    ['Chance Moore', 'Any chance of gaining muscle in a deficit?', null],
    ['Chance Moore', 'Any news of Chance?', 'Chance Moore'],
  ])('%s: %j finds %j', (name, message, want) => expect(found([name], message)).toBe(want));
});

describe('COACH-ROMAN-CLIENT-BE: half a name beside another name is somebody else', () => {
  it.each<[string, string | null]>([
    ['How is Sarah Miller doing?', null],
    ['How is Sarah-Jane doing?', null],
    ['How is Sarah May doing?', null],
    ['how is Tom Kim', null],
    ['Tom Kim?', null],
    ['How is Sarah B doing?', null],
    // The client's own other half, a sentence start, a small word, a day, and the end of a name.
    ['How is Sarah K doing?', 'Sarah Kim'],
    ['How is Kim Sarah?', 'Sarah Kim'],
    ['Review Sarah', 'Sarah Kim'],
    ['Deload Sarah next week?', 'Sarah Kim'],
    ['Did Sarah PR yesterday?', 'Sarah Kim'],
    ["Is Sarah's Upper day done?", 'Sarah Kim'],
    ['Is Kim ok?', 'Sarah Kim'],
    ['Mrs Kim, how is she?', 'Sarah Kim'],
    ['Hi Roman Sarah skipped again', 'Sarah Kim'],
    ['On Monday Sarah skipped', 'Sarah Kim'],
    ['In May Sarah lost 3 lb', 'Sarah Kim'],
    ['Sarah Monday or Tuesday?', 'Sarah Kim'],
    ['Is Sarah OK?', 'Sarah Kim'],
    ["What about Sarah's Monday session?", 'Sarah Kim'],
    ['How is Sarah? Ben asked', 'Sarah Kim'],
    ['I coach Sarah\nHow is it going', 'Sarah Kim'],
    ['How Is Sarah Doing Today', 'Sarah Kim'],
    ['HOW IS SARAH MILLER', 'Sarah Kim'],
  ])('%j finds %j', (message, name) => expect(found(['Sarah Kim'], message)).toBe(name));

  it('two of three names, also without capital letters, are that client and no other', () => {
    const names = ['Ana Maria Lopez', 'Ana Bell', 'Ben Lopez'];
    expect(found(names, 'how is ana maria')).toBe('Ana Maria Lopez');
    expect(found(names, 'how is ana lopez')).toBe('Ana Maria Lopez');
  });

  it('takes the letter behind a first name for the last name', () => {
    expect(found(['Sarah Kim', 'Sarah Bell'], 'How is Sarah B?')).toBe('Sarah Bell');
    expect(found(['Sarah Kim', 'Sarah Bell'], 'Tom Kim', true)).toBeNull();
  });
});

describe('COACH-ROMAN-CLIENT-BE: the questions back', () => {
  it.each<[string[], string, string]>([
    [
      ['Sarah Kim', 'Sarah Bell'],
      'How is Sarah?',
      'You have two clients called Sarah: Sarah Bell and Sarah Kim. Which one do you mean?',
    ],
    [
      ['Ben Kim', 'Ana Kim', 'Lee Kim'],
      'kim',
      'You have three clients called Kim: Ana Kim, Ben Kim and Lee Kim. Which one do you mean?',
    ],
    [
      ['Sarah Kim', 'sarah kim'],
      'Sarah Kim',
      "You have two clients called Sarah Kim. The names are the same, and each one's page in Clients shows the numbers.",
    ],
    [
      ['Sarah', 'Sarah Kim'],
      'How is Sarah?',
      'You have two clients called Sarah: Sarah and Sarah Kim. Which one do you mean?',
    ],
    [
      ['Sarah Kim', 'Ben Ode'],
      'Compare Sarah and Ben',
      'I look at one client at a time. Sarah or Ben first?',
    ],
    [
      ['Sarah Kim', 'Sarah Bell'],
      'Sarah Kim or Sarah Bell?',
      'I look at one client at a time. Sarah Kim or Sarah Bell first?',
    ],
    [
      ['Sarah Kim', 'Ben Ode', 'Ana Voss'],
      'Sarah, Ben, Ana',
      'I look at one client at a time. Sarah, Ben or Ana first?',
    ],
    [
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((last) => `Alex ${last}on`),
      'alex',
      'You have seven clients called Alex: Alex Aon, Alex Bon, Alex Con, Alex Don, Alex Eon and 2 more. Which one do you mean?',
    ],
  ])('%j: %j', (names, message, question) => expect(found(names, message)).toBe(question));

  it('takes the short answer to its own question, also an everyday word or the client with one name', () => {
    expect(found(['Sarah Kim', 'Sarah Bell'], 'Kim', true)).toBe('Sarah Kim');
    expect(found(['Sarah Long', 'Sarah Bell'], 'long', true)).toBe('Sarah Long');
    expect(found(['Sarah', 'Sarah Kim'], 'sarah', true)).toBe('Sarah');
    expect(found(['Sarah Long', 'Sarah Bell'], 'how long is a deload', true)).toBeNull();
  });

  it.each<[string, string | null]>([
    ['i mean bell', 'Sarah Bell'],
    ['I mean Bell', 'Sarah Bell'],
    ['Bell, how is the food', 'Sarah Bell'],
    ['the Kim one', 'Sarah Kim'],
    ['kim please', 'Sarah Kim'],
    ['bell please', 'Sarah Bell'],
    ['the bell one', 'Sarah Bell'],
    ['bell today', 'Sarah Bell'],
    ['Bell today', 'Sarah Bell'],
    ['Sorry Bell.', 'Sarah Bell'],
    ['no, i meant kim', 'Sarah Kim'],
    ["it's Bell", 'Sarah Bell'],
    ['start with bell', 'Sarah Bell'],
    ['the bell is loud', null],
    ['i mean the bell is loud', null],
    ['I mean Tom Kim', null],
    ['Tom Bell, how is the food', null],
  ])('and so with words round it: %j is %j', (message, want) => {
    expect(found(['Sarah Kim', 'Sarah Bell'], message, true)).toBe(want);
  });

  it('those words answer nothing when no question was asked', () => {
    expect(found(['Sarah Kim', 'Sarah Bell'], 'i mean bell')).toBeNull();
    expect(found(['Sarah Kim', 'Sarah Bell'], 'Bell, how is the food')).toBeNull();
  });

  it('finds one Alex among 100 clients, four of them called Alex', () => {
    const many = Array.from({ length: 96 }, (_, i) => `Person${i} Last${i}`);
    const names = [...many, 'Alex Moss', 'Alex Hale', 'Alex Reid', 'Alex Dunn'];
    expect(found(names, 'how is alex')).toBe(
      'You have four clients called Alex: Alex Dunn, Alex Hale, Alex Moss and Alex Reid. Which one do you mean?',
    );
    expect(found(names, "alex reid's food")).toBe('Alex Reid');
    expect(found(names, 'person7 last week')).toBe('Person7 Last7');
  });
});
