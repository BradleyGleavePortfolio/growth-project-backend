/**
 * PreferencesService — CRUD for UserPreferences
 * UX Psychology Report #4 — Preference-Controlled Personalization
 */
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import {
  UserPreferencesDto,
  UserPreferencesPatch,
  DEFAULT_PREFERENCES,
  HOME_MODULE_VALUES,
  NOTIFICATION_CADENCE_VALUES,
  MOTIVATIONAL_TONE_VALUES,
  UNITS_VALUES,
  FIRST_DAY_VALUES,
  TOUR_ID,
  TOUR_SEEN_MAX,
} from '../../preferences.dto';

interface PreferencesRow {
  home_modules: string[];
  notification_cadence: string;
  motivational_tone: string;
  units: string;
  first_day_of_week: number;
  tour_skipped_at?: Date | null;
  tour_seen?: string[];
}

@Injectable()
export class PreferencesService {
  constructor(private prisma: PrismaService) {}

  /** Return the user's preferences, filling in defaults for any missing fields. */
  async getPreferences(userId: string): Promise<UserPreferencesDto> {
    const row = await this.prisma.userPreferences.findUnique({
      where: { user_id: userId },
    });

    if (!row) return { ...DEFAULT_PREFERENCES };

    return this.rowToDto(row);
  }

