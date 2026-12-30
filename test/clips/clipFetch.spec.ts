/** CLIP-TOOLS-BE: the films come from private links or from the folder "_in", and the public log tells neither. */
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { SELLERS, wanted } from '../../scripts/clips/clip-map';
import { asked, directLink, fetchFilms } from '../../scripts/clips/fetch';
import { LIMITS } from '../../scripts/clips/films';
import { reason } from '../../scripts/clips/run';
import { KEY, newFolder, Storage, zip } from './stand-ins';

const { first } = SELLERS;
const ask = (which: string, look = false) => ({ seller: first, look, ...wanted(first, which) });
const filesBelow = (folder: string): string[] =>
  (
    readdirSync(folder, { recursive: true, withFileTypes: true }) as {
      name: string;
      isFile(): boolean;
    }[]
  )
    .filter((item) => item.isFile())
    .map((item) => item.name)
    .sort();
/** What the films below a folder hold, in order. */
const textsBelow = (folder: string): string[] =>
  (readdirSync(folder, { recursive: true }) as string[])
    .filter((path) => path.endsWith('.mp4'))
    .map((path) => readFileSync(join(folder, path), 'utf8'))
    .sort();
const pack = (files: Record<string, Buffer | string>) =>
  readFileSync(zip(join(newFolder(), 'pack.zip'), files));

const storage = new Storage();
beforeEach(async () => {
  storage.files.clear();
  await storage.start();
});
afterEach(async () => {
  jest.restoreAllMocks();
  delete process.env.CLIPS_SOURCE_LINKS;
  await storage.stop();
});

/** Stands for the seller's server: the address of each file, and what lies there. */
function links(answers: Record<string, Buffer | number | 'page'>): string[] {
  const seen: string[] = [];
  const real = global.fetch;
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const link = String(input);
    const said = answers[link];
    if (said === undefined) return real(input, init);
    seen.push(link);
    if (typeof said === 'number') return new Response(`no: ${link}`, { status: said });
    if (said === 'page')
      return new Response(link, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    return new Response(new Uint8Array(said));
  });
  return seen;
}

