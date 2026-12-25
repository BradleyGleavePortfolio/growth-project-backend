/**
 * PACKAGE-WORDS-BE, points 12 to 15: the client's first name in a package's own message. Saving goes through the
 * real PackageContentsService (attach and patch, caption and title), sending through the real
 * AutoMessageAssetResolver, with a small stand-in for the database. Clients Maya and Mary Ann are made up.
 * "pin:" cases are green on main and must stay green; the others are red there.
 */
import { pickErrorDetails } from '../src/filters/error-details';
import { AutoMessageAssetResolver } from '../src/packages/asset-resolvers/auto-message.resolver';
import type { AssignableAssetMaterialiseInput } from '../src/packages/asset-resolvers/assignable-asset-resolver.interface';
import { PackageContentsService } from '../src/packages/package-contents.service';
import { stub } from './utils/trial-fakes';

type Texts = { display_caption?: string | null; display_title?: string | null };
type Refusal = { status: number; error: string; code?: string; message: string; word?: string };

const saved: Array<Record<string, unknown>> = [];
const old = {
  id: 'piece',
  asset_type: 'auto_message',
  display_title: null,
  display_caption: 'Old',
};
let row: Record<string, unknown> = old;
const db: Record<string, unknown> = {
  coachPackageContent: {
    findFirst: async () => row,
    create: async ({ data }: { data: Record<string, unknown> }) => (saved.push(data), data),
    update: async ({ data }: { data: Record<string, unknown> }) => (saved.push(data), data),
  },
  workoutProgram: { findFirst: async () => null },
  workoutPlan: { findFirst: async () => null },
  coachMediaAsset: { findFirst: async () => null },
  $executeRaw: async () => 1,
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
};
const contents = new PackageContentsService(
  stub(db),
  stub({ requireOwnedPackage: async () => ({}) }),
  stub({ getHeadCoachIdForSubCoach: async () => null }),
  stub({}),
);
const attach = (texts: Texts, piece: Record<string, unknown> = {}) =>
  contents.attach('kim', 'kim', 'pkg', {
    asset_type: 'auto_message',
    asset_id: 'message',
    cadence_kind: 'immediate',
    cadence_payload: {},
    ...texts,
    ...piece,
  });
const patch = (texts: Texts) => contents.patch('kim', 'pkg', 'piece', texts);
const refused = (call: Promise<unknown>): Promise<Refusal> =>
  call.then(
    () => stub<Refusal>('saved'),
    (e: { getStatus(): number; getResponse(): object }) =>
      stub<Refusal>({ status: e.getStatus(), ...e.getResponse() }),
  );

beforeEach(() => {
  saved.length = 0;
  row = old;
});

describe('saving a message', () => {
  it.each([
    ...['{first name}', '{first_name}', '{firstname}', '{name}', '{client name}', '{clientname}'],
    ...['{client_first_name}', '{{first_name}}', '{ First Name }', '{FIRST NAME}'],
    ...['[name]', '[first name]', '[client name]', '[Name]'],
  ])(
    '12, 13: "Hey %s" is kept as "Hey {first_name}", in the text and in the title',
    async (word) => {
      const typed = { display_caption: `Hey ${word}`, display_title: `Hey ${word}` };
      const kept = { display_caption: 'Hey {first_name}', display_title: 'Hey {first_name}' };
      await attach(typed);
      await patch(typed);
      expect(saved).toEqual([expect.objectContaining(kept), kept]);
    },
  );

  it.each([
    ['{cleitnname}', '{cleitnname}'],
    ['{plan name}', '{plan name}'],
    ['{{plan}}', '{plan}'],
    ['[{plan}]', '{plan}'],
  ])('13: "Hey %s" is refused by its word, and nothing is saved', async (typed, word) => {
    const refusal = {
      status: 400,
      error: 'MESSAGE_WORD_UNKNOWN',
      word,
      message: `${word} cannot be filled in. Write {first name} for the client's name, or take the brackets out.`,
    };
    const text = `Hey ${typed}`;
    const calls = [
      attach({ display_caption: text }),
      attach({ display_caption: 'Hey', display_title: text }),
      patch({ display_caption: text }),
      patch({ display_title: text }),
    ];
    const answers = await Promise.all(calls.map(refused));
    expect(answers).toEqual(calls.map(() => expect.objectContaining(refusal)));
    expect(saved).toEqual([]);
    // The app gets the word: the error filter lets it through.
    const [{ code, ...body }] = answers;
    expect(pickErrorDetails(400, code, body)).toEqual({ word });
  });

  it('13 pin: of two words nobody can fill in, each is named in its turn', async () => {
    const word = async (text: string) => (await refused(attach({ display_caption: text }))).word;
    expect(await word('{plan} for {cleitnname}')).toBe('{plan}');
    expect(await word('plan for {cleitnname}')).toBe('{cleitnname}');
    expect(saved).toEqual([]);
  });

  it.each(['[call me]', 'a { b', 'a } b', '{}', '{ }'])('13 pin: "%s" stays', async (typed) => {
    await attach({ display_caption: typed });
    expect(saved).toEqual([expect.objectContaining({ display_caption: typed })]);
  });

  it('13: 2,000 letters and a title of 200 are counted as typed, not as kept', async () => {
    const texts = (n: number, t: number) => ({
      display_caption: `{name}${'x'.repeat(n - 6)}`,
      display_title: `{name}${'x'.repeat(t - 6)}`,
    });
    await attach(texts(2000, 200));
    expect(saved).toEqual([
      expect.objectContaining({
        display_caption: `{first_name}${'x'.repeat(1994)}`,
        display_title: `{first_name}${'x'.repeat(194)}`,
      }),
    ]);
    const over = [await refused(attach(texts(2001, 200))), await refused(attach(texts(2000, 201)))];
    expect(over.map((r) => r.status)).toEqual([400, 400]);
  });

  it('13 pin: the title of any other piece keeps its brackets', async () => {
    row = { ...old, asset_type: 'workout_plan' };
    await patch({ display_title: 'Week {1} [name]' });
    expect(saved).toEqual([{ display_title: 'Week {1} [name]' }]);
  });

  it.each(['workout_plan', 'workout_program', 'pdf'])(
    "15 pin: 'check_in' on a %s is refused as an unknown thing",
    async (asset_type) => {
      const answer = await refused(attach({}, { asset_type, asset_id: 'check_in' }));
      expect([answer.status, answer.error, saved.length]).toEqual([404, 'ASSET_NOT_FOUND', 0]);
    },
  );
});

