/**
 * COMMUNITY-MENTIONS-BE (203-D62, #203-E124; it feeds S2_c11_activity; R1 #ALM-E88): whom a space chat message
 * names and where, behind FEATURE_COMMUNITY_MENTIONS (off unless "true"). The send's and the edit's `mentions`
 * places are checked in the message's transaction (`mentionRows`: mentionable() and the four word checks of
 * `keptPlaces`) and written with it (community_message_mentions, 20270502012500); every read and answer of the
 * message carries them through `mentionsFor`, as the reader may see them now. Activity's `men` source
 * (community-activity.service.ts) and the mention push (space-push-policy.ts) read the same rows.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma.service';
import { fullNamesFor } from '../community-space-access';
import { memberFirstName, memberName } from '../member-display-name';
import { withoutHiddenInWords } from '../safety/community-content-filter';

export const mentionsOn = (): boolean => process.env.FEATURE_COMMUNITY_MENTIONS === 'true';

/** The most places one message names (CreateMessageDto.mentions). */
export const MENTIONS_MAX = 20;

/** R1: where a body names a person, in UTF-16 code units of the body as stored (as JavaScript and the phone count). */
export type MentionPlace = { start: number; length: number };

/** R1: a place a send or an edit asks for. */
export type AskedPlace = MentionPlace & { user_id: string };

/** A person a message names: their id, the name the chat shows this reader for them, and where the body names them. */
export interface MessageMention {
  id: string;
  name: string;
  places: MentionPlace[];
}

/** One stored row: a person and every place kept for them, in body order. */
export type MentionRow = { user_id: string; places: MentionPlace[] };

/**
 * A message's words are stored once for the whole space, so where they name a person they hold the first name only:
 * "@Rae Lund" on an asked place is stored as "@Rae", and the places behind it move up. The name each reader may see
 * is put there at every read (inReadersNames). The place alone decides: nothing is looked up, and the answer tells
 * the sender nothing. Pure.
 */
export function inFirstNames<P extends readonly AskedPlace[] | undefined>(
  body: string,
  asked: P,
): { body: string; places: P } {
  const cuts: { start: number; from: number; to: number }[] = [];
  for (const { start, length } of asked ?? []) {
    const to = start + length;
    const inside = Number.isInteger(start) && Number.isInteger(length) && start >= 0;
    const first = inside && to <= body.length && /^@\S+(?=\s.*\S$)/s.exec(body.slice(start, to));
    if (!first || cuts.some((c) => start < c.to && c.start < to)) continue;
    cuts.push({ start, from: start + first[0].length, to });
  }
  if (cuts.length === 0) return { body, places: asked };
  cuts.sort((a, b) => a.start - b.start);
  const moved = (i: number) =>
    cuts.reduce((at, c) => at - Math.max(0, Math.min(i, c.to) - c.from), i);
  let words = '';
  let at = 0;
  for (const c of cuts) {
    words += body.slice(at, c.from);
    at = c.to;
  }
  const places = asked?.map((p) => ({
    ...p,
    start: moved(p.start),
    length: moved(p.start + p.length) - moved(p.start),
  }));
  return { body: words + body.slice(at), places: places as readonly AskedPlace[] as P };
}

/**
 * At reading: the words as this reader sees them, with the name of now on every place `mentions` (mentionsFor) gives:
 * the coach reads "@Rae Lund" where another client reads "@Rae". The places are those of these words. Pure.
 */
export function inReadersNames(
  body: string,
  mentions: readonly MessageMention[],
): { body: string; mentions: MessageMention[] } {
  const named = mentions.map((m) => ({ ...m, places: [] as MentionPlace[] }));
  const at = mentions
    .flatMap((m, i) => m.places.map((p) => ({ ...p, to: named[i] })))
    .sort((a, b) => a.start - b.start);
  let words = '';
  let from = 0;
  for (const { start, length, to } of at) {
    if (start < from || start + length > body.length) continue; // never: keptPlaces checked them at the write
    const tag = `@${withoutHiddenInWords(to.name)}`;
    words += body.slice(from, start);
    to.places.push({ start: words.length, length: tag.length });
    words += tag;
    from = start + length;
  }
  return { body: words + body.slice(from), mentions: named };
}

/**
 * R1's four word checks, the one rule of every write path (a text message, a thread reply, a photo caption, an
 * edit). Of `asked`, in order, a place is kept when it lies inside `body`, starts with "@", overlaps no place kept
 * before it, and the words after the "@" are `names.get(user_id)`: the first name (inFirstNames), held only for
 * people mentionable() passes. Any other place is dropped without a word (its words stay plain); a person with no
 * place kept is not stored. Pure.
 */
