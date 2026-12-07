import { Injectable, Logger } from '@nestjs/common';
import { JwksVerifierService } from '../../auth/jwks.service';
import { PrismaService } from '../../prisma.service';
import { membersNow } from '../community-space-access';
import { memberFirstName } from '../member-display-name';
import { INVITE_TOKEN_REGEX } from './community-public-invites.service';

/**
 * COMMUNITY-PUBLIC-PREVIEW-BE (203-D62, #203-E124): what a stranger sees from a public space link. Owner pick
 * #ALM-P5 = Style 1 "Channel" (#203-E139, "public link - style 1"): the space, the coach card and the coach's own
 * posts. Members' words, names, initials and photos never leave the server for anyone who is not a member, signed
 * in or not, so nothing here reads a member's row: the posts are the community coach's own top-level messages, the
 * replies and reactions under them are counts, and a member a post names becomes "a member".
 * The link opens a space by COMMUNITY-PUBLIC-SPACES-BE's one rule (takesLink and the join's own lookup): the link
 * row exists (a reset replaces it in place), the space is public, active, not archived and not a section, and its
 * community is not archived. Every other token finds nothing, and the callers answer that with one 404.
 */
export const PREVIEW_POSTS = 20;
/** PPV-10 (ctx#647): what a mention, or a member named in full, reads as before joining. */
export const A_MEMBER = 'a member';

export type PublicSpacePost = {
  id: string;
  title: string | null;
  text: string;
  created_at: string;
  pinned: boolean;
  reply_count: number;
  reactions: Record<string, number>;
};

export type PublicSpacePreview = {
  space: { name: string; description: string | null; member_count: number };
  coach: {
    first_name: string;
    business_name: string | null;
    role_line: string | null;
    photo_url: string | null;
    initial: string;
  };
  posts: PublicSpacePost[];
  has_older: boolean;
  viewer: { is_member: boolean; is_coach: boolean; first_name: string } | null;
};

const NAME_CHAR = '[\\p{L}\\p{N}_]';
const WORD = `${NAME_CHAR}(?:[\\p{L}\\p{N}_.'-]*${NAME_CHAR})?`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** An "@" takes its word and at most this many words in all, on its line: the words a name can have (STEP), and
 *  one lower-case word among them (steps). */
export const MENTION_WORDS = 4;
/** On one line (ruling 7465495665 item 1, ruling 7470583688 item 1): an initial is any one letter, either case, with
 *  or without its full stop, and a letter joined to the rest of its word by "'", "-" or "." is no initial (1a); a
 *  title keeps its full stop; a listed particle, or a "d'" joined to the next word, goes with the word after it and
 *  is not counted (1c); a script with no capitals counts as capitalised (d); case is Unicode letter case (1c). */
const GAP = '[^\\S\\r\\n]+';
const ALONE = '(?![\\p{L}\\p{N}_])';
const INITIALS = `(?:\\p{L}\\.)*\\p{L}\\.?(?![\\p{L}\\p{N}_.'-])`;
const TITLE = `(?:[Dd]r|[Mm]rs?|[Mm][sx]|[Pp]rof|[Cc]oach|[Ss]te?|[JjSs]r)\\.${ALONE}`;
const PARTICLE = '(?:de[lr]?|della|d[aiou]|l[ae]|v[ao]n|bint?|ibn|ben|[ae]l|d[ao]s|y|ter|zu)';
const UPPER = `[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}](?:[\\p{L}\\p{N}_.'-]*${NAME_CHAR})?`;
const LOWER = `\\p{Ll}(?:[\\p{L}\\p{N}_.'-]*${NAME_CHAR})?`;
const STEP = `${GAP}(?:(?:(?:${PARTICLE}${GAP}){1,2}|d')${WORD}|${INITIALS}|${TITLE}|${UPPER})`;
/** Up to `n` words after the "@" word: steps, and one lower-case word once among them, never the "@" word itself;
 *  an initial is a step, so it does not use the lower-case word up (1b, its price "@Dana great job": "a member job"). */
const steps = (n: number): string =>
  n === 0 ? '' : `(?:${STEP}${steps(n - 1)}|(?!)${GAP}${LOWER}(?:${STEP}){0,${n - 1}})?`;