describe('sending a message', () => {
  /** What the chat gets for a kept text, for a client with this name (null: no row for the client). */
  const sent = async (text: string, name: string | null, email = 'maya.lopez@example.com') => {
    const bodies: string[] = [];
    const resolver = new AutoMessageAssetResolver(
      stub({
        sendAsCoach: async (_coach: string, _client: string, payload: { body: string }) => {
          bodies.push(payload.body);
          return { id: 'm1' };
        },
      }),
      stub({ resolve: async () => ({ actingCoachId: 'kim' }) }),
      stub({ user: { findUnique: async () => (name === null ? null : { name, email }) } }),
    );
    const input = { clientId: 'maya', coachId: 'kim', assetId: 'message', displayCaption: text };
    await resolver.materialise(stub<AssignableAssetMaterialiseInput>(input));
    return bodies;
  };

  it.each([
    ['Hey {first_name}! Today', 'Maya Lopez', 'Hey Maya! Today'],
    ['Hey {first_name}! Today', 'Mary Ann Reed', 'Hey Mary! Today'],
    ['Hey {first_name}! Today', '$& Smith', 'Hey $&! Today'],
    ['Hey {first_name}! Today', 'x'.repeat(200), `Hey ${'x'.repeat(60)}! Today`],
    ['Hey {first_name}! Today', '{first_name} Lopez', 'Hey {first_name}! Today'],
    ['{first_name}, a word: {first_name}', 'Maya', 'Maya, a word: Maya'],
    // A piece kept before this change: the same spellings are filled in, anything else goes out as typed.
    ['Hi [Name], see {plan} [call me]', 'Maya', 'Hi Maya, see {plan} [call me]'],
  ])('14: "%s" to %s reads "%s"', async (text, name, reads) => {
    expect(await sent(text, name)).toEqual([reads]);
  });

  it.each([
    ['Hey {first_name}! Today', 'Hey there! Today'],
    ['HI {first_name}', 'HI there'],
    ['Oh hello {first_name}.', 'Oh hello there.'],
    ['Good morning {first_name},', 'Good morning there,'],
    ['{first_name}, how did it go?', 'How did it go?'],
    ['Day one done. {first_name}, how did it go?', 'Day one done. How did it go?'],
    ['How did it go, {first_name}?', 'How did it go?'],
    ['Well done {first_name}!', 'Well done!'],
    ['I saw {first_name} today.', 'I saw today.'],
    ['Welcome.\n\n{first_name}, ready?', 'Welcome.\n\nReady?'],
    ['\u{1F4AA} {first_name}, how did it go?', '\u{1F4AA} How did it go?'],
    ['{first_name} \u{1F44B} how did it go?', '\u{1F44B} How did it go?'],
    ['{first_name} - rest today', 'Rest today'],
    ['Day 3: {first_name}, rest today', 'Day 3: rest today'],
    ["{first_name}'s day 3", 'Day 3'],
    ['Hi {first_name}, day 3! {first_name}, rest today', 'Hi there, day 3! Rest today'],
    ['{first_name}', 'there'],
    ['{first_name}!', 'there!'],
  ])('14: no name, "%s" reads "%s"', async (text, reads) => {
    // An empty name, a blank one, an email address, the part before its at sign, no row at all.
    const names = ['', '  ', 'maya.lopez@example.com', 'maya.lopez', null];
    const all = await Promise.all(names.map((name) => sent(text, name)));
    expect(all).toEqual(names.map(() => [reads]));
  });

  it('14: a long row of brackets, dots or spaces does not hold up a purchase', async () => {
    const began = Date.now();
    for (const mark of ['{', '.', ' ']) {
      expect((await sent(`a${mark.repeat(100_000)}b {name}`, null))[0]).not.toContain('first_name');
    }
    expect(Date.now() - began).toBeLessThan(2000);
  });
});
