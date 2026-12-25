import {
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsDateString,
  Matches,
  Min,
  Max,
  MaxLength,
  ValidateIf,
} from 'class-validator';

// SECURITY: allow-list DTO for weight logging.
export class LogWeightDto {
  @IsNumber()
  @Min(40)
  @Max(1500)
  weight_lbs!: number;

  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  // WATER-WEIGHT-KEYS-BE (#191-D3): the phone's one-time key for this save, in
  // food's form (src/log/log.dto.ts LogFoodDto.client_uuid). A resend with the
  // same key returns the first row and stores nothing; no key = a new row.
  @IsOptional()
  @IsString()
  @MaxLength(128)
  client_uuid?: string;
}

const REAL_DAY = { message: 'date must be a day that exists, in the form YYYY-MM-DD' };

// SECURITY: allow-list DTO for editing a weigh-in (PATCH /weight/:id). The
// number, the note and the day can change; the owner cannot (the global pipe's
// forbidNonWhitelisted answers 400 for any other field).
export class UpdateWeightDto {
  // Optional, but never null: the column is required.
  @ValidateIf((_dto, value) => value !== undefined)
  @IsNumber()
  @Min(40)
  @Max(1500)
  weight_lbs?: number;

  // null clears the note.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  // A day without an hour, as the column keeps it; never null. How far back or
  // ahead it may lie: WeightService.updateWeight.
  @ValidateIf((_dto, value) => value !== undefined)
  @IsISO8601({ strict: true }, REAL_DAY)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, REAL_DAY)
  date?: string;
}
