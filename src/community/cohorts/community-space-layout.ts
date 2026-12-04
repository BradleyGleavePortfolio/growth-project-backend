import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * COMMUNITY-LAYERS-BE (203-D62, #203-E124): a coach puts spaces inside sections, at most 3 levels deep (owner
 * #C6S2-LAYERS-DEPTH "3 or 1 is fine"). Only a section holds spaces; a parent is a section of the same community; no
 * space sits inside itself. These pure rules run on the server under the community's layout lock; the trigger
 * app.community_space_layout_check (migration 20270502011730) holds the same rules in the database.
 */
export const MAX_SPACE_LEVELS = 3;

/** One live (not archived) space of a community, as the layout sees it. */
export interface LayoutRow {
  id: string;
  parent_id: string | null;
  kind: string;
  sort_order: number;
}

/** One row of PATCH /community/workspaces/:id/layout. */
export interface LayoutEntry {
  id: string;
  parent_id: string | null;
  sort_order: number;
}

const refuse = (code: 'unknown_space' | 'invalid_parent' | 'too_deep') =>
  new BadRequestException({ error: 'bad_request', code: `community.layout.${code}` });

/** b#1272 N1: the trigger app.community_space_layout_check refused a layout the rules above let through (its 23514,
 *  every message "community_space_layout: ..."). Fired by the layout transaction itself (SET CONSTRAINTS ... IMMEDIATE),
 *  it reaches Prisma as a raw query failure (P2010) with the SQLSTATE in meta.code. It answers what the server's own
 *  check answers, 400 community.layout.invalid_parent; any other error is null here and passes on unchanged. */
export function triggerRefusal(e: unknown): BadRequestException | null {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2010') return null;
  const meta = e.meta ?? {};
  const said = typeof meta.message === 'string' ? meta.message : '';
  return meta.code === '23514' && /^(ERROR: )?community_space_layout: /.test(said)
    ? refuse('invalid_parent')
    : null;
}

/** Every row's parent is a live section of the same layout, never the row itself or below it, and no row sits deeper
 *  than MAX_SPACE_LEVELS (level 1 = the top level). Throws 400 community.layout.invalid_parent or .too_deep. */
export function checkLayout(rows: readonly LayoutRow[]): void {
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows) {
    const seen = new Set([row.id]);
    let level = 1;
    for (let up = row.parent_id; up !== null; ) {
      const parent = byId.get(up);
      if (!parent || parent.kind !== 'section' || seen.has(up)) throw refuse('invalid_parent');
      if (++level > MAX_SPACE_LEVELS) throw refuse('too_deep');
      seen.add(up);
      up = parent.parent_id;
    }
  }
}

/** The new layout after `entries` (a row not sent keeps its place), checked whole; returns the rows whose place
 *  changes. An id that is not a live space of this community, or one sent twice, is 400 community.layout.unknown_space
 *  (the same answer for another community's space, so its existence is never confirmed). */
export function planLayout(
  rows: readonly LayoutRow[],
  entries: readonly LayoutEntry[],
): LayoutRow[] {
  const sent = new Map<string, LayoutEntry>();
  const live = new Set(rows.map((r) => r.id));
  for (const e of entries) {
    if (!live.has(e.id) || sent.has(e.id)) throw refuse('unknown_space');
    sent.set(e.id, e);
  }
  const next = rows.map((r) => {
    const e = sent.get(r.id);
    return e ? { ...r, parent_id: e.parent_id, sort_order: e.sort_order } : r;
  });
  checkLayout(next);
  return next.filter(
    (r, i) => r.parent_id !== rows[i].parent_id || r.sort_order !== rows[i].sort_order,
  );
}

/** POST .../cohorts with a parent: the new space sits inside a live section of this community, at most
 *  MAX_SPACE_LEVELS deep (a new space has nothing inside it yet). */
export function checkNewParent(rows: readonly LayoutRow[], parentId: string): void {
  checkLayout([...rows, { id: '', parent_id: parentId, kind: 'chat', sort_order: 0 }]);
}

/** DELETE of a section: the spaces inside it move up to the section's own parent, in the section's place among its
 *  siblings and in their own order; the siblings close up around them (sort_order 0, 1, 2 ...). `rows` come in list
 *  order (sort_order, then oldest first). Returns the rows whose place changes. */
export function planLift(rows: readonly LayoutRow[], sectionId: string): LayoutRow[] {
  const section = rows.find((r) => r.id === sectionId);
  const inside = rows.filter((r) => r.parent_id === sectionId);
  if (!section || inside.length === 0) return [];
  const order = rows
    .filter((r) => r.parent_id === section.parent_id)
    .flatMap((r) => (r.id === sectionId ? inside : [r]));
  return order
    .map((r, i) => ({ ...r, parent_id: section.parent_id, sort_order: i }))
    .filter((r, i) => r.parent_id !== order[i].parent_id || r.sort_order !== order[i].sort_order);
}

/** GET /community/cohorts: a row's parent_id names a row of the same answer, else null, so a space whose section the
 *  caller cannot read (or has left) sits at the top level and no hidden section's id reaches her. */
export function listedParent(listed: ReadonlySet<string>, parentId: string | null): string | null {
  return parentId !== null && listed.has(parentId) ? parentId : null;
}