describe('the films behind the private links', () => {
  const LINKS = [
    'https://www.dropbox.com/scl/fo/abc/def?rlkey=the-secret-part&dl=0',
    'https://files.example/two.zip',
  ];
  const direct = LINKS[0].replace('dl=0', 'dl=1');

  it('keeps only what is asked for, one link after the other, and deletes the rest', async () => {
    process.env.CLIPS_SOURCE_LINKS = ` ${LINKS.join('\r\n')} \n`;
    const seen = links({
      [direct]: pack({
        'Pack/push-up.mp4': 'one',
        'Pack/barbell-squat.mp4': 'not asked for',
        'Pack/a.txt': 'x',
      }),
      [LINKS[1]]: pack({ 'Wide/front-plank.mp4': 'two', 'juggling.mp4': 'x' }),
    });
    const [to, said] = [newFolder(), [] as string[]];
    await fetchFilms(to, ask('push-003,core-001,pull-001'), (line) => said.push(line));
    expect(seen).toEqual([direct, LINKS[1]]);
    expect(filesBelow(to)).toEqual(['front-plank.mp4', 'push-up.mp4']);
    expect(said).toEqual([
      'Films in the source: 4. Exercises asked for: 3.',
      'With a film: 2.',
      '  push-003  Push Up  =  push-up',
      '  core-001  Plank  =  front-plank',
      'Without a film in the source: 1.',
      '  pull-001  Pull Up  =  pull-ups',
      'Close ones that wait for a yes: 0.',
      'Exercises the list has no film for: 0.',
    ]);
  });

  it('looks without keeping anything, and prints the names it could not match', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    const strange = {
      '::add-mask::push-003.mp4': 'x',
      'for jo@example.test.mp4': 'x',
      'Push Up (front) \u001b[31m.mp4': 'x',
    };
    const films = { 'Private Name/push-up.mp4': 'one', 'pull-ups 1080p.mp4': 'two' };
    links({ [LINKS[1]]: pack({ ...films, ...strange }) });
    const [to, said] = [newFolder(), [] as string[]];
    const which = 'push-003,pull-001,core-001,mob-041,mob-006';
    await fetchFilms(to, ask(which, true), (line) => said.push(line));
    expect(filesBelow(to)).toEqual([]);
    expect(said).toEqual([
      'Films in the source: 5. Exercises asked for: 5.',
      'With a film: 2.',
      '  push-003  Push Up  =  push-up',
      '  pull-001  Pull Up  =  pull-ups  (the file is called pull-ups 1080p)',
      'Without a film in the source: 1.',
      '  core-001  Plank  =  front-plank',
      'Close ones that wait for a yes: 1.',
      expect.stringMatching(/^ {2}mob-041 {2}.+ {2}= {2}heel-and-toe-walks$/),
      'Exercises the list has no film for: 1.',
      '  mob-006  Wall Slide',
      'Films that fit no name of the list: 3.',
      '   add-mask push-003',
      '  (not shown)',
      '  Push Up front 31m',
      'The folder exercise-clips is there and private, and the key opens it.',
    ]);
  });

  it('a look says how many ZIP files lie too deep to be opened', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS.join(' ');
    const deep = pack({ 'c.zip': pack({ 'push-up.mp4': 'one' }), 'd.zip': 'x', '._e.zip': 'x' });
    const two = pack({ 'Seller/b.zip': pack({ 'front-plank.mp4': 'two' }) });
    links({ [direct]: pack({ 'Pack/b.zip': deep }), [LINKS[1]]: two });
    const said: string[] = [];
    await fetchFilms(newFolder(), ask('push-003,core-001', true), (line) => said.push(line));
    expect(said).toContain('Films in the source: 1. Exercises asked for: 2.');
    expect(said).toContain('ZIP files not opened: 2.');
    jest.restoreAllMocks();
    links({ [direct]: two, [LINKS[1]]: two });
    said.length = 0;
    await fetchFilms(newFolder(), ask('push-003,core-001', true), (line) => said.push(line));
    expect(said.join('\n')).not.toContain('not opened');
  });

  it('a look names the clips that were taken out, and a named one no longer', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({ [LINKS[1]]: pack({ 'push-up.mp4': 'one', 'front-plank.mp4': 'two' }) });
    storage.files.set('_out/push-003', Buffer.from('push-003'));
    const said: string[] = [];
    await fetchFilms(newFolder(), ask('house', true), (line) => said.push(line));
    expect(said).toContain('With a film: 1.');
    const at = said.indexOf('Taken out before, they stay out until ids names them: 1.');
    expect(said[at + 1]).toBe('  push-003  Push Up  =  push-up');
    said.length = 0;
    await fetchFilms(newFolder(), ask('push-003', true), (line) => said.push(line));
    expect(said).toContain('With a film: 1.');
    expect(said.join('\n')).not.toContain('Taken out');
  });

  it('a look tells of the films first and then what the storage lacks', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    const seen = links({ [LINKS[1]]: pack({ 'push-up.mp4': 'one' }) });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const said: string[] = [];
    const go = (look: boolean) =>
      fetchFilms(newFolder(), ask('push-003', look), (line) => said.push(line));
    await expect(go(true)).rejects.toThrow('the secret SUPABASE_SERVICE_ROLE_KEY is empty');
    expect(said).toContain('With a film: 1.');
    await expect(go(false)).rejects.toThrow('the secret SUPABASE_SERVICE_ROLE_KEY is empty');
    expect(seen).toHaveLength(1);
  });

  it('an exact name goes before a numbered one, in whichever ZIP it lies', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS.join(' ');
    const numbered = pack({ 'push-up 2.mp4': 'the second', 'Front Plank on Elbows.mp4': 'titled' });
    const exact = pack({ 'push-up.mp4': 'the first', 'front-plank.mp4': 'named' });
    for (const [one, two] of [
      [numbered, exact],
      [exact, numbered],
    ]) {
      links({ [direct]: one, [LINKS[1]]: two });
      const to = newFolder();
      await fetchFilms(to, ask('push-003,core-001'), () => undefined);
      expect(textsBelow(to)).toEqual(['named', 'the first']);
      jest.restoreAllMocks();
    }
  });

  it('two different films that fit one exercise: neither is taken and both are named', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({
      [LINKS[1]]: pack({
        'Pack/Bodyweight/push-up.mp4': 'one',
        'Pack/Kettlebell/push-up.mp4': 'two',
        'Pack/Wide/front-plank.mp4': 'the same film, wide',
        'Pack/Square/front-plank.mp4': 'the same film, square',
        'Pack/Back/pull-ups.mp4': 'the same file',
        'Pack/Arms/pull-ups.mp4': 'the same file',
      }),
    });
    const [to, said] = [newFolder(), [] as string[]];
    await fetchFilms(to, ask('push-003,core-001,pull-001'), (line) => said.push(line));
    expect(said).toContain('With a film that cannot be used: 1.');
    expect(said).toContain(
      '  push-003  Push Up  two different films fit it, neither is taken: Bodyweight push-up | Kettlebell push-up',
    );
    expect(textsBelow(to)).toEqual([
      'the same file',
      'the same film, square',
      'the same film, wide',
    ]);
  });

  it('a close one that waits is named on a load too, and with nothing to load the run stops', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({ [LINKS[1]]: pack({ 'heel-and-toe-walks.mp4': 'one' }) });
    const said: string[] = [];
    await expect(
      fetchFilms(newFolder(), ask('mob-041'), (line) => said.push(line)),
    ).rejects.toThrow('there is no film to load for these exercises');
    expect(said).toContain('Close ones that wait for a yes: 1.');
    expect(said.join('\n')).toContain('  mob-041  ');
  });

  it.each<[string, string, Buffer | number | 'page', string]>([
    ['a refused link', LINKS[1], 404, 'link 1 of 1: the answer was 404'],
    ['a link to a page', LINKS[1], 'page', 'link 1 of 1: it opens a page and not a file'],
    [
      'a file that is no whole ZIP',
      LINKS[1],
      pack({ 'push-up.mp4': 'one' }).subarray(0, 60),
      'link 1 of 1: this is not a whole ZIP, make the share link of the folder again',
    ],
    [
      'a ZIP with one in it that is not whole',
      LINKS[1],
      pack({ 'more.zip': pack({ 'push-up.mp4': 'one' }).subarray(0, 60) }),
      'link 1 of 1: this is not a whole ZIP, make the share link of the folder again',
    ],
    [
      'an open link',
      'http://files.example/two.zip',
      200,
      'link 1 of 1: it does not begin with https',
    ],
    ['no link', 'the-secret-part', 200, 'link 1 of 1: it is not a link'],
  ])('%s stops the run and is not printed', async (_, line, answer, why) => {
    process.env.CLIPS_SOURCE_LINKS = line;
    links({ [line]: answer });
    const to = newFolder();
    await expect(fetchFilms(to, ask('push-003'), () => undefined)).rejects.toThrow(why);
    expect(filesBelow(to)).toEqual([]);
  });

  it('a failure of the network is said by its kind and its link, never with the address', async () => {
    process.env.CLIPS_SOURCE_LINKS = [...LINKS].reverse().join(' ');
    const good = pack({ 'front-plank.mp4': 'two' });
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND www.dropbox.com'), {
      code: 'ENOTFOUND',
    });
    const failed = Object.assign(new TypeError(`fetch failed ${LINKS[0]}`), { cause });
    const real = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('dropbox')) throw failed;
      return String(input) === LINKS[1] ? new Response(new Uint8Array(good)) : real(input, init);
    });
    const failure = await fetchFilms(newFolder(), ask('push-003'), () => undefined).catch(
      (err: unknown) => err,
    );
    expect(reason(failure)).toBe(
      'link 2 of 2: something did not answer as it should, start the run again, and tell the operator if it comes back (error=TypeError code=ENOTFOUND)',
    );
    expect(reason(new Error(LINKS[0]))).not.toMatch(/error=|code=|dropbox/);
  });

  it('a film that cannot be read is named and the others go on', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({ [LINKS[1]]: pack({ 'push-up.mp4': 'x'.repeat(900), 'front-plank.mp4': 'two' }) });
    const [to, said] = [newFolder(), [] as string[]];
    const small = { ...LIMITS, film: 800 };
    await fetchFilms(to, ask('push-003,core-001'), (line) => said.push(line), small);
    expect(filesBelow(to)).toEqual(['front-plank.mp4']);
    expect(said).toContain('With a film: 1.');
    expect(said).toContain('  push-003  Push Up  its film could not be read, tried twice');
  });

  it('stops when a download or all films together pass the limit', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({
      [LINKS[1]]: pack({ 'push-up.mp4': 'x'.repeat(900), 'front-plank.mp4': 'x'.repeat(900) }),
    });
    const go = (limits: Partial<typeof LIMITS>) =>
      fetchFilms(newFolder(), ask('push-003,core-001'), () => undefined, { ...LIMITS, ...limits });
    await expect(go({ zip: 1000 })).rejects.toThrow('link 1 of 1: a file is larger than the limit');
    await expect(go({ all: 1000 })).rejects.toThrow('the films together pass the limit');
  });

  it('only a Dropbox link is changed', () => {
    expect(directLink(LINKS[0])).toBe(direct);
    for (const link of [LINKS[1], 'https://notdropbox.com/a?dl=0'])
      expect(directLink(link)).toBe(link);
  });
});

