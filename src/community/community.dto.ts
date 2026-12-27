import { Transform } from 'class-transformer';
import { IsString, MaxLength, IsIn, IsOptional } from 'class-validator';
import { withoutHiddenInWords } from './safety/community-content-filter';

const clean = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? withoutHiddenInWords(value) : value;

export class PostWinDto {
  @Transform(clean)
  @IsString()
  @MaxLength(200)
  title!: string;

  @Transform(clean)
  @IsString()
  @MaxLength(2000)
  description!: string;

  @IsOptional()
  @IsIn(['circle', 'public'])
  visibility?: 'circle' | 'public';
}
