import { Transform, Type } from 'class-transformer';
import {
  Allow,
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsISO8601,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_OWN_QUESTIONS, MAX_QUESTION_ID } from './check-in-questions';

// SECURITY: allow-list DTOs. Global ValidationPipe has whitelist=true and
// forbidNonWhitelisted=true, so extra fields (user_id, coach_id, …) are
// rejected — callers cannot spoof authorship via mass-assignment.

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// Shared int-coercion so query-string numbers ("3" rather than 3) still pass
// class-validator's @IsInt(). Mirrors how existing DTOs (e.g. ListNudgesQueryDto)
// handle query-string ints.
const coerceInt = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = parseInt(String(value), 10);
  return Number.isNaN(n) ? value : n;
};

const coerceFloat = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isNaN(n) ? value : n;
};

/** One answer to a coach's own question. The question's own words and kind are never taken from the phone. */
export class OwnAnswerDto {
  @IsString()
  @MaxLength(MAX_QUESTION_ID)
  id!: string;

  // Passed on as it was sent, never converted: the question's kind decides what fits (check-in-questions.ts).
  @Allow()
  value?: unknown;

  @Allow()
  text?: string;

  @Allow()
  kind?: string;
}

/** The check-in of a package that this save answers: the chat message it came with, and the answers. */
export class CheckInAskDto {
  @IsString()
  id!: string;

  @IsArray()
  @ArrayMaxSize(MAX_OWN_QUESTIONS)
  @ValidateNested({ each: true })
  @Type(() => OwnAnswerDto)
  own!: OwnAnswerDto[];
}

export class CreateCheckInDto {
  // ISO-8601 (date or datetime). The service normalizes to midnight UTC so
  // the unique (user_id, date) constraint enforces one check-in per calendar
  // day.
  @IsISO8601()
  date!: string;

  @IsOptional()
  @Transform(coerceInt)
  @IsInt()
  @Min(1)
  @Max(5)
  mood?: number;

  @IsOptional()
  @Transform(coerceInt)
  @IsInt()
  @Min(1)
  @Max(5)
  energy?: number;

  @IsOptional()
  @Transform(coerceFloat)
  @IsNumber()
  @Min(0)
  @Max(24)
  sleep_hours?: number;

  @IsOptional()
  @Transform(coerceFloat)
  @IsNumber()
  @Min(0)
  @Max(1000) // kg; upper bound is a sanity check, not a medical limit
  weight_kg?: number;

  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CheckInAskDto)
  ask?: CheckInAskDto;
}

export class CheckInAskQueryDto {
  // The id of a chat message; without it, the open check-in.
  @IsOptional()
  @IsString()
  message?: string;
}

export class ListCheckInsQueryDto {
  @IsOptional()
  @IsISO8601()
  from?: string;

  @IsOptional()
  @IsISO8601()
  to?: string;

  @IsOptional()
  @Transform(coerceInt)
  @IsInt()
  @Min(1)
  @Max(365)
  limit?: number;
}