  /**
   * Merge a partial update into the existing (or default) preferences and persist.
   * Unknown / invalid enum values are silently ignored in favour of the current value.
   * `tour` is a write of its own: alone it leaves every other setting, with others both are one transaction.
   */
  async patchPreferences(userId: string, patch: UserPreferencesPatch): Promise<UserPreferencesDto> {
    const { tour, ...others } = patch;
    const tourWrite = this.tourWrite(userId, tour);
    if (tour !== undefined && Object.keys(others).length === 0) {
      const [row] = tourWrite ? await tourWrite : [];
      return row ? this.rowToDto(row) : this.getPreferences(userId);
    }

    const current = await this.getPreferences(userId);
    const merged: UserPreferencesDto = { ...current };

    if (patch.homeModules !== undefined && Array.isArray(patch.homeModules)) {
      // Keep only recognised module names
      const valid = patch.homeModules.filter((m): m is (typeof HOME_MODULE_VALUES)[number] =>
        (HOME_MODULE_VALUES as readonly string[]).includes(m),
      );
      if (valid.length > 0) merged.homeModules = valid;
    }

    if (
      patch.notificationCadence !== undefined &&
      (NOTIFICATION_CADENCE_VALUES as readonly string[]).includes(patch.notificationCadence)
    ) {
      merged.notificationCadence = patch.notificationCadence;
    }

    if (
      patch.motivationalTone !== undefined &&
      (MOTIVATIONAL_TONE_VALUES as readonly string[]).includes(patch.motivationalTone)
    ) {
      merged.motivationalTone = patch.motivationalTone;
    }

    if (patch.units !== undefined && (UNITS_VALUES as readonly string[]).includes(patch.units)) {
      merged.units = patch.units;
    }

    if (
      patch.firstDayOfWeek !== undefined &&
      (FIRST_DAY_VALUES as readonly number[]).includes(patch.firstDayOfWeek)
    ) {
      merged.firstDayOfWeek = patch.firstDayOfWeek;
    }

    const othersWrite = this.prisma.userPreferences.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        home_modules: merged.homeModules,
        notification_cadence: merged.notificationCadence,
        motivational_tone: merged.motivationalTone,
        units: merged.units,
        first_day_of_week: merged.firstDayOfWeek,
      },
      update: {
        home_modules: merged.homeModules,
        notification_cadence: merged.notificationCadence,
        motivational_tone: merged.motivationalTone,
        units: merged.units,
        first_day_of_week: merged.firstDayOfWeek,
        tour_seen: current.tour.seen,
      },
    });

    if (!tourWrite) return this.rowToDto(await othersWrite);
    const [, [row]] = await this.prisma.$transaction([othersWrite, tourWrite]);
    return this.rowToDto(row);
  }

  // ── Internal helpers ────────────────────────────────────────────────────────

  /**
   * The `tour` of a PATCH as one statement, so that two phones that write at the same moment both keep what they said;
   * null when it says nothing. The columns are named, so a later new column cannot upset a connection that is open.
   */
  private tourWrite(userId: string, tour: unknown): Prisma.PrismaPromise<PreferencesRow[]> | null {
    const said = Object(tour) as Record<string, unknown>;
    const skipped = said.skipped === true;
    const restart = said.restart === true;
    const fits = (id: unknown) => typeof id === 'string' && TOUR_ID.test(id);
    const seen = [...new Set(Array.isArray(said.seen) ? said.seen.filter(fits) : [])];
    if (!skipped && !restart && seen.length === 0) return null;

    return this.prisma.$queryRaw<PreferencesRow[]>`
      INSERT INTO "UserPreferences" AS p ("id", "user_id", "tour_skipped_at", "tour_seen", "updated_at")
      VALUES (${randomUUID()}, ${userId}, CASE WHEN ${skipped}::boolean THEN now() AT TIME ZONE 'UTC' END,
        ${seen.slice(0, TOUR_SEEN_MAX)}::text[], now() AT TIME ZONE 'UTC')
      ON CONFLICT ("user_id") DO UPDATE SET
        "tour_skipped_at" = CASE WHEN ${restart}::boolean THEN EXCLUDED."tour_skipped_at"
          ELSE COALESCE(p."tour_skipped_at", EXCLUDED."tour_skipped_at") END,
        "tour_seen" = CASE WHEN ${restart}::boolean THEN EXCLUDED."tour_seen"
          ELSE (p."tour_seen" || ARRAY(
            SELECT n."id" FROM unnest(EXCLUDED."tour_seen") WITH ORDINALITY AS n("id", "place")
             WHERE n."id" <> ALL (p."tour_seen") ORDER BY n."place"))[1:${TOUR_SEEN_MAX}::int] END,
        "updated_at" = EXCLUDED."updated_at"
      RETURNING "home_modules", "notification_cadence", "motivational_tone", "units", "first_day_of_week",
        "tour_skipped_at", "tour_seen"`;
  }

  private rowToDto(row: PreferencesRow): UserPreferencesDto {
    return {
      homeModules:
        row.home_modules.filter((m): m is (typeof HOME_MODULE_VALUES)[number] =>
          (HOME_MODULE_VALUES as readonly string[]).includes(m),
        ).length > 0
          ? row.home_modules.filter((m): m is (typeof HOME_MODULE_VALUES)[number] =>
              (HOME_MODULE_VALUES as readonly string[]).includes(m),
            )
          : DEFAULT_PREFERENCES.homeModules,
      notificationCadence: (NOTIFICATION_CADENCE_VALUES as readonly string[]).includes(
        row.notification_cadence,
      )
        ? (row.notification_cadence as UserPreferencesDto['notificationCadence'])
        : DEFAULT_PREFERENCES.notificationCadence,
      motivationalTone: (MOTIVATIONAL_TONE_VALUES as readonly string[]).includes(
        row.motivational_tone,
      )
        ? (row.motivational_tone as UserPreferencesDto['motivationalTone'])
        : DEFAULT_PREFERENCES.motivationalTone,
      units: (UNITS_VALUES as readonly string[]).includes(row.units)
        ? (row.units as UserPreferencesDto['units'])
        : DEFAULT_PREFERENCES.units,
      firstDayOfWeek: (FIRST_DAY_VALUES as readonly number[]).includes(row.first_day_of_week)
        ? (row.first_day_of_week as UserPreferencesDto['firstDayOfWeek'])
        : DEFAULT_PREFERENCES.firstDayOfWeek,
      tour: { skipped: Boolean(row.tour_skipped_at), seen: row.tour_seen ?? [] },
    };
  }
}
