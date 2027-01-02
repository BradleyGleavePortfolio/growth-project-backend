import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { closedPiecesOf, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { ConsentScope } from '../consent/consent.service';
import { countNotKnown, type FoodsWithoutNumber } from '../food/food-not-known';
import { resolveDisplayedTargets } from '../macros/macro-calculator';
import { clientClocks, localDate } from '../packages/drip-fire-at';
import { PrismaService } from '../prisma.service';
import { dayMore, plannedDay } from '../workout/planned-day';
import { CoachService } from './coach.service';
import type { FirstDaysScanDto, Scan } from './first-days.dto';

const DAY_MS = 86_400_000;
const DAYS = 30;
const WEEK = 7;
/** The client's page and the coach's list keep a client for another 30 days: time for the scan, the talk and the decision. */
const KEPT = 2 * DAYS;

type Caller = { id: string; role?: string };
/** A day as the phone writes it, YYYY-MM-DD. */
const plus = (day: string, days: number) =>
  new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
const between = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS;
const asDay = (date: Date) => date.toISOString().slice(0, 10);
const earlier = (a: string, b: string) => (a < b ? a : b);

const CLIENT = {
  ...{ id: true, name: true, coach_id: true },
  profile: {
    select: {
      ...{ macro_target_calories: true, macro_target_protein_g: true },
      ...{ macro_target_carbs_g: true, macro_target_fat_g: true },
    },
  },
} satisfies Prisma.UserSelect;
type Client = Prisma.UserGetPayload<{ select: typeof CLIENT }>;

const PURCHASE = {
  ...{ id: true, client_user_id: true, coach_user_id: true, package_id: true, created_at: true },
  fanout: { select: { created_at: true } },
  package: { select: { id: true, name: true, description: true, first_days_scan: true } },
  first_days_scans: true,
} satisfies Prisma.ClientPurchaseSelect;
type Purchase = Prisma.ClientPurchaseGetPayload<{ select: typeof PURCHASE }>;

interface Run {
  client: Client;
  purchase: Purchase;
  zone: string;
  /** Day 1, day 30 and today, where the client is. */
  from: string;
  to: string;
  today: string;
  /** Whole days gone by since day 1 began: 0 on day 1. */
  gone: number;
}
/** What the coach may see. */
export interface Shares {
  workouts: boolean;
  food: boolean;
  weight: boolean;
}
const ALL: Shares = { workouts: true, food: true, weight: true };
const FOOD = ['calories', 'protein_g', 'carbs_g', 'fat_g'] as const;
type Numbers = Record<(typeof FOOD)[number], number> & {
  foods_without_number?: FoodsWithoutNumber;
};

/**
 * THIRTY-DAYS: the first 30 days of a client on a package whose coach switched the page on, counted and nothing else:
 * no verdict, no promise; what follows from the numbers is the coach's decision.
 *
 *   Day 1     the day the package began for the client, in the client's own days (as the days of a package, drip-fire-at).
 *             A package bought again keeps its first day 1; a second package with the switch has days of its own.
 *   Gone by   a day counts when it is over. Today counts for a workout that is done, and for nothing else.
 *   Workouts  planned ones, done on whatever day; one of a plan closed for want of payment counts only when it was done.
 *   Food      days with food logged, and the average of those days.
 *   Scans     the numbers the client typed in. Read here, by the client, and by the coach who sees their weigh-ins. Never
 *             logged, sent, or handed to a model.
 */
@Injectable()
export class FirstDaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly coaches: CoachService,
  ) {}

  /**
   * GET /first-days. `first_days` is null when there is no such page for this client. It holds every number, and `shares`
   * says which of them the coach sees, as on the coach's page.
   */
  async mine(clientId: string, now: Date = new Date()) {
    const run = await this.own(clientId, now);
    if (!run) return { first_days: null };
    const [[page], shares] = await Promise.all([
      this.pages([run], () => ALL, now),
      this.sharesWith({ id: run.purchase.coach_user_id }, [clientId]),
    ]);
    return { first_days: { ...page, shares: shares(clientId) } };
  }

  async saveScan(clientId: string, which: Scan, dto: FirstDaysScanDto, now: Date = new Date()) {
    const run = await this.own(clientId, now);
    if (!run?.purchase.package.first_days_scan) throw new NotFoundException('No scan to type in.');
    // Not later than today where a day begins first, as for a weigh-in: the phone may be ahead of the zone we know.
    if (dto.day > asDay(new Date(now.getTime() + 14 * 3_600_000)))
      throw new BadRequestException('A scan cannot lie in the future.');
    if (which === 'first' && (dto.day < plus(run.from, -DAYS) || dto.day >= run.to))
      throw new BadRequestException('The first scan belongs to the start of the 30 days.');
    if (which === 'second' && dto.day < run.to)
      throw new BadRequestException('The next scan counts from day 30 on.');
    const numbers = {
      day: new Date(dto.day),
      body_fat_pct: dto.body_fat_pct,
      lean_mass_lb: dto.lean_mass_lb ?? null,
    };
    const key = { purchase_id: run.purchase.id, which };
    await this.prisma.firstDaysScan.upsert({
      where: { purchase_id_which: key },
      create: { ...key, client_id: clientId, ...numbers },
      update: numbers,
    });
    return this.mine(clientId, now);
  }

  /** One that is gone already was deleted, too. */
  async deleteScan(clientId: string, which: Scan, now: Date = new Date()) {
    const run = await this.own(clientId, now);
    if (run) {
      await this.prisma.firstDaysScan.deleteMany({
        where: { purchase_id: run.purchase.id, which, client_id: clientId },
      });
    }
    return this.mine(clientId, now);
  }

  /** GET /coach/clients/:id/first-days: the caller's client now, else 404, as the page before the call. */
  async client(caller: Caller, clientId: string, now: Date = new Date()) {
    const [client] = await this.clientsOf(caller, { id: clientId });
    if (!client) throw new NotFoundException('Client not found');
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      actorId: caller.id,
      actorRole: caller.role ?? 'coach',
      targetUserId: clientId,
      targetType: 'user',
      targetId: clientId,
      tenantCoachId: caller.id,
      metadata: { view: 'first_days' },
    });
    const runs = await this.runs([client], now);
    const shares = await this.sharesWith(caller, [clientId]);
    const [page] = await this.pages(runs, shares, now);
    return {
      client: { id: client.id, name: client.name },
      first_days: page ? { ...page, goal_at_sign_up: await this.goalAtSignUp(clientId) } : null,
    };
  }

  /** GET /coach/first-days: the caller's clients, the furthest along first. */
  async list(caller: Caller, now: Date = new Date()) {
    const all = await this.runs(await this.clientsOf(caller, { archived_at: null }), now);
    const runs = all.filter((r) => r.gone < KEPT);
    const shares = await this.sharesWith(
      caller,
      runs.map((r) => r.client.id),
    );
    const pages = await this.pages(runs, shares, now);
    return {
      clients: pages
        .map(({ day, done, from, to, workouts, food, scans }, i) => ({
          client: { id: runs[i].client.id, name: runs[i].client.name },
          ...{ day, done, from, to, workouts, food },
          scans: scans && { first: scans.first !== null, second: scans.second !== null },
        }))
        .sort((a, b) => a.from.localeCompare(b.from) || a.client.name.localeCompare(b.client.name)),
    };
  }

  private async own(clientId: string, now: Date): Promise<Run | null> {
    const client = await this.prisma.user.findFirst({ where: { id: clientId }, select: CLIENT });
    const [run] = client ? await this.runs([client], now) : [];
    return run && run.gone < KEPT ? run : null;
  }

  private async clientsOf(caller: Caller, where: Prisma.UserWhereInput): Promise<Client[]> {
    const scope = await this.coaches.scopeClientsBy(caller.id);
    return this.prisma.user.findMany({
      where: { AND: [{ ...where, role: 'student', deleted_at: null }, scope] },
      select: CLIENT,
    });
  }

  private async sharesWith(caller: Caller, ids: string[]): Promise<(id: string) => Shares> {
    const granted = await this.coaches.rosterFitnessConsents(caller.id, ids, caller.role);
    return (id) => ({
      workouts: granted.get(id)?.has(ConsentScope.FITNESS_WORKOUTS) === true,
      food: granted.get(id)?.has(ConsentScope.FITNESS_FOOD_MACROS) === true,
      weight: granted.get(id)?.has(ConsentScope.FITNESS_BODY_METRICS) === true,
    });
  }

  /** The 30 days of each of these clients with the coach they have now; a client without any has no entry. */
  private async runs(clients: Client[], now: Date): Promise<Run[]> {
    const coachOf = new Map(clients.map((c) => [c.id, c.coach_id]));
    const purchases = await this.prisma.clientPurchase.findMany({
      where: {
        client_user_id: { in: clients.map((c) => c.id) },
        package: { first_days: true },
        // Begun (the fan-out is written with the entitlement), and not given back in full.
        fanout: { isNot: null },
        status: { not: 'refunded' },
      },
      select: PURCHASE,
    });
    const began = (p: Purchase) => p.fanout?.created_at ?? p.created_at;
    const seen = new Set<string>();
    const newest = new Map<string, Purchase>();
    for (const p of purchases.sort((a, b) => began(a).getTime() - began(b).getTime())) {
      const key = `${p.client_user_id} ${p.package_id}`;
      if (coachOf.get(p.client_user_id) !== p.coach_user_id || seen.has(key)) continue;
      seen.add(key);
      newest.set(p.client_user_id, p);
    }
    const runs: Run[] = [];
    for (const coachId of new Set([...newest.values()].map((p) => p.coach_user_id))) {
      const theirs = clients.filter((c) => newest.get(c.id)?.coach_user_id === coachId);
      const clocks = await clientClocks(
        this.prisma,
        theirs.map((c) => c.id),
        coachId,
      );
      for (const client of theirs) {
        const purchase = newest.get(client.id) as Purchase;
        const zone = clocks.get(client.id)?.zone ?? 'America/Los_Angeles';
        const [from, today] = [localDate(began(purchase), zone), localDate(now, zone)];
        const gone = Math.max(0, between(from, today));
        runs.push({ client, purchase, zone, from, to: plus(from, DAYS - 1), today, gone });
      }
    }
    return runs;
  }

  /** The page of each run, in their order. Six reads, however many runs there are. */
  private async pages(runs: Run[], sharesOf: (clientId: string) => Shares, now: Date) {
    if (runs.length === 0) return [];
    const ids = runs.map((r) => r.client.id);
    const sharing = (what: keyof Shares) => ids.filter((id) => sharesOf(id)[what]);
    const first = new Date(runs.map((r) => r.from).reduce(earlier));
    const last = new Date(runs.map((r) => plus(r.to, 1)).sort()[runs.length - 1]);
    const [planned, eaten, targets] = await Promise.all([
      this.planned(sharing('workouts'), first, last, now),
      this.prisma.loggedFoodEntry.findMany({
        where: { user_id: { in: sharing('food') }, date: { gte: first, lt: last } },
        select: {
          ...{ user_id: true, date: true, quantity_multiplier: true },
          food_item: { select: { calories: true, protein_g: true, carbs_g: true, fat_g: true } },
        },
      }),
      this.prisma.macroTarget.findMany({
        where: { client_id: { in: ids }, archived_at: null, effective_from: { lte: now } },
        orderBy: { effective_from: 'desc' },
      }),
    ]);
    // Each day with food on it, by client.
    const plates = new Map<string, Numbers>();
    for (const e of eaten) {
      const key = `${e.user_id} ${asDay(e.date)}`;
      const sum = plates.get(key) ?? { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
      // As the page before the call counts a day.
      for (const n of FOOD) sum[n] += (e.food_item[n] ?? 0) * (e.quantity_multiplier || 1);
      countNotKnown(sum, e.food_item);
      plates.set(key, sum);
    }
    return runs.map((run) => {
      const { client, purchase, from, to, today, gone } = run;
      const shares = sharesOf(client.id);
      const local = (at: Date) => localDate(at, run.zone);
      const own = planned
        .filter((p) => p.client_id === client.id)
        .map((p) => ({ ...p, day: plannedDay(p.scheduled_for, local) }));
      /** Planned workouts of these days: done, those whose day is over or that are done, and all. */
      const workouts = (a: string, b: string) => {
        const these = own.filter((p) => p.day >= a && p.day <= b);
        const done = these.filter((p) => p.completed_at);
        const due = these.filter((p) => p.completed_at ?? p.day < today);
        return { done: done.length, due: due.length, planned: these.length };
      };
      /** The days of a stretch that are over, and what was eaten on them. */
      const food = (a: string, days: number) => {
        const list = Array.from({ length: days }, (_, n) => plus(a, n));
        const logged = list.flatMap((d) => plates.get(`${client.id} ${d}`) ?? []);
        const without = logged.flatMap((d) => d.foods_without_number ?? []);
        const mean = (n: (typeof FOOD)[number]) =>
          Math.round(logged.reduce((sum, d) => sum + d[n], 0) / logged.length);
        return {
          days: logged.length,
          of: days,
          empty_days: list.filter((d) => !plates.has(`${client.id} ${d}`)),
          average: logged.length
            ? {
                ...{ calories: mean('calories'), protein_g: mean('protein_g') },
                ...{ carbs_g: mean('carbs_g'), fat_g: mean('fat_g') },
              }
            : null,
          // Carbs or fat of a food typed by hand may not be known: the average leaves them out, and this says so.
          ...(without.length && {
            foods_without_number: {
              carbs_g: without.reduce((sum, d) => sum + d.carbs_g, 0),
              fat_g: without.reduce((sum, d) => sum + d.fat_g, 0),
            },
          }),
        };
      };
      /** The goal in force on that day: the coach's, else the client's own, which follows Weigh-ins as on the file. */
      const goal = (day: string) => {
        const target = targets.find(
          (t) => t.client_id === client.id && local(t.effective_from) <= day,
        );
        const shown = resolveDisplayedTargets(target, shares.weight ? client.profile : null);
        const { source, calories, protein_g, carbs_g, fat_g } = shown;
        return source === 'unset' ? null : { calories, protein_g, carbs_g, fat_g };
      };
      const days = Math.min(gone, DAYS);
      const weeks = Array.from({ length: Math.ceil(DAYS / WEEK) }, (_, w) => {
        const a = plus(from, w * WEEK);
        const b = earlier(plus(a, WEEK - 1), to);
        const over = Math.min(Math.max(0, between(a, today)), between(a, b) + 1);
        return {
          ...{ week: w + 1, from: a, to: b, days: over },
          workouts: shares.workouts ? workouts(a, b) : null,
          food: shares.food ? food(a, over) : null,
          goal: goal(earlier(b, today)),
        };
      }).filter((w) => w.from <= today);
      const now30 = own.filter((p) => p.day === today && days < DAYS);
      const next = now30.find((p) => !p.completed_at && !p.skipped_at) ?? now30[0];
      const scan = (which: Scan) => {
        const s = purchase.first_days_scans.find((one) => one.which === which);
        const { body_fat_pct, lean_mass_lb } = s ?? {};
        return s ? { day: asDay(s.day), body_fat_pct, lean_mass_lb } : null;
      };
      const asked = purchase.package.first_days_scan || purchase.first_days_scans.length > 0;
      const { id, name, description } = purchase.package;
      const total = food(from, days);
      return {
        ...{ day: Math.min(gone + 1, DAYS), of: DAYS, done: gone >= DAYS, from, to, today },
        // Its own words are the coach's, refunds included: the app does not read them.
        package: { id, name, description, purchase_id: purchase.id },
        shares,
        workouts: shares.workouts ? workouts(from, to) : null,
        today_workout: next
          ? {
              id: next.id,
              name: next.snapshot?.plan_name ?? next.workout_plan.name,
              done: next.completed_at !== null,
            }
          : null,
        food: shares.food ? { days: total.days, of: total.of } : null,
        goal: goal(earlier(to, today)),
        weeks,
        scans:
          asked && shares.weight
            ? { first: scan('first'), second: scan('second'), second_from: to }
            : null,
      };
    });
  }

  private async planned(ids: string[], first: Date, last: Date, now: Date) {
    const open = openWorkoutsWhere(await closedPiecesOf(this.prisma, ids, now));
    return this.prisma.clientWorkoutAssignment.findMany({
      where: { ...open, client_id: { in: ids }, scheduled_for: dayMore(first, last) },
      select: {
        ...{ id: true, client_id: true, scheduled_for: true, completed_at: true, skipped_at: true },
        ...{ snapshot: { select: { plan_name: true } }, workout_plan: { select: { name: true } } },
      },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
    });
  }

  /** What the client said they want when they signed up (question G1), or null. */
  private async goalAtSignUp(clientId: string): Promise<string | null> {
    const intake = await this.prisma.clientOnboardingIntake.findUnique({
      where: { client_id: clientId },
      select: { answers: true },
    });
    const goal = (intake?.answers as { G1?: unknown } | null | undefined)?.G1;
    return typeof goal === 'string' ? goal : null;
  }
}
