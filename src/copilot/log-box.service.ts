import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { FoodService } from '../food/food.service';
import { PrismaService } from '../prisma.service';
import {
  addDays,
  localDayStart,
  type LocalClock,
} from '../roman/context/roman-client-context.service';
import {
  asJson,
  keyOfLine,
  lineBefore,
  lineOf,
  logBoxView,
  LOG_SAY,
  saidAmount,
  saysLogged,
  searchText,
  storedLogBoxOf,
  usualFood,
  type BoxBefore,
  type LogAsked,
  type LogBoxView,
  type LoggedBefore,
  type StoredLogBox,
} from './log-box';
import {
  dayMeant,
  foodRoots,
  isCorrection,
  mealOfHour,
  mealsSaid,
  namesFood,
  notHad,
  saysDay,
  saysLastNight,
} from './log-words';

/** How far back the client's own log says which food they mean by a word. */
const LOG_BACK_DAYS = 90;
const LOG_BACK_ROWS = 500;
/** The food search may wait for outside services; the client is waiting for Roman's answer. */
const SEARCH_WAIT_MS = 8000;
/** So many boxes of the chat are looked through for the food a message corrects. */
const BOXES_BACK = 5;
/** The phone draws no more, and "Remove" knows no more. */
const MAX_LINES = 8;

type MessageRow = { id: string; copilot?: object | Prisma.JsonValue | null };
/** Lines of a box that a newer one takes over. */
export interface Replaced {
  id: string;
  lines: number[];
}
export interface MadeLogBox {
  box: StoredLogBox | null;
  /** The chat's text when Roman wrote nothing but the line; beside a box that replaces no text it stands above it. */
  say: string;
  /** To close once this box is stored (`close`). */
  replaces: Replaced[];
}

/** ROMAN-LOGS: fills the log box with foods of the app's food list, and reads how it stands. Logs nothing. */
@Injectable()
export class LogBoxService {
  private readonly logger = new Logger(LogBoxService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly food: FoodService,
  ) {}