export function keptPlaces(
  body: string,
  asked: readonly AskedPlace[],
  names: ReadonlyMap<string, string>,
): MentionRow[] {
  const kept: AskedPlace[] = [];
  for (const p of asked) {
    const { start, length } = p;
    const end = start + length;
    const inside =
      Number.isInteger(start) &&
      Number.isInteger(length) &&
      start >= 0 &&
      length > 1 &&
      end <= body.length;
    if (!inside || body[start] !== '@') continue;
    if (body.slice(start + 1, end) !== names.get(p.user_id)) continue;
    if (kept.some((k) => start < k.start + k.length && k.start < end)) continue;
    kept.push(p);
  }
  const rows = new Map<string, MentionPlace[]>();
  for (const { user_id, start, length } of kept)
    rows.set(user_id, [...(rows.get(user_id) ?? []), { start, length }]);
  return [...rows].map(([user_id, places]) => ({
    user_id,
    places: places.sort((a, b) => a.start - b.start),
  }));
}

/**
 * At sending or editing, in the message's transaction `db`: of the people `ids` names, each who is not the sender,
 * can read the space now (app.community_can_access: a ban, a move to another coach or a lost package closes it),
 * has not left it, and is in no block either way with the sender, with their stored name. Any other id is dropped
 * without a word: a 400 would tell the sender of a block, a ban or a departure. One round trip.
 */
export async function mentionable(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  cohortId: string,
  senderId: string,
  ids: readonly string[],
): Promise<{ id: string; name: string | null }[]> {
  const asked = [...new Set(ids)].filter((id) => id !== senderId);
  if (asked.length === 0) return [];
  return db.$queryRaw<{ id: string; name: string | null }[]>`
    SELECT u."id", u."name" FROM "User" u
    WHERE u."id" = ANY(${asked}::text[])
      AND app.community_can_access(${cohortId}::uuid, u."id")
      AND NOT EXISTS (SELECT 1 FROM "community_cohorts" c JOIN "community_workspaces" w ON w."id" = c."workspace_id"
                      WHERE c."id" = ${cohortId}::uuid AND w."coach_id" = u."id" AND u."role" NOT IN ('coach', 'owner'))
      AND NOT EXISTS (SELECT 1 FROM "community_space_reads" r
                      WHERE r."cohort_id" = ${cohortId}::uuid AND r."user_id" = u."id" AND r."left_at" IS NOT NULL)
      AND NOT app.users_in_block(${senderId}, u."id")`;
}

/** R1: the rows a write of `body` stores, in its transaction `db`: mentionable(), then keptPlaces(). */
export async function mentionRows(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  cohortId: string,
  senderId: string,
  body: string,
  asked: readonly AskedPlace[],
): Promise<MentionRow[]> {
  const people = await mentionable(
    db,
    cohortId,
    senderId,
    asked.map((p) => p.user_id),
  );
  const first = (name: string | null) => withoutHiddenInWords(memberFirstName(name));
  return keptPlaces(body, asked, new Map(people.map((p) => [p.id, first(p.name)])));
}

/**
 * At reading: whom each of these live messages names and where, as `viewerId` may see them now: the person named
 * can read the space now (app.community_can_access), has not left it, and is in no block either way with the
 * reader. Each with the name the chat shows this reader (memberName with fullNamesFor). The
 * caller asks only for rows the reader may read in the space: none for a deleted or removed row or a row read from
 * outside the space.
 */
export async function mentionsFor(
  prisma: PrismaService,
  viewerId: string,
  workspaceId: string,
  messageIds: readonly string[],
): Promise<Map<string, MessageMention[]>> {
  const out = new Map<string, MessageMention[]>();
  if (messageIds.length === 0) return out;
  const rows = await prisma.$queryRaw<
    {
      message_id: string;
      user_id: string;
      cohort_id: string;
      name: string | null;
      places: MentionPlace[];
    }[]
  >`
    SELECT mm."message_id"::text AS "message_id", mm."user_id", mm."cohort_id"::text AS "cohort_id", u."name",
           mm."places"
    FROM "community_message_mentions" mm JOIN "User" u ON u."id" = mm."user_id"
    WHERE mm."message_id" = ANY(${[...messageIds]}::uuid[])
      AND app.community_can_access(mm."cohort_id", mm."user_id")
      AND NOT EXISTS (SELECT 1 FROM "community_cohorts" c JOIN "community_workspaces" w ON w."id" = c."workspace_id"
                      WHERE c."id" = mm."cohort_id" AND w."coach_id" = u."id" AND u."role" NOT IN ('coach', 'owner'))
      AND NOT EXISTS (SELECT 1 FROM "community_space_reads" r
                      WHERE r."cohort_id" = mm."cohort_id" AND r."user_id" = mm."user_id" AND r."left_at" IS NOT NULL)
      AND NOT app.users_in_block(${viewerId}, mm."user_id")
    ORDER BY mm."created_at", mm."user_id"`;
  if (rows.length === 0) return out;
  const full = await fullNamesFor(
    prisma,
    viewerId,
    workspaceId,
    rows.map((r) => [r.cohort_id, r.user_id] as const),
  );
  for (const r of rows) {
    const named = out.get(r.message_id) ?? [];
    named.push({
      id: r.user_id,
      name: memberName(r.name, full(r.cohort_id, r.user_id)),
      places: r.places,
    });
    out.set(r.message_id, named);
  }
  return out;
}
