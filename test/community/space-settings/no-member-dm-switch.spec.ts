/**
 * FIX-CSSB-1 (agent alm), owner 203-D80, verbatim: "no it shouldn't be a coach switch - its just a default - yours
 * in a space with your coach you can message "DM" anyone from the group in a 1:1 chat like any other platform".
 *
 * There is no coach switch for member DMs: no route writes a community's dm_enabled_default, and nothing in src
 * writes it. COMMUNITY-NAME-BE: the path has one write, PATCH, and it takes the community's name and nothing else, so
 * a body that names dm_enabled_default is refused whole. In a fresh community (the stored default, no member has set their own dm_enabled) a member opens a 1:1
 * chat with another member and with the coach, and the coach with a member. main's DM rules (resolveDmEnabled, a
 * member's own dm_enabled) are unchanged: a member's own setting still wins. GET /community/workspaces/:id keeps
 * dm_enabled_default as a read-only field. The live half on the replayed chain is L-dm in
 * test/rls/community-space-settings-rls.spec.ts.
 */
import 'reflect-metadata';
import { readdirSync, readFileSync } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { join, relative } from 'path';
import type { CanActivate, INestApplication } from '@nestjs/common';
import { HttpException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getMetadataStorage } from 'class-validator';
import type { CommunityWorkspace, User } from '@prisma/client';
import * as ts from 'typescript';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../../src/common/guards/client-entitlement.guard';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import { CommunityController } from '../../../src/community/community.controller';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { RenameWorkspaceDto } from '../../../src/community/dto/community-workspace.dto';
import { accessWorld } from '../access/member-content-fixture';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import { stub } from '../../utils/trial-fakes';