  /**
   * The box for Roman's line, or null, and what the chat says. "Make it 3" of a box that waits: the new box takes its
   * place, with its other foods. Of a food that is logged: no box, for a second one would count it twice.
   */
  async make(
    clientId: string,
    asked: LogAsked | null,
    words: { message: string; earlier: string; chatId: string },
    clock: LocalClock,
  ): Promise<MadeLogBox> {
    const { message, earlier, chatId } = words;
    const none = (say: string): MadeLogBox => ({ box: null, say, replaces: [] });
    // Water has its own place in the app and is no food.
    const eaten = (asked?.foods ?? []).filter(
      (f) => !notHad(message, f.name) && foodRoots(f.name).join() !== 'water',
    );
    if (!eaten.length) return none(LOG_SAY.none);
    const names = eaten.map((f) => f.name);
    const said = names.some((n) => namesFood(message, n)) ? message : `${message}\n${earlier}`;
    // "Ok, now lunch": this message first, then the earlier one that named the food.
    const own = mealsSaid(message, names);
    const meals = own.some(Boolean) ? own : mealsSaid(said, names);
    const meal = meals.find(Boolean) ?? null;
    const first = eaten.filter((_, i) => (meals[i] ?? meal) === meal);
    try {
      const before = await this.before(clientId, chatId, message, first, clock);
      const inLog = before.find((b) => b?.entry);
      const notes = [
        ...(inLog ? [saysLogged(inLog.from.view.meal)] : []),
        ...(first.length < eaten.length ? [LOG_SAY.meal] : []),
      ];
      const foods = first.filter((_, i) => !before[i]?.entry);
      if (!foods.length) return none(notes.join(' '));
      const old = before.filter((b) => !b?.entry);
      const from = old.find(Boolean)?.from;
      const day =
        from && !saysDay(message)
          ? from.view.day
          : dayMeant(asked?.day ?? undefined, clock.local_date, said);
      if (!day) return none(LOG_SAY.day);
      const logged = await this.loggedBefore(clientId, clock.local_date);
      const found = await Promise.all(
        foods.map(async (f) => {
          const amount = saidAmount(f, message, earlier, eaten.length === 1);
          const answer = await this.search(searchText(f.name, amount), clientId);
          return { name: f.name, amount, answer };
        }),
      );
      const ids = found.flatMap(({ answer }) => answer.results.map((r) => r.id));
      const mine = await this.ownIds(clientId, [...ids, ...logged.map((l) => l.food.id)]);
      const made = found.map(({ name, amount, answer }, i) => ({
        line: lineOf(name, amount, usualFood(name, logged), answer, mine),
        box: old[i]?.from,
        at: old[i]?.at ?? MAX_LINES,
      }));
      const rest = (from?.view.lines ?? []).flatMap((l, at) =>
        l.removed || l.entry_id || made.some((m) => m.box === from && m.at === at)
          ? []
          : [{ line: from?.box.lines[at] ?? l, box: from, at }],
      );
      const lines =
        made.length + rest.length > MAX_LINES
          ? made
          : [...made, ...rest].sort((a, b) => a.at - b.at);
      const isLastNight = day !== clock.local_date && saysLastNight(said);
      const meant = from ? (own.find(Boolean) ?? from.view.meal) : meal;
      return {
        say: notes.join(' ') || LOG_SAY.box,
        replaces: [...new Set(lines.flatMap((l) => l.box ?? []))].map(({ id }) => ({
          id,
          lines: lines.filter((l) => l.box?.id === id).map((l) => l.at),
        })),
        box: {
          v: 1,
          day,
          meal: meant ?? (isLastNight ? 'dinner' : mealOfHour(clock.local_time)),
          replaces_text: !notes.length,
          // A box that waits ends with the next day, where the client is.
          expires_at: localDayStart(addDays(clock.local_date, 2), clock.timezone).toISOString(),
          dismissed_at: null,
          removed: [],
          lines: lines.map((l) => l.line),
          ...(from
            ? { keys: lines.map((l) => (l.box ? keyOfLine(l.box.id, l.box.box, l.at) : null)) }
            : {}),
        },
      };
    } catch (err) {
      this.logger.warn(`log_box.not_made ${err instanceof Error ? err.name : 'unknown'}`);
      return none(LOG_SAY.down);
    }
  }

  /** For each food, the line of an earlier box of this chat that the message corrects, and its entry when it is logged. */
  private async before(
    clientId: string,
    chatId: string,
    message: string,
    foods: LogAsked['foods'],
    { local_date, timezone }: LocalClock,
  ): Promise<({ from: BoxBefore; at: number; entry: string | null } | null)[]> {
    const olds = foods.map((f) => f.instead_of ?? (isCorrection(message, f.name) ? f.name : null));
    if (!olds.some(Boolean)) return foods.map(() => null);
    const rows = await this.prisma.romanMessage.findMany({
      where: {
        session_id: chatId,
        user_id: clientId,
        role: 'roman',
        copilot: { path: ['box', 'v'], equals: 1 },
      },
      orderBy: { created_at: 'desc' },
      take: BOXES_BACK,
      select: { id: true, copilot: true },
    });
    const views = await this.views(clientId, rows, localDayStart(local_date, timezone));
    const boxes = rows.flatMap(({ id, copilot }): BoxBefore[] => {
      const [box, view] = [storedLogBoxOf(copilot), views.get(id)];
      return box && view && view.state !== 'expired' ? [{ id, box, view }] : [];
    });
    const taken = new Set<string>();
    return olds.map((name) => {
      const line = name ? lineBefore(name, boxes, taken) : null;
      if (!line) return null;
      const { key, entry_id } = line.from.view.lines[line.at];
      taken.add(key);
      return { ...line, entry: entry_id };
    });
  }

