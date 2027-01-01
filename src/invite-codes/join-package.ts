import type { CoachPackage, InviteGrantMode, Prisma } from '@prisma/client';
import type { ChargeQuote } from '../checkout/checkout.service';
import { isFreeOffer } from '../packages/packages.service';

// B-PACKAGE-135 — owner 2026-10-09: a coached client ALWAYS has a package.
// Every coach code or link carries exactly one: (1) the package the coach
// picked for that code while usable, else (2) the coach's first usable
// package (oldest first), else (3) a free "Getting started" package created
// the first time it is needed. Usable = own, active, not archived, published,
// no signed coach agreement needed. Free (a $0 package, or a free / prepaid
// code) -> granted at once via the $0 grant path; paid -> the existing in-app
// checkout, coachless until the purchase's entitlement attaches them.
// JOIN-LINK-FREE-BE: nobody chose the package of step 3, so in step 2 it is the
// default only while the coach has no other usable one (isAutomatic).
// START-SELF: a free join for which nobody picked a package is given the coach's welcome package, if one is chosen
// (welcomeInstead). It never turns a paid join into a free one.
// #ALM-E109: a paid join also lists the coach's other usable paid packages (`options`) to pick.

export const GETTING_STARTED_PACKAGE_NAME = 'Getting started';

type PackageDb = Pick<Prisma.TransactionClient, 'coachPackage'>;

/** The package screen after a code or link is accepted. */
export type JoinPackageView = {
  id: string;
  name: string;
  /** The coach's own words on the plan, its refund rule with them: read before paying. */
  description: string | null;
  amount_cents: number;
  currency: string;
  billing_type: string;
  interval: string | null;
  interval_count: number;
  recurring_amount_cents: number | null;
  recurring_interval: string | null;
  recurring_interval_count: number | null;
  duration_periods: number | null;
  trial_days: number;
  /** True when the client pays nothing in the app for this join. */
  is_free: boolean;
  /**
   * JOINQUOTE — what paying for this join charges THIS client today and when
   * the next charge falls (packageQuote, the rule of the client package reads).
   * Only on a join paid in the app; null when granted. Valid when read.
   */
  quote: ChargeQuote | null;
};

export type JoinOutcome = {
  /** granted = attached with the package now; checkout_required = pay in the app first, still coachless. */
  status: 'granted' | 'checkout_required';
  /** How a granted package was given: free ($0 or a free code) or prepaid (paid to the coach outside the app). */
  grant_mode: InviteGrantMode;
  package: JoinPackageView;
  coach: { id: string; first_name: string };
  /** The stored code; the app sends it as `join_code` to the checkout for a paid join. */
  code: string;
  /**
   * #ALM-E109 — checkout_required only: every package this code may buy, `package` first, then
   * the coach's other usable paid packages oldest first, each with its quote. Absent when granted.
   */
  options?: JoinPackageView[];
};

function usable(pkg: CoachPackage | null, coachId: string): pkg is CoachPackage {
  return (
    !!pkg &&
    pkg.coach_id === coachId &&
    pkg.is_active &&
    !pkg.archived_at &&
    !!pkg.published_at &&
    !(pkg.requires_contract && pkg.contract_template_id)
  );
}

/** The free package step 3 made. Renamed or priced by the coach, it is the coach's own. */
function isAutomatic(pkg: CoachPackage): boolean {
  return pkg.name === GETTING_STARTED_PACKAGE_NAME && isFreeOffer(pkg);
}

/** The coach's usable packages, oldest first. */
async function usablePackages(db: PackageDb, coachId: string): Promise<CoachPackage[]> {
  const rows = await db.coachPackage.findMany({
    where: { coach_id: coachId, is_active: true, archived_at: null, published_at: { not: null } },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });
  return rows.filter((r) => usable(r, coachId));
}