const MENTION = new RegExp(
  `(?<![\\p{L}\\p{N}_@])@(?:${TITLE}${GAP})?(?:${INITIALS}|${WORD})${steps(MENTION_WORDS - 1)}`,
  'gu',
);
/** Where a listed name typed with "@" ends, the "@" rule carries on (a): the rest of its word, then its steps. */
const MORE = new RegExp(`(?:[\\p{L}\\p{N}_.'-]*${NAME_CHAR})?${steps(MENTION_WORDS - 1)}`, 'uy');
/** A name's last word that is not its surname ("Dana Lee Jr." is also "Dana Lee"). */
const SUFFIX = /^(?:jr|sr|ii|iii|iv)\.?$/i;
/** The form both sides are matched in: compatibility letters ("＠" is "@"), no accents (composed or decomposed),
 *  one apostrophe. Case is left to the matcher, so a capitalised word after "@" can still be told. */
const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u2018\u2019\u02BC]/g, "'");

/** Every match of `re` on the folded text becomes "a member" in the text as typed (a mark right after it goes too). */
function swapFolded(text: string, re: RegExp, more?: RegExp): string {
  let folded = '';
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const ch of text) {
    const f = ch.charCodeAt(0) < 0x80 ? ch : fold(ch);
    for (let k = 0; k < f.length; k += 1) {
      from.push(at);
      to.push(at + ch.length);
    }
    folded += f;
    at += ch.length;
  }
  let out = '';
  let kept = 0;
  for (const m of folded.matchAll(re)) {
    const s = m.index ?? 0;
    let e = s + m[0].length;
    if (e === s || from[s] < kept) continue;
    if (more && folded[s] === '@') {
      more.lastIndex = e;
      if (more.exec(folded)) e = more.lastIndex;
    }
    out += text.slice(kept, from[s]) + A_MEMBER;
    kept = Math.max(to[e - 1], e < folded.length ? from[e] : text.length);
  }
  return out + text.slice(kept);
}

/** Between two words of a listed name: blanks or a hyphen, either for the other (item 2b), and a middle initial with
 *  or without its full stop (2c). */
const NAME_GAP = '(?:[\\s-]+\\p{L}\\.?)?[\\s-]+';

/** The names as one pattern, shared prefixes once (a trie), so a text is read once whatever the number of names;
 *  where a name continues a shorter one, the longer is tried first. Built with a loop and an explicit stack, children
 *  before their parent, never a call per character: that overflowed the stack on a long stored name (F2, item 3a). */
export function namesPattern(forms: string[][]): string {
  type Node = { next: Map<string, Node>; end: boolean };
  const root: Node = { next: new Map(), end: false };
  for (const words of forms) {
    let node = root;
    const name = words.join(' ').replace(/[\s-]+/g, ' ');
    for (const t of name.trim().toLowerCase()) {
      const child = node.next.get(t) ?? { next: new Map(), end: false };
      node.next.set(t, child);
      node = child;
    }
    node.end = true;
  }
  const order: Node[] = [];
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    order.push(node);
    stack.push(...node.next.values());
  }
  const pattern = new Map<Node, string>();
  for (const node of order.reverse()) {
    const ways = [...node.next].map(
      ([t, n]) => (t === ' ' ? NAME_GAP : escapeRe(t)) + (pattern.get(n) ?? ''),
    );
    pattern.set(
      node,
      ways.length === 0
        ? ''
        : ways.length === 1 && !node.end
          ? ways[0]
          : `(?:${ways.join('|')}${node.end ? '|' : ''})`,
    );
  }
  return pattern.get(root) ?? '';
}

/** The longest stored name, folded, that is listed (item 3b): a longer one adds nothing to the pattern, so it can
 *  neither throw nor stop another name from being swapped; typed after "@" it is still swapped by the "@" rule. */
export const NAME_MAX = 120;

/**
 * One matcher for a request (LS-1285 C5): every stored full name of `fullNames` with two words or more that hold a
 * letter or a digit, folded, in one pattern, with or without "@", in any case and spacing; a longer stored name also
 * matches its first and last word and its first two words, a suffix set aside. Then every "@" left, with the words
 * after it on its line that a name can have, one of them lower-case (MENTION_WORDS in all), so "@Priya Nair kapoor"
 * reads "a member", never "a member kapoor"; a word past them stays as typed, and the everyday word they take is the
 * price (ruling 7470583688 item 1b: "@Dana great job" reads "a member job"). An "@" after a letter or digit (an
 * address) stays. A first name typed without "@" is the coach's own words and stays (C1, v1.1).
 * Cost: each text is folded and read once by each of the two patterns; the texts are at most PREVIEW_POSTS posts of
 * 4,000 characters, a name of 120 and a description of 2,000.
 */
