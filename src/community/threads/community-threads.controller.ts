import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import type { ThreadList, ThreadPage, ThreadRead } from './community-threads.dto';
import { CommunityThreadsService } from './community-threads.service';

/**
 * THREADS-BE: the threads a person is in, the page of one thread, and how far they read it. Gated by the community API
 * switch, as every read of the chat. The queries and the body are checked by the service (400
 * community.threads.invalid_query); what the person may not read answers 404, as if it did not exist.
 */
@ApiTags('community')
@Controller('community')
@UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
@Roles('student', 'coach', 'owner')
export class CommunityThreadsController {
  constructor(private readonly threads: CommunityThreadsService) {}

  /** ?workspace_id=<uuid>&before=<next_before>&limit=1..50 */
  @Get('me/threads')
  async list(@Request() req: AuthedRequest, @Query() rawQuery: unknown): Promise<ThreadList> {
    return this.threads.list(req.user, rawQuery);
  }

  /** ?after=<next_after>&limit=1..100; a reply's id opens its thread. */
  @Get('messages/:messageId/replies')
  async replies(
    @Request() req: AuthedRequest,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Query() rawQuery: unknown,
  ): Promise<ThreadPage> {
    return this.threads.page(req.user, messageId, rawQuery);
  }

  /** { message_id }: the person read this thread up to that message; never back. */
  @Post('messages/:messageId/replies/read')
  @HttpCode(HttpStatus.OK)
  async markRead(
    @Request() req: AuthedRequest,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Body() rawBody: unknown,
  ): Promise<ThreadRead> {
    return this.threads.markRead(req.user, messageId, rawBody);
  }
}