/** Steps 1 and 2 above (no write). Null only for a coach with no usable package. */
export async function findJoinPackage(
  db: PackageDb,
  coachId: string,
  pickedPackageId: string | null,
): Promise<CoachPackage | null> {
  if (pickedPackageId) {
    const picked = await db.coachPackage.findUnique({ where: { id: pickedPackageId } });
    if (usable(picked, coachId)) return picked;
  }
  const first = await db.coachPackage.findFirst({
    where: {
      coach_id: coachId,
      is_active: true,
      archived_at: null,
      published_at: { not: null },
      NOT: { requires_contract: true, contract_template_id: { not: null } },
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });
  if (!usable(first, coachId)) return null;
  if (!isAutomatic(first)) return first;
  return (await usablePackages(db, coachId)).find((r) => !isAutomatic(r)) ?? first;
}

/** #ALM-E109 — a package a paid join lists and its checkout accepts: usable and not free. */
export function isJoinOption(pkg: CoachPackage | null, coachId: string): boolean {
  return usable(pkg, coachId) && !isFreeOffer(pkg);
}

/** #ALM-E109 — a paid join's options: its package, then the coach's others, oldest first. */
export async function findJoinOptions(
  db: PackageDb,
  coachId: string,
  first: CoachPackage,
): Promise<CoachPackage[]> {
  const rows = await usablePackages(db, coachId);
  return [first, ...rows.filter((r) => r.id !== first.id && isJoinOption(r, coachId))];
}

/** Step 3: the coach's free "Getting started" package, published so it can be joined at once. */
export async function createGettingStartedPackage(
  db: PackageDb,
  coachId: string,
): Promise<CoachPackage> {
  const now = new Date();
  return db.coachPackage.create({
    data: {
      coach_id: coachId,
      name: GETTING_STARTED_PACKAGE_NAME,
      amount_cents: 0,
      currency: 'usd',
      billing_type: 'one_time',
      is_active: true,
      published_at: now,
      first_published_at: now,
    },
  });
}

/**
 * How this join is given. The coach's free / prepaid choice for the picked
 * package stands; otherwise a $0 one-time package is free and anything else
 * is paid in the app ('none').
 */
export function joinGrantMode(
  pkg: CoachPackage,
  picked: { package_id: string | null; grant_mode: InviteGrantMode } | null,
): InviteGrantMode {
  if (picked && picked.package_id === pkg.id && picked.grant_mode !== 'none')
    return picked.grant_mode;
  return isFreeOffer(pkg) ? 'free' : 'none';
}

/**
 * LOCK-HOLDS-BE: the coach picked this package for this very code. Not so the coach's default, nor
 * the free package that the set-up puts on the coach's own link.
 */
export function givenOnPurpose(
  pkg: CoachPackage,
  code: { package_id: string | null; coach_link: boolean },
): boolean {
  return pkg.id === code.package_id && !(code.coach_link && isFreeOffer(pkg));
}

/**
 * START-SELF: the package a join is given in the place of `pkg`: the coach's welcome package, when the join is free
 * and nobody picked `pkg` for it. A package to pay for, a free code for one, and a coach who chose none stay as is.
 */
export async function welcomeInstead(
  db: PackageDb,
  pkg: CoachPackage,
  code: { package_id: string | null; grant_mode: InviteGrantMode; coach_link: boolean },
): Promise<CoachPackage> {
  if (joinGrantMode(pkg, code) !== 'free' || givenOnPurpose(pkg, code)) return pkg;
  const chosen = await db.coachPackage.findFirst({
    where: { coach_id: pkg.coach_id, welcome: true },
  });
  return canWelcome(chosen, pkg.coach_id) ? chosen : pkg;
}

/** START-SELF: a package a coach may give to everyone who joins: usable, and nothing to charge. */
export function canWelcome(pkg: CoachPackage | null, coachId: string): pkg is CoachPackage {
  return usable(pkg, coachId) && isFreeOffer(pkg);
}

export function joinPackageView(pkg: CoachPackage, mode: InviteGrantMode): JoinPackageView {
  return {
    id: pkg.id,
    name: pkg.name,
    description: pkg.description ?? null,
    amount_cents: pkg.amount_cents,
    currency: pkg.currency,
    billing_type: pkg.billing_type,
    interval: pkg.interval ?? null,
    interval_count: pkg.interval_count,
    recurring_amount_cents: pkg.recurring_amount_cents ?? null,
    recurring_interval: pkg.recurring_interval ?? null,
    recurring_interval_count: pkg.recurring_interval_count ?? null,
    duration_periods: pkg.duration_periods ?? null,
    trial_days: pkg.trial_days ?? 0,
    is_free: mode === 'free',
    quote: null,
  };
}

export function coachFirstName(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] ?? '';
}