const ROOT = join(__dirname, '..', '..', '..');
const SRC = join(ROOT, 'src');
const WS = '11111111-1111-4111-8111-111111111111';
const COACH = '0c0ac000-0000-4000-8000-00000000000a';
const DISABLED = { error: 'forbidden', code: 'community.dm.disabled' };

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.(spec|d)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const parsed = sourceFiles(SRC).map((f) =>
  ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true),
);
const where = (sf: ts.SourceFile, n: ts.Node) =>
  `${relative(ROOT, sf.fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;

/** A decorator call's name and first argument as a path ('?' when it is not a literal). */
function decoratorCall(d: ts.Decorator): { name: string; path: string } | null {
  if (!ts.isCallExpression(d.expression) || !ts.isIdentifier(d.expression.expression)) return null;
  const a = d.expression.arguments[0];
  let path = '?';
  if (a === undefined) path = '';
  else if (ts.isStringLiteralLike(a)) path = a.text;
  else if (ts.isObjectLiteralExpression(a)) {
    const p = a.properties.find(
      (x): x is ts.PropertyAssignment =>
        ts.isPropertyAssignment(x) && ts.isIdentifier(x.name) && x.name.text === 'path',
    );
    if (p && ts.isStringLiteralLike(p.initializer)) path = p.initializer.text;
  }
  return { name: d.expression.expression.text, path };
}

const VERBS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All']);
const routePath = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .map((s) => (s.startsWith(':') ? ':p' : s))
    .join('/');

/** Every route a @Controller class in src declares: verb, path with params as ':p', and where. */
function routes(): Array<{ verb: string; path: string; at: string }> {
  const out: Array<{ verb: string; path: string; at: string }> = [];
  for (const sf of parsed) {
    const visit = (n: ts.Node): void => {
      if (ts.isClassDeclaration(n)) {
        const ctrl = (ts.getDecorators(n) ?? [])
          .map(decoratorCall)
          .find((c) => c?.name === 'Controller');
        if (ctrl) {
          for (const m of n.members) {
            if (!ts.isMethodDeclaration(m)) continue;
            for (const d of ts.getDecorators(m) ?? []) {
              const c = decoratorCall(d);
              if (c && VERBS.has(c.name)) {
                out.push({
                  verb: c.name.toUpperCase(),
                  path: routePath(ctrl.path, c.path),
                  at: where(sf, m),
                });
              }
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

const PRISMA_WRITE_KEYS = new Set([
  'data',
  'create',
  'update',
  'upsert',
  'createMany',
  'updateMany',
]);
const keyName = (n: ts.PropertyName | undefined) =>
  n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined;

/**
 * Every place src names dm_enabled_default, sorted into writes and reads. A write is: a key under a Prisma write
 * argument (data, create, update, ...), a key of a zod object that is not a response schema, a field of a class
 * (a request body DTO), an assignment to the property, or SQL that updates, inserts or sets it.
 */
function dmDefaultSites(): { writes: string[]; reads: string[] } {
  const writes: string[] = [];
  const reads: string[] = [];
  for (const sf of parsed) {
    const visit = (n: ts.Node): void => {
      if (
        (ts.isNoSubstitutionTemplateLiteral(n) ||
          ts.isTemplateExpression(n) ||
          ts.isStringLiteral(n)) &&
        /dm_enabled_default/.test(n.getText(sf)) &&
        /\b(UPDATE|INSERT|SET)\b/i.test(n.getText(sf))
      ) {
        writes.push(`${where(sf, n)} SQL`);
      }
      if ((ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'dm_enabled_default') {
        const p = n.parent;
        let kind: string | null = null;
        if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name === n) {
          for (let a: ts.Node = p.parent; a && !ts.isFunctionLike(a); a = a.parent) {
            if (ts.isPropertyAssignment(a) && PRISMA_WRITE_KEYS.has(keyName(a.name) ?? '')) {
              kind = `Prisma ${keyName(a.name)}`;
              break;
            }
            if (
              ts.isCallExpression(a) &&
              /\bz\.(object|strictObject)$/.test(a.expression.getText(sf))
            ) {
              const v = ts.findAncestor(a, ts.isVariableDeclaration);
              const name = v && ts.isIdentifier(v.name) ? v.name.text : '';
              if (!/Response/.test(name)) kind = `zod input ${name || '(unnamed)'}`;
              break;
            }
          }
        } else if (ts.isPropertyDeclaration(p) && p.name === n) {
          kind = `class field ${ts.isClassLike(p.parent) && p.parent.name ? p.parent.name.text : ''}`;
        } else if (
          (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
          ts.isBinaryExpression(p.parent) &&
          p.parent.left === p &&
          p.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          kind = 'assignment';
        }
        (kind ? writes : reads).push(kind ? `${where(sf, n)} ${kind}` : where(sf, n));
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { writes, reads };
}

/** The default prisma/schema.prisma gives community_workspaces.dm_enabled_default. */
function schemaDefault(): boolean | undefined {
  const schema = readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
  const block = /model CommunityWorkspace \{[\s\S]*?\n\}/.exec(schema)?.[0] ?? '';
  const d = /dm_enabled_default\s+Boolean\s+@default\((true|false)\)/.exec(block)?.[1];
  return d === undefined ? undefined : d === 'true';
}

async function status(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await p;
    return { status: 200, body: null };
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
}

describe('FIX-CSSB-1 (owner 203-D80): no coach switch for member DMs', () => {
  describe('HTTP: PATCH /api/community/workspaces/:id takes no dm_enabled_default', () => {
    let app: INestApplication;
    let base: string;
    const called: string[] = [];
    const view = {
      feature_flag_state: 'enabled',
      id: WS,
      name: 'Community',
      owner_coach_user_id: COACH,
      dm_enabled_default: true,
      created_at: '2026-11-01T00:00:00.000Z',
      access: 'owner',
    };
    const record = (name: string) => async (): Promise<typeof view> => {
      called.push(name);
      return view;
    };
    // The PR's earlier service method is listed so that, were the route there, the call would succeed and show it.
    const service = {
      getWorkspace: record('getWorkspace'),
      renameWorkspace: record('renameWorkspace'),
      updateWorkspaceSettings: record('updateWorkspaceSettings'),
    };

    function call(method: string, path: string, body?: unknown) {
      return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
          `${base}${path}`,
          {
            method,
            headers: payload
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
              : {},
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }),
            );
          },
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });
    }

    beforeAll(async () => {
      const allow: CanActivate = { canActivate: () => true };
      const ref = await Test.createTestingModule({
        controllers: [CommunityController],
        providers: [{ provide: CommunityService, useValue: service }],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue(allow)
        .overrideGuard(RolesGuard)
        .useValue(allow)
        .overrideGuard(CommunityFeatureFlagGuard)
        .useValue(allow)
        .overrideGuard(ClientEntitlementGuard)
        .useValue(allow)
        .compile();
      app = ref.createNestApplication({ logger: false });
      app.setGlobalPrefix('api');
      // main.ts's body check: a key the route does not take is refused.
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
      );
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await app?.close();
    });

    beforeEach(() => {
      called.length = 0;
    });

    it('control: GET on the same path answers the workspace view with dm_enabled_default', async () => {
      const r = await call('GET', `/api/community/workspaces/${WS}`);
      expect(r).toEqual({ status: 200, body: view });
      expect(called).toEqual(['getWorkspace']);
    });

    it('control: PATCH { name } reaches the rename', async () => {
      const r = await call('PATCH', `/api/community/workspaces/${WS}`, { name: 'Strength Club' });
      expect(r.status).toBe(200);
      expect(called).toEqual(['renameWorkspace']);
    });

    it.each([{ dm_enabled_default: false }, { name: 'Strength Club', dm_enabled_default: false }])(
      'PATCH %j answers 400 and reaches no service method',
      async (body) => {
        const r = await call('PATCH', `/api/community/workspaces/${WS}`, body);
        expect(r.status).toBe(400);
        expect(r.body).toMatchObject({
          message: expect.arrayContaining(['property dm_enabled_default should not exist']),
        });
        expect(called).toEqual([]);
      },
    );
  });

  describe('static: every controller and every write in src', () => {
    const all = routes();

    it('control: the scan sees GET community/workspaces/:p and PATCH community/cohorts/:p', () => {
      const seen = all.map((r) => `${r.verb} ${r.path}`);
      expect(seen).toEqual(
        expect.arrayContaining(['GET community/workspaces/:p', 'PATCH community/cohorts/:p']),
      );
    });

    it('one write verb on community/workspaces/:p: PATCH, and its body takes the name and no other key', () => {
      const here = all.filter((r) => r.path === 'community/workspaces/:p' && r.verb !== 'GET');
      expect(here.map((r) => r.verb)).toEqual(['PATCH']);
      // A switch under any other key would be a key of this class: the body check refuses what is not.
      const rules = getMetadataStorage().getTargetValidationMetadatas(
        RenameWorkspaceDto,
        '',
        false,
        false,
      );
      expect([...new Set(rules.map((rule) => rule.propertyName))]).toEqual(['name']);
    });

    it('nothing in src writes dm_enabled_default (no Prisma write, input DTO, assignment or SQL)', () => {
      const { writes, reads } = dmDefaultSites();
      expect(writes).toEqual([]);
      // control: the scan does see the column, where the DM rule and the GET view read it
      expect(reads.some((r) => r.startsWith('src/community/dms/community-dms.service.ts'))).toBe(
        true,
      );
      expect(reads.some((r) => r.startsWith('src/community/community.service.ts'))).toBe(true);
    });
  });

  it('GET /community/workspaces/:id still carries the stored dm_enabled_default, read only', async () => {
    for (const on of [true, false]) {
      const ws = stub<CommunityWorkspace>({
        id: WS,
        coach_id: COACH,
        name: 'Community',
        dm_enabled_default: on,
        created_at: new Date('2026-11-01T00:00:00.000Z'),
        archived_at: null,
      });
      const prisma = {
        communityWorkspace: { findUnique: jest.fn(async () => ws) },
        communityCohort: { findMany: jest.fn(async () => []) },
        user: { findUnique: jest.fn(async () => ({ id: COACH, name: 'Sam Rivera' })) },
      };
      const service = new CommunityService(
        stub(prisma),
        new CommunityRepository(stub(prisma)),
        safetyWithBlocks(),
      );
      const coach = stub<User>({ id: COACH, role: 'coach', coach_id: null });
      expect((await service.getWorkspace(coach, WS)).dm_enabled_default).toBe(on);
    }
  });

  describe('DMs are open by default in a fresh community', () => {
    async function fresh() {
      const w = await accessWorld();
      const ws = w.db.table('communityWorkspace').find((r) => r.id === w.wsId) as {
        dm_enabled_default: boolean;
      };
      const stored = schemaDefault();
      expect(stored).toBe(true);
      ws.dm_enabled_default = stored as boolean;
      const rows = w.db.table('communityMembership') as Array<{
        user_id: string;
        dm_enabled: boolean | null;
      }>;
      // no member has set their own dm_enabled
      expect(rows.map((r) => r.dm_enabled)).toEqual(rows.map(() => null));
      return { w, rows };
    }

    async function chat(w: Awaited<ReturnType<typeof accessWorld>>, a: User, b: User) {
      expect((await w.dms.openThread(a, w.wsId, b.id)).thread.thread_id).toBeTruthy();
      const sent = await w.dms.send(a, w.wsId, b.id, 'Hi, how did today go?');
      expect(w.db.table('communityMessage').some((m) => m.id === sent.message.id)).toBe(true);
      const read = await w.dms.listThread(b, w.wsId, a.id, {});
      expect(read.messages.map((m) => m.id)).toContain(sent.message.id);
    }

    it('a member opens, sends and the other member reads a 1:1 chat', async () => {
      const { w } = await fresh();
      await chat(w, w.viewer, w.control);
      await chat(w, w.control, w.viewer);
    });

    it('a member messages the coach, and the coach a member', async () => {
      const { w } = await fresh();
      await chat(w, w.viewer, w.coach);
      await chat(w, w.coach, w.viewer);
    });

    it("control (main's rule, unchanged): a member's own dm_enabled false still wins", async () => {
      const { w, rows } = await fresh();
      const own = rows.find((r) => r.user_id === w.control.id);
      if (!own) throw new Error('no membership row for the control member');
      own.dm_enabled = false;
      expect(await status(w.dms.send(w.viewer, w.wsId, w.control.id, 'Hi'))).toEqual({
        status: 403,
        body: DISABLED,
      });
    });
  });
});