  private async search(text: string, clientId: string) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('food search is late')), SEARCH_WAIT_MS);
    });
    try {
      return await Promise.race([this.food.search(text, 20, clientId), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The foods this client logged in the last 90 days, each once. */
  private async loggedBefore(clientId: string, today: string): Promise<LoggedBefore[]> {
    const rows = await this.prisma.loggedFoodEntry.findMany({
      where: { user_id: clientId, date: { gte: new Date(addDays(today, -LOG_BACK_DAYS)) } },
      orderBy: { logged_at: 'desc' },
      take: LOG_BACK_ROWS,
      include: { food_item: true },
    });
    const foods = new Map<string, LoggedBefore>();
    for (const { food_item: row } of rows) {
      const before = foods.get(row.id);
      if (before) before.times += 1;
      else if (this.food.storedTruth(row) === 'ok')
        foods.set(row.id, { food: this.food.toResult(row), times: 1 });
    }
    return [...foods.values()];
  }

  private async ownIds(clientId: string, ids: string[]): Promise<Set<string>> {
    const rows = await this.prisma.foodItem.findMany({
      where: { id: { in: [...new Set(ids)] }, created_by_user_id: clientId },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /** Each box on these messages as it stands now. Only the caller's own rows count. */
  async views(
    clientId: string,
    messages: readonly MessageRow[],
    now = new Date(),
  ): Promise<Map<string, LogBoxView>> {
    const boxes = messages.flatMap((m) => {
      const box = storedLogBoxOf(m.copilot);
      return box ? [{ id: m.id, box }] : [];
    });
    if (!boxes.length) return new Map();
    const keys = boxes.flatMap(({ id, box }) => box.lines.map((_, i) => keyOfLine(id, box, i)));
    const entries = await this.prisma.loggedFoodEntry.findMany({
      where: { user_id: clientId, client_uuid: { in: keys } },
      include: { food_item: true },
    });
    return new Map(
      boxes.map(({ id, box }) => [
        id,
        logBoxView(id, box, entries, this.food.toResult, clientId, now),
      ]),
    );
  }

  /** Not now: the box stays as "Not logged". With `lines`: only those leave the box. */
  async dismiss(clientId: string, messageId: string, lines?: number[]): Promise<LogBoxView> {
    const kept = await this.change(clientId, messageId, (box) =>
      lines?.length
        ? { ...box, removed: [...new Set([...box.removed, ...lines])] }
        : { ...box, dismissed_at: box.dismissed_at ?? new Date().toISOString() },
    );
    const view = (await this.views(clientId, [kept])).get(kept.id);
    if (!view) throw new NotFoundException('Box not found');
    return view;
  }

  /** The newer box is stored: what it took over leaves the older ones. Should this fail, the shared keys still log it once. */
  async close(clientId: string, replaces: readonly Replaced[]): Promise<void> {
    try {
      for (const { id, lines } of replaces)
        await this.change(clientId, id, (box) => ({
          ...box,
          moved: [...new Set([...(box.moved ?? []), ...lines])],
        }));
    } catch (err) {
      this.logger.warn(`log_box.not_closed ${err instanceof Error ? err.name : 'unknown'}`);
    }
  }

  private async change(clientId: string, id: string, next: (box: StoredLogBox) => StoredLogBox) {
    const row = await this.prisma.romanMessage.findFirst({
      where: { id, user_id: clientId, role: 'roman', session: { deleted_at: null } },
      select: { id: true, copilot: true },
    });
    const box = storedLogBoxOf(row?.copilot);
    if (!row || !box) throw new NotFoundException('Box not found');
    const kept = { ...row, copilot: { ...(row.copilot as Prisma.JsonObject), box: next(box) } };
    await this.prisma.romanMessage.update({
      where: { id: row.id },
      data: { copilot: asJson(kept.copilot) },
    });
    return kept;
  }
}