describe('the films in the folder "_in"', () => {
  it('takes films, folders and ZIP files from it when there is no link, over many pages', async () => {
    for (let i = 0; i < 130; i += 1)
      storage.files.set(`_in/Pack/${1000 + i}-thing.mp4`, Buffer.from('x'));
    storage.files.set('_in/Pack/Wide/push-up.mp4', Buffer.from('one'));
    storage.files.set('_in/front plank.mp4', Buffer.from('two'));
    storage.files.set('_in/more.zip', pack({ 'pull-ups.mp4': 'three' }));
    storage.files.set('push-up.mp4', Buffer.from('not in the folder'));
    const [to, said] = [newFolder(), [] as string[]];
    await fetchFilms(to, ask('push-003,core-001,pull-001'), (line) => said.push(line));
    expect(filesBelow(to)).toEqual(['front-plank.mp4', 'pull-ups.mp4', 'push-up.mp4']);
    expect(said[0]).toBe('Films in the source: 133. Exercises asked for: 3.');
    expect([storage.sent, storage.deleted]).toEqual([[], []]);
  });

  it('stops in plain words when it is empty or when a secret is missing', async () => {
    const go = () => fetchFilms(newFolder(), ask('push-003'), () => undefined);
    await expect(go()).rejects.toThrow('there is no link and the folder _in is empty');
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    await expect(go()).rejects.toThrow('the secret SUPABASE_SERVICE_ROLE_KEY is empty');
  });

  it('says which one is missing: the address, the key or the folder', async () => {
    const go = () => fetchFilms(newFolder(), ask('push-003', true), () => undefined);
    const { SUPABASE_URL } = process.env;
    for (const address of ['', 'the project', 'http://project.example']) {
      process.env.SUPABASE_URL = address;
      await expect(go()).rejects.toThrow('SUPABASE_URL is not the https address of the project');
    }
    process.env.SUPABASE_URL = 'http://127.0.0.1:1';
    await expect(go()).rejects.toThrow('the address in SUPABASE_URL is not the one of this');
    process.env.SUPABASE_URL = SUPABASE_URL;
    for (const hides of [false, true]) {
      Object.assign(storage, { hides, isMissing: true });
      await expect(go()).rejects.toThrow(/^the folder exercise-clips is not .* the secret key of/);
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'another key';
      await expect(go()).rejects.toThrow(
        /^the storage refused the key: .* the whole secret key of/,
      );
      process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
    }
    Object.assign(storage, { hides: false, isMissing: false, isPublic: true });
    await expect(go()).rejects.toThrow('is public, make it private first');
    storage.isPublic = false;
  });
});

it('an old key is refused with its own words, and nobody is sent to it', async () => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'eyJ-an-old-key';
  const failure = await fetchFilms(newFolder(), ask('push-003', true), () => undefined).catch(
    (err: unknown) => reason(err),
  );
  expect(failure).toBe(
    'SUPABASE_SERVICE_ROLE_KEY: this is an old key, copy the secret key that starts with sb_secret_',
  );
  const guide = readFileSync(join(__dirname, '../../docs/exercise-clips.md'), 'utf8');
  expect(guide).toContain('copy the secret key (it starts with `sb_secret_`)');
  expect(guide).not.toContain('service_role');
});

it('reads its words: the house programs unless told otherwise', () => {
  expect(asked([])).toMatchObject({ seller: first, look: false, named: false });
  expect(asked([]).rows).toEqual(wanted(first, 'house').rows);
  expect(asked(['--look', '--only', 'push-003'])).toMatchObject({
    look: true,
    named: true,
    rows: [{ id: 'push-003' }],
  });
});
