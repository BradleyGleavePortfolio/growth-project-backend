import { IsISO8601, IsNumber, IsOptional, Matches, Max, Min } from 'class-validator';

const REAL_DAY = { message: 'day must be a day that exists, in the form YYYY-MM-DD' };

/** THIRTY-DAYS: which of the two body scans. */
export const SCANS = { first: 'first', second: 'second' } as const;
export type Scan = keyof typeof SCANS;

/** PUT /first-days/scans/:which. Only the day and these numbers are kept. */
export class FirstDaysScanDto {
  @IsISO8601({ strict: true }, REAL_DAY)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, REAL_DAY)
  day!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(2)
  @Max(75)
  body_fat_pct!: number;

  /** Not on every sheet; null or left out = none. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(40)
  @Max(500)
  lean_mass_lb?: number | null;
}
