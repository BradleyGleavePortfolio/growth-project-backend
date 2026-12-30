/**
 * OWN-LIST-BE (#ALM-E170) - GET /exercises answers only from our own list.
 *
 * Runs over real HTTP with the production exception filter, so "status 200" is
 * what a phone would read. global.fetch is always a stub: nothing here ever
 * leaves the machine, and most cases check that nothing tried to.
 */
import 'reflect-metadata';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { ExerciseLibraryController } from '../src/exercise-library/exercise-library.controller';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { MEDICAL_CLAIM_PATTERN } from '../src/ai/gateway/workout-builder/training-safety.constants';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';

/** A row as the phone reads it. */
interface Row {
  id: string;
  name: string;
  aliases: string[];
  group: string;
  level: string;
  unit: string;
  per_side: boolean;
  bodyPart: string;
  equipment: string;
  target: string;
  secondaryMuscles: string[];
  injury_areas: string[];
  instructions: string[];
  gifUrl: string;
  coach_only?: boolean;
}
interface Page {
  items: Row[];
  nextCursor: string | null;
  total: number;
}
type Upstream = () => Promise<Response>;

const KEY = 'outside-key-for-tests';
const TOTAL = 392;
const GROUPS = { calisthenics: 128, compound: 108, isolation: 89, cardio: 26, mobility: 41 };

const answers =
  (body: unknown, status = 200): Upstream =>
  async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

let app: INestApplication | undefined;
let fetchStub: jest.SpyInstance;
let upstream: Upstream;

async function start(key = KEY): Promise<void> {
  const moduleRef = await Test.createTestingModule({
    controllers: [ExerciseLibraryController],
    providers: [
      ExerciseLibraryService,
      {
        provide: ConfigService,
        useValue: { get: (name: string) => (name === 'EXERCISEDB_API_KEY' ? key : undefined) },
      },
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
}

function get(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; etag?: string }> {
  const { port } = app!.getHttpServer().address() as AddressInfo;
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text, etag: res.headers.etag }));
      })
      .on('error', reject);
  });
}

async function search(params: Record<string, string | number> = {}): Promise<Page> {
  const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const { status, text } = await get(`/exercises/search?${query}`);
  expect({ status, text: status === 200 ? '' : text }).toEqual({ status: 200, text: '' });
  return JSON.parse(text) as Page;
}
const wholeList = async (): Promise<Row[]> => (await search({ limit: 500 })).items;
const names = (page: Page) => page.items.map((e) => e.name);
const cursorOf = (text: string) => Buffer.from(text).toString('base64url');
/** The list as the server holds it, read as plain data. */
const LIST = JSON.parse(JSON.stringify(SEED_EXERCISES)) as Row[];
const LIST_AT_LOAD = JSON.stringify(SEED_EXERCISES);

