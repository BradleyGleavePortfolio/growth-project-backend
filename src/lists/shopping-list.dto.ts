import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/** PATCH /me/shopping-list: `is_checked`, `off` or both, for these ids of GET /me/shopping-list. */
export class ShoppingListChangeDto {
  /** At most 1000 in one call; a phone with more sends them in parts. */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  ids!: string[];

  @ValidateIf(
    (body: ShoppingListChangeDto) => body.is_checked !== undefined || body.off === undefined,
  )
  @IsBoolean()
  is_checked?: boolean;

  /** true: off the list ("Take off", "Clear checked"); false: back on it (Undo). */
  @ValidateIf((body: ShoppingListChangeDto) => body.off !== undefined)
  @IsBoolean()
  off?: boolean;
}