export function memberNameSwap(fullNames: readonly string[]): (text: string) => string {
  const forms = new Map<string, string[]>();
  for (const n of fullNames) {
    const name = fold(n).trim();
    if (name.length > NAME_MAX) continue;
    // A word with no letter or digit ("-", "…", an emoji) is no part of a name: it goes before the count, so "the -"
    // lists nothing and "Mary - Jane Smith" lists "Mary Jane", never a lone "Mary" (ruling 7470583688 item 2).
    const words = name.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
    const core =
      words.length > 2 && SUFFIX.test(words[words.length - 1]) ? words.slice(0, -1) : words;
    if (core.length < 2) continue;
    // Also its first and second word (item 2a).
    for (const f of [words, core, [core[0], core[core.length - 1]], core.slice(0, 2)])
      forms.set(f.join(' ').toLowerCase(), f);
  }
  const known =
    forms.size > 0
      ? new RegExp(`(?<!${NAME_CHAR})@?${namesPattern([...forms.values()])}(?!${NAME_CHAR})`, 'giu')
      : null;
  return (text) => swapFolded(known ? swapFolded(text, known, MORE) : text, MENTION);
}

/** The swap for one text (the matcher of memberNameSwap). */
export function withoutMemberNames(text: string, fullNames: readonly string[]): string {
  return memberNameSwap(fullNames)(text);
}

type SpaceRow = {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  coach_id: string;
};

@Injectable()
export class CommunityPublicPreviewService {
  private readonly logger = new Logger(CommunityPublicPreviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwks: JwksVerifierService,
  ) {}