beforeEach(() => {
  upstream = answers([]);
  fetchStub = jest.spyOn(global, 'fetch').mockImplementation(() => upstream());
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// prettier-ignore
const FIRST_FIFTY = [
  `push-001 | Barbell Bench Press | chest | barbell | pectorals | triceps, front delts`,
  `push-002 | Incline Dumbbell Press | chest | dumbbell | pectorals | front delts, triceps`,
  `push-003 | Push Up | chest | body weight | pectorals | triceps, core`,
  `push-004 | Overhead Press | shoulders | barbell | front delts | triceps, upper chest`,
  `push-005 | Dumbbell Shoulder Press | shoulders | dumbbell | front delts | triceps, side delts`,
  `push-006 | Lateral Raise | shoulders | dumbbell | side delts | `,
  `push-007 | Triceps Pushdown | arms | cable | triceps | `,
  `push-008 | Skullcrusher | arms | barbell | triceps | `,
  `push-009 | Dip | chest | body weight | triceps | pectorals, front delts`,
  `push-010 | Cable Chest Fly | chest | cable | pectorals | `,
  `pull-001 | Pull Up | back | body weight | lats | biceps, mid back`,
  `pull-002 | Lat Pulldown | back | cable | lats | biceps`,
  `pull-003 | Barbell Row | back | barbell | mid back | lats, biceps`,
  `pull-004 | Dumbbell Row | back | dumbbell | lats | mid back, biceps`,
  `pull-005 | Seated Cable Row | back | cable | mid back | lats, biceps`,
  `pull-006 | Face Pull | shoulders | cable | rear delts | mid back`,
  `pull-007 | Barbell Curl | arms | barbell | biceps | forearms`,
  `pull-008 | Dumbbell Hammer Curl | arms | dumbbell | biceps | forearms`,
  `pull-009 | Reverse Fly | shoulders | dumbbell | rear delts | mid back`,
  `pull-010 | Deadlift | back | barbell | erectors | glutes, hamstrings, lats`,
  `legs-001 | Back Squat | upper legs | barbell | quads | glutes, hamstrings`,
  `legs-002 | Front Squat | upper legs | barbell | quads | core, upper back`,
  `legs-003 | Romanian Deadlift | upper legs | barbell | hamstrings | glutes, erectors`,
  `legs-004 | Leg Press | upper legs | machine | quads | glutes, hamstrings`,
  `legs-005 | Walking Lunge | upper legs | dumbbell | quads | glutes, hamstrings`,
  `legs-006 | Bulgarian Split Squat | upper legs | dumbbell | quads | glutes, hamstrings`,
  `legs-007 | Hip Thrust | upper legs | barbell | glutes | hamstrings`,
  `legs-008 | Leg Curl | upper legs | machine | hamstrings | `,
  `legs-009 | Leg Extension | upper legs | machine | quads | `,
  `legs-010 | Standing Calf Raise | lower legs | machine | calves | `,
  `cardio-001 | Treadmill Run | cardio | machine | cardiovascular | `,
  `cardio-002 | Stationary Bike | cardio | machine | cardiovascular | `,
  `cardio-003 | Rowing Machine | cardio | machine | cardiovascular | back, legs`,
  `cardio-004 | Jump Rope | cardio | rope | cardiovascular | calves`,
  `cardio-005 | Box Step Up | cardio | plyo box | cardiovascular | quads, glutes`,
  `cardio-006 | Burpee | cardio | body weight | cardiovascular | chest, legs`,
  `cardio-007 | Mountain Climber | cardio | body weight | cardiovascular | core`,
  `mob-001 | Cat Cow | mobility | body weight | spine | `,
  `mob-002 | World's Greatest Stretch | mobility | body weight | hips | thoracic`,
  `mob-003 | Hip Flexor Stretch | mobility | body weight | hips | `,
  `mob-004 | 90/90 Hip Switch | mobility | body weight | hips | `,
  `mob-005 | Thoracic Rotation | mobility | body weight | thoracic | `,
  `mob-006 | Wall Slide | mobility | body weight | shoulders | `,
  `mob-007 | Couch Stretch | mobility | body weight | hips | quads`,
  `mob-008 | Pigeon Pose | mobility | body weight | hips | glutes`,
  `core-001 | Plank | core | body weight | core | `,
  `core-002 | Hanging Knee Raise | core | body weight | core | hip flexors`,
  `core-003 | Russian Twist | core | body weight | obliques | `,
  `core-004 | Dead Bug | core | body weight | core | `,
  `core-005 | Pallof Press | core | cable | obliques | core`,
];

describe('the list', () => {
  it('has every row, in the owner order: calisthenics, compound, isolation, then the rest', () => {
    const order = Object.keys(GROUPS);
    const counts = order.map((g) => [g, LIST.filter((r) => r.group === g).length]);
    expect(Object.fromEntries(counts)).toEqual(GROUPS);
    expect(LIST).toHaveLength(TOTAL);
    const seen = LIST.map((r) => order.indexOf(r.group));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  // The five most used of each group: they come first in every list and win every tie.
  it.each([
    ['calisthenics', ['Push Up', 'Pull Up', 'Bodyweight Squat', 'Plank', 'Dip']],
    [
      'compound',
      ['Back Squat', 'Deadlift', 'Barbell Bench Press', 'Overhead Press', 'Barbell Row'],
    ],
    [
      'isolation',
      ['Dumbbell Curl', 'Dumbbell Fly', 'Triceps Pushdown', 'Barbell Curl', 'Dumbbell Hammer Curl'],
    ],
    ['cardio', ['Rowing Machine', 'Outdoor Run', 'Stationary Bike', 'Jump Rope', 'Jumping Jack']],
    [
      'mobility',
      ['Hip Flexor Stretch', 'Figure Four Stretch', 'Cat Cow', 'Calf Stretch', "Child's Pose"],
    ],
  ])('%s starts with the most used', (group, first) => {
    const rows = LIST.filter((r) => r.group === group);
    expect(rows.slice(0, 5).map((r) => r.name)).toEqual(first);
  });

  it('keeps the first fifty: same id, name, body part, equipment and muscles', () => {
    const byId = new Map(LIST.map((r) => [r.id, r]));
    const now = FIRST_FIFTY.map((line) => {
      const r = byId.get(`seed:${line.split(' | ')[0]}`);
      if (!r) return 'missing';
      const muscles = r.secondaryMuscles.join(', ');
      return [r.id.slice(5), r.name, r.bodyPart, r.equipment, r.target, muscles].join(' | ');
    });
    expect(now).toEqual(FIRST_FIFTY);
    expect(FIRST_FIFTY).toHaveLength(50);
  });

  it.each([
    [
      'seed:push-002',
      'Press both dumbbells up over the chest until the arms are straight.',
      /overhead/,
    ],
    ['seed:legs-060', 'Stand tall and hold a support.', /face down/],
    [
      'seed:push-008',
      'Lie on a flat bench and hold the bar over the chest with straight arms.',
      /overhead/,
    ],
    ['seed:pull-005', 'Sit tall at the cable station with no forward lean.', /slight forward lean/],
    [
      'seed:legs-006',
      'Lower the back knee toward the floor with the front foot flat; the front knee may travel over the toes.',
      /vertical/,
    ],
    ['seed:mob-005', 'Return and repeat for the set reps, then switch sides.', /prescribed/],
  ])('%s says the corrected step', (id, step, gone) => {
    const steps = LIST.find((r) => r.id === id)?.instructions ?? [];
    expect(steps).toContain(step);
    expect(steps.join(' ')).not.toMatch(gone);
  });

  it('every row is complete and in our own plain words', () => {
    const AREAS = /^(lower_back|upper_back_neck|shoulder|elbow_wrist|hip|knee|ankle_foot)$/;
    const problems = LIST.flatMap((r) => {
      const text = [r.name, ...(r.aliases ?? []), ...r.instructions].join(' | ');
      const checks: Array<[string, boolean]> = [
        ['id', /^seed:(bw|push|pull|legs|arms|core|full|cardio|mob)-\d{3}$/.test(r.id)],
        ['name', r.name.trim() === r.name && r.name.length > 0 && r.name.length <= 40],
        [
          'aliases',
          Array.isArray(r.aliases) && r.aliases.every((a) => a === a.trim().toLowerCase()),
        ],
        ['words', [r.bodyPart, r.equipment, r.target].every((w) => /^[a-z ]+$/.test(w))],
        ['steps', r.instructions.length >= 3 && r.instructions.length <= 5],
        ['step length', r.instructions.every((s) => s.length <= 140 && s.endsWith('.'))],
        ['unit', r.unit === 'reps' || r.unit === 'seconds'],
        ['per_side', typeof r.per_side === 'boolean'],
        ['level', ['beginner', 'intermediate', 'advanced'].includes(r.level)],
        ['areas', Array.isArray(r.injury_areas) && r.injury_areas.every((a) => AREAS.test(a))],
        ['medical words', !MEDICAL_CLAIM_PATTERN.test(text)],
        ['plain letters', /^[\x20-\x7e]*$/.test(text)],
        ['no work notes', !('sources' in r) && !('rank' in r)],
      ];
      return checks.filter(([, ok]) => !ok).map(([what]) => `${r.id} ${r.name}: ${what}`);
    });
    expect(problems).toEqual([]);
  });

  it('no id, name or other name belongs to two rows, however it is typed', () => {
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const r of LIST) {
      for (const word of [r.id, r.name, ...(r.aliases ?? [])]) {
        const key = word.toLowerCase().replace(/[\s-]/g, '');
        if ((owner.get(key) ?? r.id) !== r.id) clashes.push(`${word}: ${owner.get(key)} ${r.id}`);
        owner.set(key, r.id);
      }
    }
    expect(clashes).toEqual([]);
    expect(owner.size).toBeGreaterThan(TOTAL * 2);
  });

  it('no step says "lockout": a beginner may not know the word', () => {
    const says = LIST.filter((r) => /lock-?outs?\b/i.test(r.instructions.join(' ')));
    expect(says.map((r) => r.name)).toEqual([]);
  });

  it.each([
    ['Stability Ball Rollout', 'lower_back'],
    ['Quad Stretch', 'knee'],
  ])('%s carries %s, as the row with the same movement does', (name, area) => {
    expect(LIST.find((r) => r.name === name)?.injury_areas).toContain(area);
  });

  // id, name, group, equipment, target, level, unit, each side, injury areas, and the row above it.
  it.each([
    'mob-040 | Single Leg Balance | mobility | body weight | calves | beginner | seconds | true | ankle_foot | Arm Circle',
    'mob-041 | Heel To Toe Walk | mobility | body weight | calves | beginner | reps | false | ankle_foot | Single Leg Balance',
    'cardio-029 | Recumbent Bike | cardio | machine | cardiovascular | beginner | seconds | false |  | Air Bike',
    'bw-115 | Back Lever | calisthenics | pull up bar | lats | advanced | seconds | false | shoulder,elbow_wrist | Front Lever',
    'bw-116 | Wall Handstand Hold | calisthenics | body weight | front delts | intermediate | seconds | false | shoulder,elbow_wrist | Handstand Hold',
    'bw-117 | Scapular Push Up | calisthenics | body weight | shoulders | beginner | reps | false |  | Scapular Pull Up',
    'bw-118 | Weighted Push Up | calisthenics | plate | pectorals | intermediate | reps | false |  | Weighted Pull Up',
    'legs-067 | Pause Squat | compound | barbell | quads | intermediate | reps | false | lower_back,hip,knee | Box Squat',
    'legs-068 | Kettlebell Deadlift | compound | kettlebell | glutes | beginner | reps | false | lower_back | Dumbbell Deadlift',
    'push-039 | Smith Machine Incline Bench Press | compound | smith machine | pectorals | beginner | reps | false |  | Smith Machine Bench Press',
  ])('ten rows more: %s', (line) => {
    const [id, name] = line.split(' | ');
    const at = LIST.findIndex((x) => x.id === `seed:${id}`);
    const r = LIST[at];
    expect(r?.name).toBe(name);
    const facts = [r.group, r.equipment, r.target, r.level, r.unit, r.per_side, r.injury_areas];
    expect([id, r.name, ...facts, LIST[at - 1].name].join(' | ')).toBe(line);
  });

  it.each(['Single Leg Balance', 'Heel To Toe Walk'])(
    '%s starts beside something to hold on to',
    (name) => {
      const steps = LIST.find((r) => r.name === name)?.instructions ?? [];
      expect(steps[0]).toMatch(/^Stand near a wall or a counter/);
    },
  );

  it('ten rows are for a coach to pick by hand', () => {
    expect(
      LIST.filter((r) => r.coach_only)
        .map((r) => r.name)
        .sort(),
    ).toEqual([
      'Bench Dip',
      'Dragon Flag',
      'Good Morning',
      'JM Press',
      'Kipping Pull Up',
      'Neck Isometric Hold',
      'Sissy Squat',
      'Skin The Cat',
      'Upright Row',
      'Zercher Squat',
    ]);
  });
});

// prettier-ignore
const FORTY_SEARCHES: Array<[string, string[]]> = [
  ['push up', ['Push Up', 'Handstand Push Up', 'Incline Push Up']],
  ['pushup', ['Push Up', 'Handstand Push Up', 'Incline Push Up']],
  ['press up', ['Push Up', 'Handstand Push Up', 'Incline Push Up']],
  ['pull-ups', ['Pull Up', 'Scapular Pull Up', 'Assisted Pull Up']],
  ['chin up', ['Chin Up', 'Assisted Pull Up', 'Neutral Grip Pull Up']],
  ['dips', ['Dip', 'Dip Support Hold', 'Bench Dip']],
  ['muscle up', ['Muscle Up', 'Negative Muscle Up']],
  ['handstand', ['Handstand Hold', 'Handstand Push Up', 'Wall Handstand Hold']],
  ['front lever', ['Front Lever', 'Tuck Front Lever', 'Advanced Tuck Front Lever']],
  ['air squat', ['Bodyweight Squat', 'Sit To Stand']],
  ['squat', ['Back Squat', 'Bodyweight Squat', 'Pistol Squat']],
  ['rdl', ['Romanian Deadlift', 'Bodyweight Single Leg Deadlift', 'Dumbbell Romanian Deadlift']],
  ['deadlift', ['Deadlift', 'Bodyweight Single Leg Deadlift', 'Romanian Deadlift']],
  ['bench', ['Barbell Bench Press', 'Bench Dip', 'Decline Sit Up']],
  ['ohp', ['Overhead Press']],
  ['military press', ['Overhead Press', 'Seated Barbell Overhead Press']],
  ['bent over row', ['Barbell Row', 'Bent Over Dumbbell Row', 'Reverse Grip Barbell Row']],
  ['lat pulldown', ['Lat Pulldown', 'Close Grip Lat Pulldown', 'Reverse Grip Lat Pulldown']],
  ['bulgarian', ['Bulgarian Split Squat']],
  ['hip thrust', ['Hip Thrust', 'Dumbbell Hip Thrust', 'Glute Bridge']],
  ['kb swing', ['Kettlebell Swing']],
  ['farmers carry', ['Farmers Walk']],
  ['lunge', ['Forward Lunge', 'Lunge With Twist', 'Reverse Lunge']],
  ['step ups', ['Box Step Up', 'Dumbbell Step Up']],
  ['bicep curl', ['Dumbbell Curl', 'Machine Biceps Curl', 'Barbell Curl']],
  ['hammer curl', ['Dumbbell Hammer Curl']],
  ['tricep pushdown', ['Triceps Pushdown', 'Band Triceps Extension']],
  ['skull crusher', ['Skullcrusher', 'Dumbbell Skullcrusher', 'Bodyweight Triceps Extension']],
  ['side raise', ['Lateral Raise', 'Side Lying Leg Raise', 'Cable Lateral Raise']],
  ['rear delt fly', ['Reverse Fly', 'Cable Rear Delt Fly', 'Reverse Pec Deck']],
  ['calf raise', ['Standing Calf Raise', 'Bodyweight Calf Raise', 'Single Leg Calf Raise']],
  ['hamstring curl', ['Leg Curl', 'Nordic Hamstring Curl', 'Sliding Leg Curl']],
  ['glutes', ['Glute Bridge', 'Single Leg Glute Bridge', 'Curtsy Lunge']],
  ['abs', ['Crunch', 'Ab Wheel Rollout', 'Hollow Hold']],
  ['plank', ['Plank', 'Plank Shoulder Tap', 'Plank To Push Up']],
  ['run', ['Outdoor Run', 'Easy Run', 'Long Run']],
  ['1 mile run', ['Outdoor Run']],
  ['bike', ['Stationary Bike', 'Air Bike', 'Recumbent Bike']],
  ['stretch', ['Hip Flexor Stretch', 'Figure Four Stretch', 'Calf Stretch']],
  ['band', ['Band Assisted Pull Up', 'Band Row', 'Band Chest Press']],
];

describe('typing a name', () => {
  beforeEach(() => start());

  it.each(FORTY_SEARCHES)('"%s" answers %j first', async (typed, first) => {
    const { items } = await search({ q: typed, limit: 3 });
    expect(items.map((r) => r.name)).toEqual(first);
  });

  it.each([
    ['Push Up', ['pushup', 'push-up', 'push up', 'press up', 'PUSH  UP', ' Push-Ups ']],
    ['Romanian Deadlift', ['rdl', 'RDL', 'romanian deadlift', 'romanian dead-lift']],
    ['Overhead Press', ['ohp', 'OHP', 'overhead  press', 'over-head press']],
    ["World's Greatest Stretch", ['worlds greatest', "world's greatest", 'world\u2019s greatest']],
    ['Crunch', ['crunch', 'crunches']],
  ])('%s is first however it is typed', async (name, spellings) => {
    const first: string[] = [];
    for (const q of spellings) first.push((await search({ q, limit: 1 })).items[0]?.name);
    expect(first).toEqual(spellings.map(() => name));
  });

  it.each([
    ['barbell overhead press', 'Overhead Press'],
    ['standing overhead press', 'Overhead Press'],
    ['standing barbell overhead press', 'Overhead Press'],
    ['flat barbell bench press', 'Barbell Bench Press'],
    ['flat dumbbell bench press', 'Dumbbell Bench Press'],
    ['barbell back squat', 'Back Squat'],
    ['row', 'Barbell Row'],
    ["dumbbell farmer's carry", 'Farmers Walk'],
    ['back lever', 'Back Lever'],
    ['squat with dumbbells', 'Dumbbell Squat'],
    ['the plank', 'Plank'],
    ['5k run', 'Outdoor Run'],
    ['400m run', 'Outdoor Run'],
    ['rope skipping', 'Jump Rope'],
    ['planches', 'Planche'],
  ])('an everyday name: "%s" answers %s first', async (q, name) => {
    expect(names(await search({ q, limit: 1 }))).toEqual([name]);
  });

  it.each(['stir the pot', 'hang snatch', 'ring muscle up'])(
    '"%s" is another exercise, so it is no other name of a row',
    (name) => {
      expect(LIST.filter((r) => r.aliases.includes(name)).map((r) => r.name)).toEqual([]);
    },
  );

  it('only the first 100 letters of a typed text are read', async () => {
    expect(names(await search({ q: `${'push up'.padEnd(100)}zzzz`, limit: 1 }))).toEqual([
      'Push Up',
    ]);
    expect((await search({ q: `${'push up'.padEnd(99)}zzzz` })).total).toBe(0);
  });

  it('several words must all match, in any order', async () => {
    const wide = await search({ q: 'pushup wide' });
    expect(names(wide)).toEqual(['Wide Push Up']);
    expect((await search({ q: 'chest dumbbell' })).total).toBeGreaterThan(3);
    expect(await search({ q: 'plank zzzz' })).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  it('ties go to the higher row of the list', async () => {
    const { items } = await search({ q: 'glutes', limit: 500 });
    const place = new Map(LIST.map((r, i) => [r.id, i]));
    const own = items.filter((r) => r.target === 'glutes').map((r) => place.get(r.id) ?? -1);
    expect(own.length).toBeGreaterThan(10);
    expect(own).toEqual([...own].sort((a, b) => a - b));
  });

  it('half a word finds it too, name first: the coach builder asks on every letter', async () => {
    expect(names(await search({ q: 'pus', limit: 1 }))).toEqual(['Push Up']);
    expect(
      (await search({ q: 'dumbb', limit: 8 })).items.every((r) => /^Dumbbell/.test(r.name)),
    ).toBe(true);
  });

  it('"lower back" finds the lower back muscles', async () => {
    const { items } = await search({ q: 'Lower Back', limit: 100 });
    expect(items.length).toBeGreaterThan(3);
    expect(items.every((r) => r.target === 'erectors')).toBe(true);
  });

  it.each([
    ['nothing typed', ''],
    ['only spaces', '   '],
    ['only signs', '--'],
  ])('%s: the list opens in its own order', async (_n, q) => {
    const page = await search({ q, limit: 20 });
    expect(page.items.map((r) => r.id)).toEqual(LIST.slice(0, 20).map((r) => r.id));
    expect(page.total).toBe(TOTAL);
  });

  it('a word in another alphabet is an honest empty answer, and an accent is no obstacle', async () => {
    expect((await search({ q: '\u043f\u043b\u0430\u043d\u043a\u0430' })).total).toBe(0);
    expect(names(await search({ q: 'pl\u00e1nk', limit: 1 }))).toEqual(['Plank']);
  });
});

describe('a muscle, a body part or a tool is what matched: advanced rows come last', () => {
  beforeEach(() => start());
  const place = new Map(LIST.map((r, i) => [r.id, i]));
  /** The place of each row in the list, with the advanced ones moved behind all others. */
  const wanted = (rows: Row[]) =>
    [...rows]
      .sort(
        (a, b) =>
          Number(a.level === 'advanced') - Number(b.level === 'advanced') ||
          (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0),
      )
      .map((r) => r.name);

  // prettier-ignore
  it.each([
    ['shoulders', 'Pike Push Up, Wall Handstand Hold, Scapular Push Up, Planche Lean, Overhead Press, Dumbbell Shoulder Press, Push Press, Upright Row'],
    ['arms', 'Bench Dip, Assisted Dip, Bodyweight Triceps Extension, Dip Support Hold, Negative Dip, Frog Stand, Close Grip Bench Press, Farmers Walk'],
    ['back', 'Pull Up, Chin Up, Inverted Row, Suspension Row, Dead Hang, Superman, Scapular Pull Up, Assisted Pull Up'],
    ['chest', 'Push Up, Dip, Incline Push Up, Decline Push Up, Diamond Push Up, Knee Push Up, Close Grip Push Up, Wall Push Up'],
    ['core', 'Plank, Side Plank, Dead Bug, Crunch, Ab Wheel Rollout, Russian Twist, Hanging Knee Raise, Hollow Hold'],
  ])('typing "%s"', async (q, first) => {
    expect(names(await search({ q, limit: 8 })).join(', ')).toBe(first);
  });

  it.each([
    ['shoulders', (r: Row) => r.bodyPart === 'shoulders'],
    ['triceps', (r: Row) => r.target === 'triceps' && !/^triceps/i.test(r.name)],
    ['pull up bar', (r: Row) => r.equipment === 'pull up bar'],
  ])('"%s": the whole answer, not only the first page', async (q, own) => {
    const items = (await search({ q, limit: 500 })).items.filter(own);
    expect(items.some((r) => r.level === 'advanced')).toBe(true);
    expect(items.map((r) => r.name)).toEqual(wanted(items));
  });

  it('half a word does the same: "delt" for the front, side and rear delts', async () => {
    const { items } = await search({ q: 'delt', limit: 500 });
    const byMuscle = items.filter((r) => !/delt/i.test([r.name, ...r.aliases].join(' ')));
    expect(byMuscle.some((r) => r.level === 'advanced')).toBe(true);
    expect(byMuscle.map((r) => r.name)).toEqual(wanted(byMuscle));
  });

  it.each<Record<string, string>>([
    { muscleGroup: 'shoulders' },
    { muscleGroup: 'back' },
    { equipment: 'body weight' },
  ])('the chip %j', async (chip) => {
    const { items } = await search({ ...chip, limit: 500 });
    expect(items.some((r) => r.level === 'advanced')).toBe(true);
    expect(items.map((r) => r.name)).toEqual(wanted(items));
  });

  it('a chip and a typed name: the better match stays first, advanced or not', async () => {
    const page = await search({ q: 'handstand push up', muscleGroup: 'shoulders', limit: 1 });
    expect(names(page)).toEqual(['Handstand Push Up']);
  });

  it('a name that matched moves nothing: Pistol Squat stays before Jump Squat', async () => {
    const found = names(await search({ q: 'squat', limit: 500 }));
    expect(found.indexOf('Pistol Squat')).toBeLessThan(found.indexOf('Jump Squat'));
  });
});

describe('the filters match what the phone sends', () => {
  // The chips in the phone's ExerciseLibraryScreen. exerciseCatalogApi.browse
  // drops every answered row whose own word is not the chip's word.
  const BODY_PARTS = [
    'chest',
    'back',
    'shoulders',
    'upper arms',
    'upper legs',
    'lower legs',
    'waist',
    'cardio',
  ];
  const EQUIPMENT = [
    'barbell',
    'dumbbell',
    'body weight',
    'cable',
    'kettlebell',
    'leverage machine',
  ];
  beforeEach(() => start());

  it.each(BODY_PARTS)('body part "%s" has rows, and the phone keeps them all', async (word) => {
    const { items, total } = await search({ muscleGroup: word, limit: 500 });
    expect(items.length).toBeGreaterThan(5);
    expect(total).toBe(items.length);
    expect(items.filter((e) => e.bodyPart !== word)).toEqual([]);
  });

  it.each(EQUIPMENT)('equipment "%s" has rows, and the phone keeps them all', async (word) => {
    const { items } = await search({ equipment: word, limit: 500 });
    expect(items.length).toBeGreaterThan(5);
    expect(items.filter((e) => e.equipment !== word)).toEqual([]);
  });

  it('both chips and typed words all apply together', async () => {
    const both = await search({ muscleGroup: 'upper arms', equipment: 'barbell', limit: 100 });
    const own = LIST.filter((r) => r.bodyPart === 'arms' && r.equipment === 'barbell');
    expect(both.items.map((r) => r.id)).toEqual(own.map((r) => r.id));
    expect(own.map((r) => r.name)).toEqual(
      expect.arrayContaining(['Skullcrusher', 'Barbell Curl']),
    );
    const typed = await search({ q: 'curl', muscleGroup: 'upper arms', equipment: 'barbell' });
    expect(names(typed)).toEqual(['Barbell Curl', 'Reverse Curl', 'Drag Curl']);
  });

  it('a filter for "abs" or for "core" shows both kinds of row', async () => {
    const wanted = LIST.filter((r) => r.bodyPart === 'core').map((r) => r.name);
    for (const word of ['abs', 'core', 'waist']) {
      expect(names(await search({ muscleGroup: word, limit: 500 }))).toEqual(
        expect.arrayContaining(wanted),
      );
    }
  });

  it('answering never changes the list itself, which the program builder also reads', async () => {
    expect((await search({ muscleGroup: 'waist' })).items[0].bodyPart).toBe('waist');
    await search({ equipment: 'leverage machine' });
    expect(JSON.stringify(SEED_EXERCISES)).toBe(LIST_AT_LOAD);
  });
});

describe('paging', () => {
  beforeEach(() => start());

  async function walk(params: Record<string, string | number>, from?: string): Promise<string[]> {
    const ids: string[] = [];
    let cursor = from;
    for (let page = 0; page < 40; page++) {
      const result = await search(cursor ? { ...params, cursor } : params);
      ids.push(...result.items.map((e) => e.id));
      if (!result.nextCursor) return ids;
      cursor = result.nextCursor;
    }
    throw new Error('the list never ends');
  }

  it.each([20, 100])('pages of %d walk the whole list once, in order, and end', async (limit) => {
    const ids = await walk({ limit });
    expect(ids).toHaveLength(TOTAL);
    expect(ids).toEqual(LIST.map((r) => r.id));
  });

  it('pages of a search carry its order on', async () => {
    const all = (await search({ q: 'press', limit: 500 })).items.map((r) => r.id);
    expect(all.length).toBeGreaterThan(20);
    expect(await walk({ q: 'press', limit: 7 })).toEqual(all);
  });

  it.each([
    ['an outside cursor from before this list', cursorOf('20')],
    ['a cursor nobody can read', 'not-a-cursor'],
    ['a cursor with a broken place', cursorOf('seed:-20')],
  ])('%s starts at the first row, and ends', async (_n, cursor) => {
    const page = await search({ limit: 20, cursor });
    expect(page.items.map((r) => r.id)).toEqual(LIST.slice(0, 20).map((r) => r.id));
    expect(await walk({ limit: 100 }, cursor)).toHaveLength(TOTAL);
  });

  it('a cursor past the end answers an empty page and stops', async () => {
    expect(await search({ limit: 20, cursor: cursorOf('seed:9000') })).toEqual({
      items: [],
      nextCursor: null,
      total: TOTAL,
    });
  });
});

describe('one read of the whole list, for a phone that keeps it offline', () => {
  beforeEach(() => start());

  it('limit=500 answers every row in rank order, small enough for a weak line', async () => {
    const { status, text } = await get('/exercises/search?limit=500');
    expect(status).toBe(200);
    const page = JSON.parse(text) as Page;
    expect(page.items.map((r) => r.id)).toEqual(LIST.map((r) => r.id));
    expect([page.nextCursor, page.total]).toEqual([null, TOTAL]);
    expect(Buffer.byteLength(text)).toBeLessThan(260_000);
  });

  it('a phone that already has it is told so without reading it again', async () => {
    const first = await get('/exercises/search?limit=500');
    expect(first.status).toBe(200);
    const again = await get('/exercises/search?limit=500', { 'If-None-Match': first.etag ?? '' });
    expect([again.status, again.text]).toEqual([304, '']);
  });

  it('without a limit a page is 20 rows, and the limit stays 1 to 500', async () => {
    expect((await search()).items).toHaveLength(20);
    for (const limit of [0, 501]) {
      expect((await get(`/exercises/search?limit=${limit}`)).status).toBe(400);
    }
  });
});

describe('nothing outside is asked for a search', () => {
  it.each([
    ['with a key', KEY],
    ['without a key', ''],
  ])(
    '%s: every kind of search answers from the list, with no call and no log line',
    async (_n, key) => {
      upstream = answers('monthly quota used', 429);
      await start(key);
      jest.mocked(Logger.prototype.log).mockClear();
      const kinds: Array<Record<string, string>> = [
        { q: 'squat' },
        { muscleGroup: 'back' },
        { equipment: 'cable' },
        {},
      ];
      for (const params of kinds) {
        expect((await search(params)).items.every((r) => r.id.startsWith('seed:'))).toBe(true);
      }
      expect((await search({ q: 'zzzz' })).total).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
      const said = (['log', 'warn', 'error'] as const).flatMap((level) =>
        jest
          .mocked(Logger.prototype[level])
          .mock.calls.filter((a) => /exercise/i.test(String(a[0]))),
      );
      expect(said).toEqual([]);
    },
  );
});

describe('one exercise by id', () => {
  const OUTSIDE = {
    id: '0001',
    name: 'outside move',
    bodyPart: 'chest',
    equipment: 'barbell',
    target: 'pectorals',
    secondaryMuscles: [],
    instructions: [],
    gifUrl: '',
  };

  it('every row of the list reads back by its id, without the outside service', async () => {
    await start();
    const bad: string[] = [];
    for (const row of await wholeList()) {
      const { status, text } = await get(`/exercises/${encodeURIComponent(row.id)}`);
      if (status !== 200 || text !== JSON.stringify(row)) bad.push(row.id);
    }
    expect(bad).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('a seed id the list does not hold is not found, and nobody else is asked', async () => {
    await start();
    expect((await get('/exercises/seed%3Apush-999')).status).toBe(404);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('an old outside id gets one live read each time: nothing of it is kept', async () => {
    await start();
    upstream = answers(OUTSIDE);
    for (const read of [1, 2]) {
      const { status, text } = await get('/exercises/0001');
      expect([status, JSON.parse(text).name]).toEqual([200, 'outside move']);
      expect(fetchStub).toHaveBeenCalledTimes(read);
    }
    upstream = answers('monthly quota used', 429);
    expect((await get('/exercises/0001')).status).toBe(500);
  });

  it.each([
    ['an empty name', { ...OUTSIDE, name: '' }],
    ['a name of spaces', { ...OUTSIDE, name: '  ' }],
    ['no name', { id: '0001' }],
    ['no row', {}],
    ['null', null],
  ])('an outside answer with %s is not found: an empty name is never sent', async (_n, body) => {
    await start();
    upstream = answers(JSON.stringify(body));
    expect((await get('/exercises/0001')).status).toBe(404);
  });

  it.each([
    ['barbell-back-squat', 'Back Squat'],
    ['push-up', 'Push Up'],
    ['Dumbbell_Row', 'Dumbbell Row'],
    ['9090-hip-switch', undefined],
  ])('a word id "%s", as a generated plan holds, costs no outside call', async (id, name) => {
    await start();
    const { status, text } = await get(`/exercises/${id}`);
    const row = LIST.find((r) => r.name === name);
    expect([status, status === 200 ? JSON.parse(text) : undefined]).toEqual([row ? 200 : 404, row]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([
    'SEED:push-001',
    '..',
    '0001/../../x',
    '0001?limit=0',
    '0001 ',
    'my-own-move',
    '\u0661',
  ])('the id "%s" is not found, and nobody else is asked', async (id) => {
    await start();
    expect((await get(`/exercises/${encodeURIComponent(id)}`)).status).toBe(404);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('an id of digits is an outside one, even where our list has it as another name', async () => {
    await start();
    upstream = answers({ ...OUTSIDE, id: '9090' });
    expect(JSON.parse((await get('/exercises/9090')).text).name).toBe('outside move');
    expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([
      'https://exercisedb.p.rapidapi.com/exercises/exercise/9090',
    ]);
  });

  it('an outside id with no key answers 503 with its code, without a call (as today)', async () => {
    await start('');
    const { status, text } = await get('/exercises/0001');
    expect([status, JSON.parse(text).code]).toEqual([503, 'EXERCISEDB_NOT_CONFIGURED']);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('an outside read that hangs is given up after 10 seconds (as today)', async () => {
    const config = { get: (name: string) => (name === 'EXERCISEDB_API_KEY' ? KEY : undefined) };
    const service = new ExerciseLibraryService(config as ConfigService);
    jest.useFakeTimers();
    fetchStub.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const read = service.getExerciseById('0001').then(
      () => 'answered',
      (err: { response?: { code?: string } }) => err.response?.code,
    );
    let done = false;
    void read.then(() => (done = true));
    await jest.advanceTimersByTimeAsync(9_900);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(200);
    expect(await read).toBe('EXERCISEDB_TIMEOUT');
  });
});
