import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsBoolean, IsString, MaxLength } from 'class-validator';

/** PUT /me/profile-picture: the key of an upload link of this account. */
export class SaveProfilePictureDto {
  @IsString()
  @MaxLength(300)
  key!: string;
}

/** PATCH /me/profile-picture. */
export class ShowProfilePictureDto {
  @IsBoolean()
  show_in_community!: boolean;
}

/** GET /me/people-pictures?ids=a,b,c */
export class PeoplePicturesQueryDto {
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      : value,
  )
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  ids!: string[];
}
