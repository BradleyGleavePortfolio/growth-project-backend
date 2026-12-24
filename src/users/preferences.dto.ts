/**
 * DTOs for GET/PATCH /users/me/preferences
 * UX Psychology Report #4 — Preference-Controlled Personalization
 */

export const HOME_MODULE_VALUES = [
  'hero',
  'milestone',
  'trustcues',
  'secondary',
  'community',
] as const;
export type HomeModule = (typeof HOME_MODULE_VALUES)[number];

export const NOTIFICATION_CADENCE_VALUES = ['daily', 'weekly', 'off'] as const;
export type NotificationCadence = (typeof NOTIFICATION_CADENCE_VALUES)[number];

export const MOTIVATIONAL_TONE_VALUES = ['gentle', 'direct', 'drill'] as const;
export type MotivationalTone = (typeof MOTIVATIONAL_TONE_VALUES)[number];

export const UNITS_VALUES = ['metric', 'imperial'] as const;
export type Units = (typeof UNITS_VALUES)[number];

export const FIRST_DAY_VALUES = [0, 1, 6] as const;
export type FirstDayOfWeek = (typeof FIRST_DAY_VALUES)[number];

/** What the account remembers of the tour of the app, so that a skipped tour stays away on every phone. */
export interface TourDto {
  skipped: boolean;
  /** Ids of the tips this person has seen, in order, each once. The phone's list says which exist. */
  seen: string[];
}

/** 2 to 32 letters, digits or underscores, first a small letter. */
export const TOUR_ID = /^[a-z][A-Za-z0-9_]{1,31}$/;
export const TOUR_SEEN_MAX = 60;

/** Shape returned by GET and PATCH (full merged object) */
export interface UserPreferencesDto {
  homeModules: HomeModule[];
  notificationCadence: NotificationCadence;
  motivationalTone: MotivationalTone;
  units: Units;
  firstDayOfWeek: FirstDayOfWeek;
  tour: TourDto;
}

/**
 * What PATCH takes. `tour` is { seen?: string[], skipped?: true, restart?: true }: seen adds, skipped sticks, restart
 * empties both first. It is read as it comes; what does not fit is left out in silence, like every other value.
 */
export type UserPreferencesPatch = Partial<Omit<UserPreferencesDto, 'tour'>> & { tour?: unknown };

/** Defaults — used when no row exists yet */
export const DEFAULT_PREFERENCES: UserPreferencesDto = {
  homeModules: ['hero', 'milestone', 'trustcues', 'secondary'],
  notificationCadence: 'daily',
  motivationalTone: 'direct',
  units: 'imperial',
  firstDayOfWeek: 1,
  tour: { skipped: false, seen: [] },
};
