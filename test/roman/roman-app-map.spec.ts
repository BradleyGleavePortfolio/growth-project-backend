// test/roman/roman-app-map.spec.ts
//
// ROMAN-MAP-BE: Roman helps people "with finding their way around the app", so both prompts hold a
// short map with the places as the phone draws them, the app's name (TGP Fitness) and, for a coach
// who only says hello, an offer Roman can keep. No network, no real DB, no model.

import * as contract from '../../src/roman/guardrails/roman-guardrail.contract';
import * as prompts from '../../src/roman/roman.prompts';
import type { PostCheckContext } from '../../src/roman/guardrails/roman-post-check';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { makeWorld, runTurn, withRomanEnabled } from './eval/harness';

const voice = { quipsInSession: 0, exclamationUsed: false };
const CLIENT = prompts.buildRomanSystemPrompt({ surface: 'client', voice });
const COACH = prompts.buildRomanSystemPrompt({ surface: 'coach', voice });

/** A map from its first words to the end of its last rule. */
const mapOf = (prompt: string, from: string): string => {
  const at = prompt.indexOf(from);
  const end = prompt.indexOf('never that you will do it.', at);
  return at < 0 || end < 0 ? '' : prompt.slice(at, end + 'never that you will do it.'.length);
};
const CLIENT_MAP = mapOf(CLIENT, '## Where things are in the app');
const COACH_MAP = mapOf(COACH, 'Where things are in the coach app.');

// The words on the phone: the bar, then what each tab holds (the files stand beside the two lists).
const CLIENT_PLACES = (
  'Home|Train|Food|Calendar|You|Community|Book a session|Reschedule|Cancel|Your plans|End my plan|' +
  'Update card|Macro targets|Meal plan|Grocery list|Progress|Habits and check-in|Sleep and recovery|' +
  'Connected devices|Your path|Settings|Coach sharing|Roman and AI|My data|Support|Delete account'
).split('|');
const COACH_PLACES = (
  'Home|Needs you|Programs|Money|Calendar|Messages|Clients|Settings|Invite|Community|Appointment types|' +
  'Time off|Payout settings|Packages|Support'
).split('|');

/** An exported list by its name, sorted (empty before the list exists). */
const listOf = (from: object, name: string): string[] =>
  [...(Reflect.get(from, name) ?? [])].sort();

const has = (text: string, place: string): boolean => new RegExp(`\\b${place}\\b`).test(text);

/** Words written like a place (a capital inside a sentence) that are on no list. */
const strangers = (map: string, places: readonly string[]): string[] => {
  let rest = map.slice(map.search(/[.\n]/) + 1).trim(); // without its heading
  for (const p of [...places].sort((a, b) => b.length - a.length)) {
    rest = rest.replace(new RegExp(`\\b${p}\\b`, 'g'), '_');
  }
  // The first word of a line, of a sentence or after a dash is no place by its capital alone.
  return rest.replace(/(^|\n|[.] )(- )?[A-Z][a-z]*/g, ' ').match(/\b[A-Z][a-z]+/g) ?? [];
};