  /** The preview the link opens, or null when it opens nothing (the caller answers one 404 for every such token). */
  async find(token: string, authorization?: string): Promise<PublicSpacePreview | null> {
    if (!INVITE_TOKEN_REGEX.test(token)) return null;
    const [space] = await this.prisma.$queryRaw<SpaceRow[]>`
      SELECT c."id"::text AS "id", c."workspace_id"::text AS "workspace_id", c."name", c."description", w."coach_id"
      FROM "community_space_invites" i
      JOIN "community_cohorts" c ON c."id" = i."cohort_id"
      JOIN "community_workspaces" w ON w."id" = c."workspace_id"
      WHERE i."token" = ${token}
        AND c."visibility" = 'public' AND c."status" = 'active' AND c."archived_at" IS NULL AND c."kind" <> 'section'
        AND w."archived_at" IS NULL`;
    if (!space) return null;
    const [members, coach, rows, viewer] = await Promise.all([
      membersNow(this.prisma, space),
      this.prisma.user.findUniqueOrThrow({
        where: { id: space.coach_id },
        select: {
          name: true,
          profile: { select: { avatar_url: true } },
          coach_profile: { select: { business_name: true, headline: true } },
        },
      }),
      // The community coach's own top-level text posts in this space's chat, live, newest first (one more than shown,
      // to tell has_older). Nobody else's row is read.
      this.prisma.communityMessage.findMany({
        where: {
          cohort_id: space.id,
          scope: 'cohort',
          sender_id: space.coach_id,
          parent_message_id: null,
          plan_context_type: null,
          kind: 'text',
          deleted_at: null,
          visibility: 'active',
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: PREVIEW_POSTS + 1,
        select: { id: true, body: true, created_at: true },
      }),
      this.viewer(authorization),
    ]);
    const shown = rows.slice(0, PREVIEW_POSTS);
    const [counts, names] = await Promise.all([
      this.counts(
        space,
        shown.map((r) => r.id),
      ),
      this.peopleNames(space),
    ]);
    // Fail closed (F2): a text the swap cannot read is left out of the answer, never sent as typed, and find() still
    // answers. The log names the space and the error's name only: a RegExp's message can hold the stored names.
    let swap: (text: string) => string;
    try {
      swap = memberNameSwap(names);
    } catch (err) {
      swap = () => {
        throw err;
      };
    }
    const said = (text: string): string | null => {
      try {
        return swap(text);
      } catch (err) {
        this.logger.warn(
          `preview swap failed in space ${space.id} (${err instanceof Error ? err.name : 'error'})`,
        );
        return null;
      }
    };
    const kept = shown.flatMap((r) => {
      const text = said(r.body ?? '');
      return text === null ? [] : [{ ...r, text }];
    });
    const firstName = (coach.name ?? '').trim().split(/\s+/)[0] || 'Coach';
    return {
      space: {
        name: said(space.name) ?? '',
        description: space.description && said(space.description),
        member_count: members.length,
      },
      coach: {
        first_name: firstName,
        business_name: coach.coach_profile?.business_name ?? null,
        role_line: coach.coach_profile?.headline ?? null,
        photo_url: coach.profile?.avatar_url ?? null,
        initial: firstName.charAt(0).toUpperCase(),
      },
      posts: kept.map((r) => ({
        id: r.id,
        // The space chat has no title and no pin; the drawn shape keeps both (null, false).
        title: null,
        text: r.text,
        created_at: r.created_at.toISOString(),
        pinned: false,
        reply_count: counts.replies.get(r.id) ?? 0,
        reactions: counts.reactions.get(r.id) ?? {},
      })),
      has_older: rows.length > PREVIEW_POSTS,
      viewer: viewer && {
        is_member: members.includes(viewer.id),
        is_coach: viewer.id === space.coach_id,
        first_name: memberFirstName(viewer.name),
      },
    };
  }

  /**
   * Live replies under each post and its reactions by kind, never who. The app's one count rule
   * (common/count-rule.ts): nothing by a member banned from the community, or by one who left it, adds 1.
   */
  private async counts(space: SpaceRow, ids: string[]) {
    const replies = new Map<string, number>();
    const reactions = new Map<string, Record<string, number>>();
    if (ids.length === 0) return { replies, reactions };
    const [r, x] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; n: number }[]>`
        SELECT m."parent_message_id"::text AS "id", count(*)::int AS "n" FROM "community_messages" m
        WHERE m."parent_message_id" = ANY(${ids}::uuid[]) AND m."cohort_id" = ${space.id}::uuid
          AND m."scope" = 'cohort' AND m."plan_context_type" IS NULL AND m."deleted_at" IS NULL AND m."visibility" = 'active'
          AND app.community_author_unbanned(m."workspace_id", m."sender_id")
          AND app.community_author_stays(m."workspace_id", m."cohort_id", m."sender_id")
        GROUP BY 1`,
      this.prisma.$queryRaw<{ id: string; kind: string; n: number }[]>`
        SELECT x."target_id"::text AS "id", x."response_kind" AS "kind", count(*)::int AS "n" FROM "community_responses" x
        WHERE x."target_type" = 'message' AND x."target_id" = ANY(${ids}::uuid[]) AND x."workspace_id" = ${space.workspace_id}::uuid
          AND app.community_author_unbanned(x."workspace_id", x."user_id")
          AND app.community_author_stays(x."workspace_id", ${space.id}::uuid, x."user_id")
        GROUP BY 1, 2 ORDER BY min(x."created_at")`,
    ]);
    for (const row of r) replies.set(row.id, row.n);
    for (const row of x) reactions.set(row.id, { ...reactions.get(row.id), [row.kind]: row.n });
    return { replies, reactions };
  }

  /**
   * F1 (OPERATOR RULING 7453251120 item 1): the stored name of everyone the coach's community knows, the coach left
   * out, any status: a row in any space of his workspace, his clients, anyone who bought his package, anyone who
   * wrote in this space or reacted in his community (a reaction has no relation to its space). This starts from
   * readersNow's candidates (community-space-access.ts:74-77), never its result: its access rule drops exactly the
   * people with no row here. One statement.
   */
  private async peopleNames(space: SpaceRow): Promise<string[]> {
    const people = await this.prisma.user.findMany({
      where: {
        id: { not: space.coach_id },
        OR: [
          { coach_id: space.coach_id },
          { community_memberships: { some: { workspace_id: space.workspace_id } } },
          { purchases_as_client: { some: { coach_user_id: space.coach_id } } },
          { community_messages_sent: { some: { cohort_id: space.id } } },
          { community_responses: { some: { workspace_id: space.workspace_id } } },
        ],
      },
      select: { name: true },
    });
    return people.map((p) => p.name ?? '').filter((n) => n.trim().length > 0);
  }

  /** The signed-in person, when the request carries a valid session; otherwise none (the preview needs no sign-in). */
  private async viewer(
    authorization?: string,
  ): Promise<{ id: string; name: string | null } | null> {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (!token) return null;
    let sub: unknown;
    try {
      sub = (await this.jwks.verify(token)).sub;
    } catch (err) {
      this.logger.debug(
        `preview viewer: no valid session (${err instanceof Error ? err.name : 'error'})`,
      );
      return null;
    }
    if (typeof sub !== 'string') return null;
    const user = await this.prisma.user.findUnique({
      where: { supabase_id: sub },
      select: { id: true, name: true, deleted_at: true, deletion_scheduled_at: true },
    });
    return user && !user.deleted_at && !user.deletion_scheduled_at
      ? { id: user.id, name: user.name }
      : null;
  }
}
