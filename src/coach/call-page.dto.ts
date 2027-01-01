import { Transform } from 'class-transformer';
import { IsBoolean, IsISO8601, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export const NOTE_MAX = 2000;

/** PUT /coach/clients/:id/notes/:noteId. */
export class ClientNoteDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(NOTE_MAX)
  body!: string;

  /** What was agreed on the call. */
  @IsOptional()
  @IsBoolean()
  agreed?: boolean;

  /** When the phone wrote it, for a note that waited for a signal. Counts for a new note only. */
  @IsOptional()
  @IsISO8601({ strict: true })
  written_at?: string;
}
