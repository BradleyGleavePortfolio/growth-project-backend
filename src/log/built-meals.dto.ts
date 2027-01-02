import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AMOUNTS, type Amount } from '../food/chain-menus';

/** More parts than any menu offers in one meal. */
export const PICKS_MAX = 60;

export class BuiltPickDto {
  @IsString()
  @MaxLength(64)
  part!: string;

  @IsOptional()
  @IsIn(Object.keys(AMOUNTS))
  amount?: Amount;
}

/** The picks, never a sum: the server adds up from its own menu. */
export class BuiltMealDto {
  @IsString()
  @MaxLength(64)
  chain!: string;

  /** The menu the phone showed, for the record. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  version?: string;

  @IsString()
  @MaxLength(64)
  start!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  count?: number | null;

  @IsArray()
  @ArrayMaxSize(PICKS_MAX)
  @ValidateNested({ each: true })
  @Type(() => BuiltPickDto)
  picks!: BuiltPickDto[];

  /** "Make this your usual". false: this meal is not and does not become it. Left out: as the older phones know it. */
  @IsOptional()
  @IsBoolean()
  usual?: boolean;
}

export class LogBuiltMealDto extends BuiltMealDto {
  @IsDateString()
  date!: string;

  @IsIn(['breakfast', 'lunch', 'dinner', 'snack'])
  meal_type!: 'breakfast' | 'lunch' | 'dinner' | 'snack';

  /** The key of the save, as in POST /log/food; the Idempotency-Key header may stand in for it. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  client_uuid?: string;

  @IsOptional()
  @IsUUID()
  plan_slot_id?: string;

  @IsOptional()
  @IsBoolean()
  fills_usual_meal?: boolean;
}
