/**
 * The small stand-in for the database on which the real fan-out, dispatcher, push service, contents service, registry
 * and message resolver of a package run (PACKAGE-DAYS-BE wrote it in test/package-days.spec.ts; PACKAGE-REPEATS-BE
 * uses it too). The chat writes down what it was asked to send, and when. Coach Kim and the clients Maya, Ben and Ana
 * are made up. A transaction that throws puts the rows back.
 */
import { zonedParts, zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { isLiveAccess } from '../../src/checkout/dunning-v2/dunning-grace';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { REFUND_STOPS } from '../../src/packages/drop-status';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { stub } from '../utils/trial-fakes';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export const NY = 'America/New_York';
export const LA = 'America/Los_Angeles';
export const HONOLULU = 'Pacific/Honolulu';
export const PHOENIX = 'America/Phoenix';
export const LONDON = 'Europe/London';

/** 'MM-DD HH:MM' of 2027 on the clock of `zone`. */
export const on = (zone: string, wall: string) => {
  const [month, day, hour, minute] = wall.split(/[- :]/).map(Number);
  return zonedWallTimeToUtc(2027, month, day, hour, minute, zone);
};
export const reads = (at: Date, zone: string) => {
  const p = zonedParts(at, zone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
};
const num = (v: unknown) => (v instanceof Date ? v.getTime() : v) as number;

export function world() {
  const zones: Record<string, string | null> = { maya: NY, ben: LA, ana: NY, kim: null };
  const pieces: Row[] = [];
  const purchases: Row[] = [];
  const rows: Row[] = [];
  const fanouts: Row[] = [];
  const checkIns: Row[] = [];
  /** Who is off the client list, and since when. */
  const archived: Record<string, Date | null> = {};
  const events: string[] = [];
  /** Every write to the rows, in order: 'dispatching row-1', 'new row-2', 'delivered row-1'. */
  const writes: string[] = [];

  const saleOf = (row: Row) => purchases.find((p) => p.id === row.client_purchase_id) as Row;
  const live = (row: Row) => isLiveAccess(stub(saleOf(row)), new Date());
  /** The dispatcher looks at the rows of a plan that is live, and at refunded ones to cancel them. */
  const looksAt = (row: Row) => live(row) || saleOf(row).status in REFUND_STOPS;
  const fits = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (key === 'OR') return (want as Row[]).some((w) => fits(row, w));
      if (key === 'AND') return (want as Row[]).every((w) => fits(row, w));
      if (key === 'client_purchase') {
        // What the callers ask of a purchase: that it is live (alone or in AND), whose it is, of which package, newer.
        const { OR, AND, ...plain } = want as Row;
        if (OR && !looksAt(row)) return false;
        if (AND && !live(row)) return false;
        const { client: _client, ...asked } = { ...plain, ...(AND as Row[] | undefined)?.[1] };
        return !saleOf(row) || fits(saleOf(row), asked);
      }
      const has = row[key] ?? null;
      if (want === null || typeof want !== 'object' || want instanceof Date)
        return num(has) === num(want);
      const w = want as Row;
      // A filter on a key inside the JSON: it is there.
      if (w.path) return (w.path as string[]).reduce((v, k) => v?.[k], has) !== undefined;
      if (w.in) return (w.in as unknown[]).includes(has);
      if (w.notIn) return !(w.notIn as unknown[]).includes(has);
      if ('not' in w && has === null) return false;
      if (w.lte) return has !== null && num(has) <= num(w.lte);
      if (w.lt) return has !== null && num(has) < num(w.lt);
      if (w.gt) return has !== null && num(has) > num(w.gt);
      return true;
    });
  const set = async ({ where, data }: Row) => {
    const hit = rows.filter((r) => fits(r, where));
    writes.push(`${data.status ?? 'moved'} ${hit.map((r) => r.id).join(',') || 'none'}`);
    for (const r of hit)
      for (const [key, v] of Object.entries(data as Row))
        r[key] = v?.increment ? (r[key] as number) + v.increment : v;
    return { count: hit.length };
  };
  const list =
    (from: Row[]) =>
    async ({ where }: Row = {}) =>
      from.filter((r) => fits(r, where)).map((r) => ({ ...r }));
  const one = (from: Row[]) => async (args: Row) => (await list(from)(args))[0] ?? null;
  const hooks = {
    read: () => undefined as unknown,
    send: (_to: string) => undefined as unknown,
    locked: () => undefined as unknown,
    /** The account of the client or of the coach is being deleted. */
    leaving: () => false,
    zone: (_whose: string) => undefined as unknown,
  };
  const db: Row = {
    notificationPreferences: {
      findUnique: async ({ where }: Row) => {
        events.push('zone');
        hooks.zone(where.user_id);
        const timezone = zones[where.user_id];
        return timezone ? { timezone, timezone_updated_at: new Date() } : null;
      },
    },
    coachProfile: {
      findUnique: async ({ where }: Row) =>
        where.user_id === 'kim'
          ? { timezone: 'profile' in zones ? zones.profile : zones.kim }
          : null,
    },
    user: {
      findUnique: async ({ where }: Row) => ({
        ...{ coach_id: 'kim', name: 'Maya Lopez', email: '' },
        archived_at: archived[where.id] ?? null,
      }),
    },
    checkIn: {
      findUnique: async ({ where }: Row) =>
        one(checkIns)({ where: where.CheckIn_user_id_date_key }),
    },
    clientPurchase: { findUnique: one(purchases), findMany: list(purchases) },
    coachPackageContent: {
      findMany: async (args: Row) => {
        const found = await list(pieces)(args);
        hooks.read();
        return found;
      },
      findFirst: one(pieces),
      findUnique: one(pieces),
      create: async ({ data }: Row) => ({ ...data }),
      update: async ({ where, data }: Row) =>
        Object.assign(pieces.find((p) => p.id === where.id)!, data),
    },
    scheduledDrop: {
      findMany: list(rows),
      findFirst: one(rows),
      findUnique: one(rows),
      ...{ update: set, updateMany: set },
      createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => {
        const key = (r: Row) => `${r.client_purchase_id} ${r.content_id} ${r.push_seq ?? 0}`;
        const fresh = data.filter((d) => !rows.some((r) => key(r) === key(d)));
        if (!skipDuplicates && fresh.length < data.length) throw new Error('the key is taken');
        for (const d of fresh)
          rows.push({
            ...{ id: `row-${rows.length + 1}`, push_seq: 0, attempt_count: 0, locked_at: null },
            ...{ materialised_ref: null, next_retry_at: null, created_at: new Date(), ...d },
          });
        const ids = rows.slice(rows.length - fresh.length).map((r) => r.id);
        writes.push(`new ${ids.join(',') || 'none'}`);
        return { count: fresh.length };
      },
    },
    dripResolverMarker: {
      ...{ create: async () => ({}), update: async () => ({}) },
      createMany: async () => ({ count: 0 }),
    },
    purchaseFanout: {
      findUnique: one(fanouts),
      upsert: async ({ where, create }: Row) => {
        if (!(await one(fanouts)({ where }))) fanouts.push({ id: 'f', ...create });
      },
      update: async () => ({}),
    },
    $executeRaw: async () => 1,
    // The two raw reads of the dispatcher: the client and the coach, then the piece and the status of the purchase.
    $queryRaw: async (sql: readonly string[], content_id: string, purchase_id: string) => {
      if (sql.join('').includes('"User"')) return hooks.leaving() ? [] : [{ id: content_id }];
      hooks.locked();
      const piece = pieces.find((p) => p.id === content_id);
      const sale = purchases.find((p) => p.id === purchase_id);
      if (!piece || !sale) return [];
      const { status: purchase_status, entitlement_active } = sale;
      return [{ ...piece, purchase_status, entitlement_active }];
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      events.push('begin');
      const before = rows.map((r) => ({ ...r }));
      try {
        const answer = await run(db);
        events.push('commit');
        return answer;
      } catch (err) {
        events.push('undone');
        rows.splice(0, rows.length, ...before);
        throw err;
      }
    },
  };

  const chat: Array<{ to: string; body: string; at: Date; key?: string }> = [];
  const told: string[] = [];
  const messaging = {
    sendAsCoach: async (_coach: string, to: string, payload: Row) => {
      hooks.send(to);
      // The chat's own key: a second send of the same row is answered with the first message.
      const key = payload.client_message_id as string | undefined;
      const sent = chat.findIndex((m) => key !== undefined && m.key === key);
      if (sent >= 0) return { id: `m-${sent + 1}` };
      chat.push({ to, body: String(payload.body), at: new Date(), key });
      return { id: `m-${chat.length}` };
    },
  };
  const scope = { resolve: async () => ({ actingCoachId: 'kim' }), onlyInTx: async () => false };
  const other = {
    assetType: 'pdf',
    canHandle: (type: string) => type !== 'auto_message',
    materialise: async (input: Row) => ({ materialisedRef: `given-${input.scheduledDropId}` }),
  };
  const registry = new AssignableAssetResolverRegistry([
    new AutoMessageAssetResolver(stub(messaging), stub(scope), stub(db)),
    stub(other),
  ]);
  const notifications = {
    createNotification: async (n: Row) => told.push(`${n.user_id}: ${n.body}`),
    sendPush: async () => null,
  };
  const packages = { requireOwnedPackage: async () => ({}) };
  const sub = { getHeadCoachIdForSubCoach: async () => null };
  const fanout = new PurchaseFanoutService(registry, undefined, undefined, stub(db));
  const cron = new DripDispatcherCron(stub(db), registry, stub(notifications));
  const push = new PackagePushService(stub(db), stub(packages), registry, stub(notifications));
  const contents = new PackageContentsService(
    stub(db),
    stub(packages),
    stub(sub),
    stub({ write: async () => undefined }),
  );

  const w = {
    ...{ zones, pieces, purchases, rows, checkIns, events, writes, chat, told, hooks, contents },
    ...{ cron, fanout, db, archived },
    /** A text of the package, unless `over` says another thing. */
    piece: (cadence_payload: Row = {}, over: Row = {}) => {
      const id = `piece-${pieces.length + 1}`;
      const kind = cadence_payload.release_at ? 'fixed_calendar' : 'relative_to_purchase';
      pieces.push({
        ...{ id, package_id: 'pkg', asset_type: 'auto_message', asset_id: 'message' },
        ...{ asset_revision_id: null, display_order: pieces.length, display_title: null },
        ...{ display_caption: id, removed_at: null, cadence_payload },
        cadence_kind:
          'offset_days' in cadence_payload || cadence_payload.release_at ? kind : 'immediate',
        ...over,
      });
      return id;
    },
    /** `who` pays at `at`: the purchase and the fan-out, by the clock of that moment. */
    buy: async (who: string, at: Date, over: Row = {}) => {
      jest.setSystemTime(at);
      const id = `buy-${purchases.length + 1}`;
      purchases.push({
        ...{ id, client_user_id: who, coach_user_id: 'kim', package_id: 'pkg', status: 'paid' },
        ...{ entitlement_active: true, billing_type: 'one_time', created_at: at, ...over },
      });
      await w.entitled(id);
      return id;
    },
    /** The payment service says that this purchase is paid, now. */
    entitled: async (id: string) => {
      const purchaseTime = new Date();
      await fanout.onPurchaseEntitled(
        { id },
        { entrypoint: 'invite_grant', purchaseTime },
        stub(db),
      );
    },
    tick: async (at: Date) => {
      jest.setSystemTime(at);
      await cron.runOnce();
    },
    /** The dispatcher runs at every moment something is due, until `end`. */
    until: async (end: Date) => {
      for (let i = 0; i < 1000; i++) {
        const due = rows.filter(
          (r) => r.status === 'pending' && r.fire_at && r.fire_at <= end && looksAt(r),
        );
        if (due.length === 0) return;
        const next = Math.min(...due.map((r) => num(r.fire_at)));
        await w.tick(new Date(Math.max(next, Date.now())));
      }
      throw new Error('it never ends');
    },
    push: (
      piece: string,
      picked: Date,
      pressedBy = 'kim',
      mode: 'push_existing' | 'resend' = 'push_existing',
    ) =>
      push.pushContentToExistingBuyers('kim', 'pkg', piece, {
        ...{ pressedBy, audience: 'all', fireAt: picked, mode, notify: true },
      }),
    /** The number the coach reads before the press. */
    preview: (piece: string, mode: 'push_existing' | 'resend' = 'push_existing') =>
      push.previewPush('kim', 'pkg', piece, { audience: 'all', mode }),
    /** Kim saves other settings for a text, `at` the moment, the way the phone does. */
    change: async (piece: string, cadence_payload: Row, at: Date, kind?: string) => {
      jest.setSystemTime(at);
      const day = cadence_payload.release_at ? 'fixed_calendar' : 'relative_to_purchase';
      await contents.patch('kim', 'pkg', piece, { cadence_kind: kind ?? day, cadence_payload });
    },
    waiting: (piece: string) =>
      rows.filter((r) => r.content_id === piece && r.status === 'pending'),
    /** What stands in the chat of `who`: when, on the client's clock, and what. */
    read: (who: string, zone = zones[who] ?? LA) =>
      chat.filter((m) => m.to === who).map((m) => `${reads(m.at, zone)} ${m.body}`),
    state: (piece: string) => rows.filter((r) => r.content_id === piece).map((r) => r.status),
    due: (piece: string, zone = NY) =>
      rows
        .filter((r) => r.content_id === piece)
        .map((r) => (r.fire_at ? reads(r.fire_at, zone) : null)),
  };
  return w;
}
