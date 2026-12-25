import { IsString, MaxLength, ValidateIf } from 'class-validator';
import { BIO_MAX } from './coach-consultation.vocab';

/** PATCH /coach/card. null or an empty text takes the bio away; a body without it is refused, so it never does. */
export class CoachCardDto {
  @ValidateIf((card: CoachCardDto) => card.bio !== null)
  @IsString()
  @MaxLength(process.env.LSM === 'm1' ? BIO_MAX - 1 : BIO_MAX)
  bio!: string | null;
}
