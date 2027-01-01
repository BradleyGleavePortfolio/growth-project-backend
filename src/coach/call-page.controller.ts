import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachGuard } from '../auth/coach.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { ClientNoteDto } from './call-page.dto';
import { CallPageService } from './call-page.service';

/**
 * CALL-PAGE: the page a coach reads before the weekly call with one client, and the coach's private notes on that
 * client. Every route: 404 unless the client is the caller's now.
 */
@ApiTags('coach')
@Controller('coach/clients/:id')
@UseGuards(JwtAuthGuard, CoachGuard)
@Roles('coach', 'owner')
export class CallPageController {
  constructor(private readonly pages: CallPageService) {}

  @Get('call-page')
  getPage(@Request() req: AuthedRequest, @Param('id') clientId: string) {
    return this.pages.getPage(req.user, clientId);
  }

  @Get('notes')
  listNotes(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Query('after') after?: string,
  ) {
    return this.pages.listNotes(req.user, clientId, after);
  }

  /** Writes a note or changes it. The phone makes the id, so the same note sent twice is one note. */
  @Put('notes/:noteId')
  saveNote(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Param('noteId', ParseUUIDPipe) noteId: string,
    @Body() dto: ClientNoteDto,
  ) {
    return this.pages.saveNote(req.user, clientId, noteId, dto);
  }

  @Delete('notes/:noteId')
  deleteNote(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Param('noteId', ParseUUIDPipe) noteId: string,
  ) {
    return this.pages.deleteNote(req.user, clientId, noteId);
  }
}
