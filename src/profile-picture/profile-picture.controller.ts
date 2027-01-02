import {
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { ImageUploadUrlDto } from '../community/dto/community-message.dto';
import { IMAGE_READ_TTL_SEC } from '../community/images/community-image-store';
import {
  PeoplePicturesQueryDto,
  SaveProfilePictureDto,
  ShowProfilePictureDto,
} from './profile-picture.dto';
import { ProfilePictureService } from './profile-picture.service';

/** PROFILE-PICTURE-BE: a person's own picture, and the pictures of the people they may see, by id. */
@ApiTags('profile-picture')
@Controller('me')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student', 'coach', 'owner')
export class ProfilePictureController {
  constructor(private readonly pictures: ProfilePictureService) {}

  @Get('profile-picture')
  own(@Request() req: AuthedRequest) {
    return this.pictures.own(req.user.id);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('profile-picture/upload-url')
  uploadUrl(@Request() req: AuthedRequest, @Body() _body: ImageUploadUrlDto) {
    return this.pictures.uploadUrl(req.user.id);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Put('profile-picture')
  save(@Request() req: AuthedRequest, @Body() body: SaveProfilePictureDto) {
    return this.pictures.save(req.user.id, body.key);
  }

  @Delete('profile-picture')
  remove(@Request() req: AuthedRequest) {
    return this.pictures.remove(req.user.id);
  }

  @Patch('profile-picture')
  show(@Request() req: AuthedRequest, @Body() body: ShowProfilePictureDto) {
    return this.pictures.showInCommunity(req.user.id, body.show_in_community);
  }

  /** One call for a whole list, so that no list waits for storage or keeps a link that ends. */
  @Get('people-pictures')
  async people(@Request() req: AuthedRequest, @Query() query: PeoplePicturesQueryDto) {
    const expires_at = new Date(Date.now() + IMAGE_READ_TTL_SEC * 1000).toISOString();
    const links = await this.pictures.linksFor(req.user.id, query.ids);
    return { pictures: Object.fromEntries(links), expires_at };
  }
}