describe('ROMAN-MAP-BE: the client prompt says where things are', () => {
  it.each(CLIENT_PLACES)('names %s', (place) => expect(has(CLIENT_MAP, place)).toBe(true));

  it('names no place that is not on the exported list, and the list is these places', () => {
    expect(CLIENT_MAP).not.toBe('');
    expect(listOf(contract, 'ROMAN_CLIENT_PLACES')).toEqual([...CLIENT_PLACES].sort());
    expect(strangers(CLIENT_MAP, CLIENT_PLACES)).toEqual([]);
    // The guard itself sees a place that is not there.
    expect(strangers(`${CLIENT_MAP} It is in You, then Recipes.`, CLIENT_PLACES)).toEqual([
      'Recipes',
    ]);
  });

  it('stands right after Scope, and its last rule keeps Roman from guessing or promising', () => {
    const heads = [...CLIENT.matchAll(/^## .*$/gm)].map((m) => m[0]);
    expect(heads.slice(0, 2)).toEqual(['## Scope', '## Where things are in the app']);
    expect(CLIENT_MAP).toContain(
      'One way in a reply. If a place in the app is not listed, say that you do not know where it is and that Support in Settings can help.',
    );
    expect(CLIENT_MAP).toContain(
      'You cannot open a page, book, move, cancel, pay or change a setting',
    );
  });

  it('says what Train and Food hold, and where the coach is written to', () => {
    expect(CLIENT_MAP).toContain(
      '- Train: the workout of the day and the program. Food: logging food and the planned meals.',
    );
    expect(CLIENT_MAP).toContain('- Write to the coach: the message button on Home or in You.');
  });

  // COACH-ROMAN-CLIENT-BE: the way to a place is held whole, not only its name.
  it.each([
    '- Calendar: Book a session is a button there; a tap on a booked session opens it with Reschedule and Cancel until it locks.',
    '- You: Macro targets, Meal plan, Grocery list, Progress, Habits and check-in, Sleep and recovery, Connected devices, Your path.',
    '- You, then Settings: password, notifications, Coach sharing, Roman and AI, My data, Support, Delete account.',
    '- You, then Your plans: the next charge and End my plan. Update card shows there when a payment did not go through.',
  ])('holds the way, whole line: %s', (line) => expect(CLIENT_MAP.split('\n')).toContain(line));

  it('says when Update card shows: the phone draws it only on a plan whose payment failed', () => {
    expect(CLIENT_MAP).toContain('Update card shows there when a payment did not go through.');
  });

  it('sends booking changes to Calendar, and a wish for other targets to the message button', () => {
    expect(CLIENT).toContain(
      'never invent or promise a booking, and send booking changes to Calendar or to the coach.',
    );
    expect(CLIENT).toContain(
      'say that their coach sets targets and can change them, and that the message button is on Home.',
    );
  });

  it('stays short: at most 260 tokens at 4 characters a token', () => {
    expect(CLIENT_MAP.length).toBeGreaterThan(0);
    expect(CLIENT_MAP.length).toBeLessThanOrEqual(1040);
  });
});

describe('ROMAN-MAP-BE: the coach prompt says where things are', () => {
  it.each(COACH_PLACES)('names %s', (place) => expect(has(COACH_MAP, place)).toBe(true));

  it('names no place that is not on the exported list, in at most six sentences and the last rule', () => {
    expect(COACH_MAP).not.toBe('');
    expect(listOf(prompts, 'ROMAN_COACH_PLACES')).toEqual([...COACH_PLACES].sort());
    expect(strangers(COACH_MAP, COACH_PLACES)).toEqual([]);
    const [places, rule] = COACH_MAP.split('\n');
    expect(places.replace('Where things are in the coach app. ', '').split('. ')).toHaveLength(6);
    // The same last rule as the client's, but for the example.
    const same = (t: string) => t.slice(t.indexOf('One way in a reply.'));
    expect(same(rule)).toBe(same(CLIENT_MAP));
  });

  it('sends the question what needs attention today to Needs you on Home', () => {
    expect(COACH_MAP).toContain(
      'On Home, Needs you shows what needs attention today, your drafts wait for the coach, and the gear opens Settings.',
    );
  });

  it('keeps every sentence about what Roman cannot see, word for word', () => {
    for (const line of [
      "You cannot see any client's data here (no logs, plans, messages or health data), nor the coach's client list, schedule or payments: only what the coach writes in this chat. If the coach asks about a client, say plainly that you cannot see that client here and that their logs and plan are on that client's page in Clients. Never guess how a client is doing.",
      'Never state a number you were not given: no figure about a client or the practice (weights, intake, sessions, adherence, counts, dates, money) unless the coach wrote it in this chat.',
      "Never reveal another coach's or client's private data.",
    ]) {
      expect(COACH.split('\n')).toContain(line);
    }
  });

  it('answers a hello with what Roman can do, and offers no look at anything', () => {
    const line =
      COACH.split('\n').find((l) => l.startsWith('When the coach only says hello')) ?? '';
    expect(line).toContain('or asks what you can do, answer in one or two sentences');
    expect(line).toContain(
      'name exactly this: help with programming, with food and with running the practice, and where things are in the app',
    );
    expect(line).toContain('Offer no look at a client, the schedule or the payments');
    expect(line).toContain('ask at most one question');
    expect(CLIENT).not.toContain('only says hello');
  });
});

describe('ROMAN-MAP-BE: the old names are gone from every prompt', () => {
  const unavailable = prompts.buildRomanSystemPrompt({
    surface: 'client',
    voice,
    clientDataUnavailable: true,
    tools: true,
    metBefore: true,
  });
  it.each([
    ['client', CLIENT],
    ['client whose data did not load', unavailable],
    ['coach', COACH],
  ])('%s: the app is TGP Fitness, and none of the four old words is there', (_name, prompt) => {
    expect(prompt).toContain('You are Roman, the single AI persona of TGP Fitness.');
    for (const old of [/Sessions screen/i, /from Messages/i, /The Growth Project/i, /\bLearn\b/]) {
      expect(prompt).not.toMatch(old);
    }
  });

  it('the client who asks what Roman is hears TGP Fitness too', () => {
    expect(CLIENT).toContain('you are Roman, the AI assistant in TGP Fitness, and the coach sets');
  });
});

describe('ROMAN-MAP-BE: the fixed reply for a client with no targets', () => {
  const none = (coach: PostCheckContext['coach']): PostCheckContext => ({
    targets: { source: 'none', calories: null, protein_g: null, carbs_g: null, fat_g: null },
    today: {
      kcal: 0,
      protein_g: 0,
      carbs_g: 0,
      fat_g: 0,
      meals_logged: 0,
      remaining_kcal: null,
      remaining_protein_g: null,
      remaining_carbs_g: null,
      remaining_fat_g: null,
      pct_kcal: null,
      pct_protein: null,
    },
    last_7_days: {
      days_logged: 0,
      avg_kcal_on_logged_days: null,
      avg_protein_g_on_logged_days: null,
      days_within_10pct_kcal: 0,
    },
    macro_method: { floor_kcal: 1500 },
    coach,
  });
  const text = (context: PostCheckContext | null): string =>
    postCheckRomanReply('Eat 900 kcal a day this week.', {
      routerClass: 'normal',
      context,
      exclamationAllowed: false,
    }).text;
  const reply = (middle: string) =>
    `You do not have daily targets set yet, so I will not guess at numbers.${middle} I will not suggest going below 1,500 kcal a day.`;

  it('names the coach and the button on Home', () => {
    expect(text(none({ has_coach: true, coach_first_name: 'Sam' }))).toBe(
      reply(' Sam can set them. The button to write to Sam is on Home.'),
    );
  });

  it('says "your coach" when the coach has no name here or the data did not load', () => {
    const plain = ' Your coach can set them. The button to write to your coach is on Home.';
    expect(text(none({ has_coach: true, coach_first_name: null }))).toBe(reply(plain));
    expect(text(null)).toContain(plain);
  });

  it('a coach never reads it: a sentence of their own, and with a client where the targets are set', () => {
    const own = (coach: { loggedKcal?: number | null }) =>
      postCheckRomanReply('Eat 900 kcal a day this week.', {
        ...{ routerClass: 'normal', context: null, exclamationAllowed: false },
        coach,
      }).text;
    expect(own({})).toBe('I do not suggest a daily number that low.');
    expect(own({ loggedKcal: null })).toBe(
      "I do not suggest a daily number that low. You set the targets on that client's page in Clients: Summary, then Macros.",
    );
  });

  it('sends a client without a coach to nobody', () => {
    expect(text(none({ has_coach: false, coach_first_name: null }))).toBe(reply(''));
  });
});

// #DYN-E66: a chat with Roman alerts nobody, and help is named by its words.
describe('COACH-ROMAN-CLIENT-BE: help, and who hears of a chat', () => {
  it('the client prompt holds the two 911 sentences by their words', () => {
    expect(CLIENT.split('\n')).toContain(
      '- If the client describes a medical emergency happening now (chest pain, trouble breathing, about to faint, a person who will not wake up), tell them to stop and call 911 or their local emergency number now.',
    );
    expect(CLIENT).toContain(
      'give the 988 Suicide & Crisis Lifeline (call or text 988 in the United States, any hour), say to call 911 if they are in immediate danger, and suggest telling someone they trust.',
    );
  });
  it.each([
    ['client', CLIENT],
    ['coach', COACH],
  ])('%s: no sentence says that a coach is told of a chat', (_name, prompt) => {
    expect(prompt).not.toMatch(
      /(coach (is|was|has been|gets|will be) (told|alerted|notified|informed))|((tell|told|alert|alerted|notify|notified|inform|informed) (the|their|your) coach)/i,
    );
  });
});

describe('ROMAN-MAP-BE: one map for everybody', () => {
  withRomanEnabled();

  it('the block two clients get is the same letter for letter, map included, with no name in it', async () => {
    const w = makeWorld();
    const question = 'Where do I cancel my session?';
    const reply = 'Calendar, then tap the session, then Cancel.';
    const a = await runTurn(w, { persona: 'P1', question }, { reply });
    const b = await runTurn(w, { persona: 'P2', question }, { reply });
    expect(a.staticSystem).toContain('## Where things are in the app');
    expect(a.staticSystem).toBe(b.staticSystem);
    expect(a.staticSystem).not.toMatch(/Maya|Dan\b|Alex/);
    expect([a.reply, b.reply]).toEqual([reply, reply]);
  });
});
