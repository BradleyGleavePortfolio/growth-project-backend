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
const pack = (files: Record<string, string>) =>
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
      'Clips found: 2. Not found: 1.',
    ]);
  });

  it('looks without keeping anything, and prints the names it could not match', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    const strange = {
      '::add-mask::push-003.mp4': 'x',
      'for jo@example.test.mp4': 'x',
      'Push Up (front) \u001b[31m.mp4': 'x',
    };
    links({ [LINKS[1]]: pack({ 'Private Name/push-up.mp4': 'one', ...strange }) });
    const [to, said] = [newFolder(), [] as string[]];
    const { waiting } = ask('push-003,core-001,push-010');
    await fetchFilms(to, ask('push-003,core-001,mob-006', true), (line) => said.push(line));
    expect(waiting.every((row) => row.close)).toBe(true);
    expect(filesBelow(to)).toEqual([]);
    expect(said).toEqual([
      'Films in the source: 4. Exercises asked for: 2.',
      'Clips found: 1. Not found: 1.',
      '  core-001  Plank  (front-plank)',
      'Close ones that wait for a yes: 0.',
      'Exercises the list has no film for: 1.',
      '  mob-006  Wall Slide',
      'Films that fit no name of the list: 3.',
      '   add-mask push-003',
      '  (not shown)',
      '  Push Up front 31m',
    ]);
  });

  it.each<[string, string, Buffer | number | 'page', string]>([
    ['a refused link', LINKS[1], 404, 'link 1 of 1: the answer was 404'],
    ['a link to a page', LINKS[1], 'page', 'link 1 of 1: it opens a page and not a file'],
    ['a file that is no ZIP', LINKS[1], Buffer.from('no zip'), 'link 1 of 1: unzip cannot read it'],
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

  it('a failure of the network is said by its kind, never with the address', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[0];
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND www.dropbox.com'), {
      code: 'ENOTFOUND',
    });
    const failed = Object.assign(new TypeError(`fetch failed ${LINKS[0]}`), { cause });
    jest.spyOn(global, 'fetch').mockRejectedValue(failed);
    const failure = await fetchFilms(newFolder(), ask('push-003'), () => undefined).catch(
      (err: unknown) => err,
    );
    expect(reason(failure)).toBe('error=TypeError code=ENOTFOUND');
  });

  it('a film that cannot be read is counted and the others go on', async () => {
    process.env.CLIPS_SOURCE_LINKS = LINKS[1];
    links({ [LINKS[1]]: pack({ 'push-up.mp4': 'x'.repeat(900), 'front-plank.mp4': 'two' }) });
    const [to, said] = [newFolder(), [] as string[]];
    const small = { ...LIMITS, film: 800 };
    await fetchFilms(to, ask('push-003,core-001'), (line) => said.push(line), small);
    expect(filesBelow(to)).toEqual(['front-plank.mp4']);
    expect(said.slice(1)).toEqual([
      'Clips found: 1. Not found: 1.',
      'Films that could not be read, tried twice: 1.',
    ]);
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
    expect(KEY).toBeTruthy();
  });
});

it('reads its words: the first list and the house programs unless told otherwise', () => {
  expect(asked([])).toMatchObject({ seller: first, look: false });
  expect(asked([]).rows).toEqual(wanted(first, 'house').rows);
  expect(asked(['--look', '--seller', 'second', '--only', 'push-003'])).toMatchObject({
    look: true,
    rows: [{ id: 'push-003' }],
  });
  expect(() => asked(['--seller', 'third'])).toThrow('the seller must be first or second');
});
