/**
 * What the clip tools' tests share (CLIP-TOOLS-BE): films made by ffmpeg on the spot, ZIP files with any
 * name in them, and a storage that answers over HTTP like the real one. No bought film is ever used here.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';

export const newFolder = () => mkdtempSync(join(tmpdir(), 'clip-test-'));

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
/** Cases that need ffmpeg. The job "clip tools on made films" sets CLIP_FILMS, and there they always run. */
export const withFilms = hasFfmpeg || process.env.CLIP_FILMS ? describe : describe.skip;

/** `more` for a film with sound. */
export const SOUND = ['-c:a', 'aac'];

/** One made film: a test picture, as wide and as long as asked. */
export function film(path: string, more: string[] = [], size = '1280x720', seconds = 4): string {
  const inputs = [`testsrc=size=${size}:rate=30:duration=${seconds}`];
  if (more.includes('-c:a')) inputs.push(`sine=duration=${seconds}`);
  const args = ['-v', 'error', '-y', ...inputs.flatMap((input) => ['-f', 'lavfi', '-i', input])];
  const h264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
  mkdirSync(dirname(path), { recursive: true });
  execFileSync('ffmpeg', [...args, ...h264, '-movflags', '+faststart', ...more, path]);
  return path;
}

/** A ZIP that holds these files under exactly these names, whatever they are. */
export function zip(path: string, files: Record<string, Buffer | string>): string {
  const parts: Buffer[] = [];
  const table: Buffer[] = [];
  let at = 0;
  for (const [title, content] of Object.entries(files)) {
    const [name, body] = [Buffer.from(title), Buffer.from(content)];
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0);
    head.writeUInt16LE(0x800, 2);
    head.writeUInt32LE(crc32(body), 10);
    head.writeUInt32LE(body.length, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(at, 10);
    const local = [Buffer.from('PK\x03\x04'), head, name, body];
    table.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), head, place, name);
    parts.push(...local);
    at += local.reduce((sum, part) => sum + part.length, 0);
  }
  const list = Buffer.concat(table);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([...parts, list, end]));
  return path;
}

export const KEY = 'the-key-nobody-may-read';
/** What the real storage says of a file: none of it may reach the log. */
const SAID = 'object/list/exercise-clips?apikey=the-key-nobody-may-read';

/** The storage as the tools meet it: buckets, pages of 100, folders, signed links, and a lock. */
export class Storage {
  files = new Map<string, Buffer>();
  isPublic = false;
  isMissing = false;
  /** Like the real storage: the answer is a 400, and only its text says what was wrong. */
  hides = false;
  /** Does a stranger get a file by its public address? */
  isOpen = false;
  /** Names it does not take. */
  refuses = new Set<string>();
  sent: string[] = [];
  deleted: string[] = [];
  heads: Record<string, unknown>[] = [];
  private server!: Server;
  address = '';

  async start(): Promise<void> {
    this.server = createServer((ask, answer) => {
      const body: Buffer[] = [];
      ask.on('data', (part: Buffer) => body.push(part));
      ask.on('end', () => {
        const [status, said] = this.reply(
          ask.method ?? '',
          ask.url ?? '',
          Buffer.concat(body),
          ask.headers,
        );
        const isFile = Buffer.isBuffer(said);
        answer.writeHead(status, { 'content-type': isFile ? 'video/mp4' : 'application/json' });
        answer.end(isFile ? said : JSON.stringify(said));
      });
    });
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.address = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    process.env.SUPABASE_URL = this.address;
    process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  }

  private reply(
    method: string,
    url: string,
    body: Buffer,
    heads: Record<string, unknown>,
  ): [number, unknown] {
    const path = decodeURIComponent(url.split('?')[0]).replace('/storage/v1/', '');
    const no = (status: number): [number, unknown] => [
      this.hides ? 400 : status,
      { statusCode: `${status}`, error: SAID, message: SAID },
    ];
    const file = path.replace(/^object\/(sign\/|public\/)?exercise-clips\//, '');
    if (path.startsWith('object/public/'))
      return this.isOpen ? [200, this.files.get(file)] : no(400);
    if (path.startsWith('object/sign/') && method === 'GET') {
      return this.files.has(file) ? [200, this.files.get(file)] : no(400);
    }
    if (heads.authorization !== `Bearer ${KEY}`) return no(403);
    if (path === 'bucket/exercise-clips') {
      return this.isMissing ? no(404) : [200, { id: 'exercise-clips', public: this.isPublic }];
    }
    if (path === 'object/list/exercise-clips') return [200, this.page(JSON.parse(body.toString()))];
    if (path.startsWith('object/sign/')) {
      return [200, { signedURL: `/object/sign/exercise-clips/${file}?token=a-token` }];
    }
    if (method === 'DELETE') {
      const names = (JSON.parse(body.toString()) as { prefixes: string[] }).prefixes;
      if (names.some((name) => this.refuses.has(name))) return no(500);
      const gone = names.filter((name) => this.files.delete(name));
      this.deleted.push(...gone);
      return [200, gone.map((name) => ({ name }))];
    }
    if (this.refuses.has(file)) return no(500);
    if (this.files.has(file) && heads['x-upsert'] !== 'true') return no(409);
    this.files.set(file, body);
    this.sent.push(file);
    this.heads.push(heads);
    return [200, { Id: 'an-id', Key: `exercise-clips/${file}` }];
  }

  private page({ prefix, limit, offset }: { prefix: string; limit: number; offset: number }) {
    const below = prefix ? `${prefix}/` : '';
    const names = [...this.files.keys()].filter((name) => name.startsWith(below));
    const here = [...new Set(names.map((name) => name.slice(below.length).split('/')[0]))].sort();
    return here.slice(offset, offset + limit).map((name) => {
      const file = this.files.get(below + name);
      const eTag = file && `"${createHash('md5').update(file).digest('hex')}"`;
      return file
        ? { name, id: name, metadata: { size: file.length, eTag } }
        : { name, id: null, metadata: null };
    });
  }
}
