import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { DISPLAY_NAME_MAX } from '../../coach/consultation/coach-consultation.vocab';

/**
 * NAME-ASK-BE: the sign-up form's name, sent later. Sign-up takes any text that is not empty
 * (RegisterDto) and the coach setup questions cap the same column at DISPLAY_NAME_MAX, so a name
 * taken here is taken by both.
 */
export class SetMyNameDto {
  @ApiProperty({ example: 'Jane Doe', minLength: 1, maxLength: DISPLAY_NAME_MAX })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  @IsString()
  @MinLength(1)
  @MaxLength(DISPLAY_NAME_MAX)
  name!: string;
}
