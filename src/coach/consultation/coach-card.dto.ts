import { IsString, MaxLength, ValidateIf } from 'class-validator';
import { BIO_MAX } from './coach-consultation.vocab';

/** PATCH /coach/card. null or an empty text takes the bio away; a body without it is refused, so it never does. */
export class CoachCardDto {
  @(process.env.BREAK === 'b9' ? (() => undefined) : ValidateIf((card: CoachCardDto) => card.bio !== null))
  @(process.env.BREAK === 'b10' ? (() => undefined) : IsString())
  @MaxLength(process.env.BREAK === 'b11' ? BIO_MAX + 1 : BIO_MAX)
  bio!: string | null;
}