/**
 * PAID-JOIN-INVITE-BE — the code a paid join was allowed with, kept in the purchase's `grant_metadata`
 * until the money is there. Never with a `source`: only free access has one.
 */
export type PaidJoinCode = {
  /** The code as stored, not as typed. */
  join_code: string;
  /** The invite it is; null for the coach's own link. */
  join_invite_code_id: string | null;
};

/** An open sheet handed out again, now through this code: this one counts when it is paid. */
export async function keepPaidJoinCode(
  db: Pick<Prisma.TransactionClient, 'clientPurchase'>,
  purchaseId: string,
  joinCode: PaidJoinCode | false,
): Promise<void> {
  if (!joinCode) return;
  await db.clientPurchase.updateMany({
    where: { id: purchaseId },
    data: { grant_metadata: joinCode },
  });
}

/**
 * The paid join completes: in the purchase's entitlement transaction a buyer
 * who is a student with NO coach becomes the package coach's client. Never
 * re-parents (a client of any coach is left alone) and never rewrites a role.
 */
export async function attachPaidJoinTx(
  tx: Pick<Prisma.TransactionClient, 'user'>,
  clientId: string,
  coachId: string,
): Promise<boolean> {
  const res = await tx.user.updateMany({
    where: { id: clientId, role: 'student', coach_id: null },
    data: { coach_id: coachId },
  });
  return res.count === 1;
}

/**
 * PAID-JOIN-INVITE-BE — the join just attached counts as a free one does: a place of the invite and
 * one ledger row, with the package bought. The money wins: an invite turned off, run out or filled
 * since the payment began refuses nothing. A place is taken only while one is free, and the name of
 * whoever came first stays. No code on the purchase: nothing is written.
 */
export async function countPaidJoinTx(
  tx: Pick<Prisma.TransactionClient, 'clientPurchase' | 'inviteCode' | 'inviteRedemption'>,
  purchaseId: string,
  clientId: string,
  coachId: string,
): Promise<void> {
  const bought = await tx.clientPurchase.findUnique({
    where: { id: purchaseId },
    select: { package_id: true, grant_metadata: true },
  });
  const kept = (bought?.grant_metadata ?? {}) as Partial<PaidJoinCode>;
  if (!bought || !kept.join_code) return;
  const invite = kept.join_invite_code_id
    ? await tx.inviteCode.findUnique({
        where: { id: kept.join_invite_code_id },
        select: { id: true, max_uses: true },
      })
    : null;
  if (invite) {
    const free = invite.max_uses === null ? {} : { used_count: { lt: invite.max_uses } };
    await tx.inviteCode.updateMany({
      where: { id: invite.id, ...free },
      data: { used_count: { increment: 1 } },
    });
    await tx.inviteCode.updateMany({
      where: { id: invite.id, accepted_by_user_id: null },
      data: { accepted_by_user_id: clientId, accepted_at: new Date() },
    });
  }
  await tx.inviteRedemption.create({
    data: {
      coach_id: coachId,
      client_user_id: clientId,
      invite_code_id: invite?.id ?? null,
      code: kept.join_code,
      source: kept.join_invite_code_id ? 'invite_code' : 'coach_link',
      package_id: bought.package_id,
    },
  });
}
