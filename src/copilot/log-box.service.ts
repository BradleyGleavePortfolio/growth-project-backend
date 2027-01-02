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
  lineKey,
  lineOf,
  logBoxView,
  LOG_SAY,
  saidAmount,
  searchText,
  storedLogBoxOf,
  usualFood,
  type LogAsked,
  type LogBoxView,
  type LoggedBefore,
  type StoredLogBox,
} from './log-box';
import { dayMeant, foodRoots, mealMeant, namesFood, notHad } from './log-words';

/** How far back the client's own log says which food they mean by a word. */
const LOG_BACK_DAYS = 90;
const LOG_BACK_ROWS = 500;
/** The food search may wait for outside services; the client is waiting for Roman's answer. */
const SEARCH_WAIT_MS = 8000;

type MessageRow = { id: string; copilot?: object | Prisma.JsonValue | null };

/** ROMAN-LOGS: fills the log box with foods of the app's food list, and reads how it stands. Logs nothing. */
@Injectable()
export class LogBoxService {
  private readonly logger = new Logger(LogBoxService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly food: FoodService,
  ) {}

  /** The box for Roman's line, or null; `say` is the chat's text when Roman wrote nothing but the line. */
  async make(
    clientId: string,
    asked: LogAsked | null,
    words: { message: string; earlier: string },
    clock: LocalClock,
  ): Promise<{ box: StoredLogBox | null; say: string }> {
    const { message, earlier } = words;
    // Water has its own place in the app and is no food.
    const foods = (asked?.foods ?? []).filter(
      (f) => !notHad(message, f.name) && foodRoots(f.name).join() !== 'water',
    );
    if (!foods.length) return { box: null, say: LOG_SAY.none };
    const isNamed = foods.some((f) => namesFood(message, f.name));
    const said = isNamed ? message : `${message}\n${earlier}`;
    const day = dayMeant(asked?.day ?? undefined, clock.local_date, said);
    if (!day) return { box: null, say: LOG_SAY.day };
    try {
      const logged = await this.loggedBefore(clientId, clock.local_date);
      const found = await Promise.all(
        foods.map(async (f) => {
          const amount = saidAmount(f, message, earlier, foods.length === 1);
          const answer = await this.search(searchText(f.name, amount), clientId);
          return { name: f.name, amount, answer };
        }),
      );
      const ids = found.flatMap(({ answer }) => answer.results.map((r) => r.id));
      const own = await this.ownIds(clientId, [...ids, ...logged.map((l) => l.food.id)]);
      return {
        say: LOG_SAY.box,
        box: {
          v: 1,
          day,
          meal: mealMeant(said, clock.local_time),
          replaces_text: true,
          // A box that waits ends with the next day, where the client is.
          expires_at: localDayStart(addDays(clock.local_date, 2), clock.timezone).toISOString(),
          dismissed_at: null,
          removed: [],
          lines: found.map(({ name, amount, answer }) =>
            lineOf(name, amount, usualFood(name, logged), answer, own),
          ),
        },
      };
    } catch (err) {
      this.logger.warn(`log_box.not_made ${err instanceof Error ? err.name : 'unknown'}`);
      return { box: null, say: LOG_SAY.down };
    }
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
    const keys = boxes.flatMap(({ id, box }) => box.lines.map((_, i) => lineKey(id, i)));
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
    const row = await this.prisma.romanMessage.findFirst({
      where: { id: messageId, user_id: clientId, role: 'roman', session: { deleted_at: null } },
      select: { id: true, copilot: true },
    });
    const box = storedLogBoxOf(row?.copilot);
    if (!row || !box) throw new NotFoundException('Box not found');
    const next: StoredLogBox = lines?.length
      ? { ...box, removed: [...new Set([...box.removed, ...lines])] }
      : { ...box, dismissed_at: box.dismissed_at ?? new Date().toISOString() };
    const kept = { ...row, copilot: { ...(row.copilot as Prisma.JsonObject), box: next } };
    await this.prisma.romanMessage.update({
      where: { id: row.id },
      data: { copilot: asJson(kept.copilot) },
    });
    const view = (await this.views(clientId, [kept])).get(row.id);
    if (!view) throw new NotFoundException('Box not found');
    return view;
  }
}
