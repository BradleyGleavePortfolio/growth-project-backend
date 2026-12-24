import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachGuard } from '../auth/coach.guard';
import { ImageUploadUrlDto } from '../community/dto/community-message.dto';
import { Roles } from '../common/decorators/roles.decorator';
import {
  CreateMessageDto,
  CreateTimeOfferDto,
  EditMessageDto,
  InboxPinDto,
  InboxQueryDto,
  ListThreadQueryDto,
  MarkDoneDto,
  MarkReadDto,
  MuteThreadDto,
  VoiceUploadRequestDto,
} from './messaging.dto';
import { MessagingService } from './messaging.service';
import { CONVERSATION_CLOSED_HEADER } from './block-pair';
import { MessageActionsService } from './message-actions.service';
import { MessagingInboxService } from './messaging-inbox.service';
import { MessagingCoreV2Guard } from './messaging-core.feature';
import { messagingError, MESSAGING_ERRORS } from './messaging-errors';
import { resolveIdempotencyKey } from './messaging-idempotency';
import { UnansweredService } from './unanswered';
import { THROTTLER_NAMES } from '../throttler/throttler.config';

// Coach-authenticated messaging endpoints. Mounted under /coach so they sit
// next to the existing coach routes. NOTE: we must NOT register this on the
// existing CoachController — doing so would re-order its guards/metadata and
// risk regressions to the already-shipped coach endpoints (see PRs #16, #17,
// #19). Keeping a separate controller keeps the surface area small and
// isolates throttle rules to writes only.
@ApiTags('messaging')
@Controller('coach')
@Roles('coach')
@UseGuards(JwtAuthGuard, CoachGuard)
export class CoachMessagingController {
  // NEEDS-ANSWER-BE. A property, so whoever builds this controller by hand for the chat routes stays as it is.
  @Inject(UnansweredService)
  private readonly unanswered!: UnansweredService;

  constructor(
    private messaging: MessagingService,
    private actions: MessageActionsService,
    private inbox: MessagingInboxService,
  ) {}

  @Get('clients/:client_id/messages')
  async listThread(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Query() query: ListThreadQueryDto,
    @Res({ passthrough: true }) res?: { setHeader(name: string, value: string): void },
  ) {
    // FX-1141: a closed chat answers 200 [] plus the closed header.
    return this.messaging.listThreadForCoach(req.user.id, clientId, query, (state) =>
      res?.setHeader(CONVERSATION_CLOSED_HEADER, state),
    );
  }

  // 30/min per user (coach-id keyed by UserThrottlerGuard). Named throttler
  // `coach-messages` keeps this separate from the default bucket so it can be
  // adjusted independently without touching the global default. Coach sends are
  // always authenticated so the tracker key is user-id.
  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Post('clients/:client_id/messages')
  async send(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: CreateMessageDto,
    @Headers('idempotency-key') idemHeader?: string,
  ) {
    const key = resolveIdempotencyKey(idemHeader, body.client_message_id);
    return this.messaging.sendAsCoach(req.user.id, clientId, {
      body: body.body,
      voice: body.voice,
      ...(body.photos ? { photos: body.photos } : {}),
      ...(key ? { client_message_id: key } : {}),
      ...(body.reply_to_id ? { reply_to_id: body.reply_to_id } : {}),
    });
  }

  // CHAT-PHOTO-BE: a signed upload link for one photo, for who may write here.
  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Post('clients/:client_id/messages/photos/upload-url')
  async photoUploadUrl(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() _body: ImageUploadUrlDto,
  ) {
    return this.messaging.createPhotoUpload(
      await this.messaging.resolveThreadForCoach(req.user.id, clientId),
    );
  }

  // OFFER-TIMES-BE: up to three open times of the caller's own calendar as one
  // message. The key is needed: a phone that lost the answer asks again with it.
  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Post('clients/:client_id/time-offers')
  async sendTimeOffer(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: CreateTimeOfferDto,
    @Headers('idempotency-key') idemHeader?: string,
  ) {
    const key = resolveIdempotencyKey(idemHeader, body.client_message_id);
    if (!key) {
      throw messagingError(HttpStatus.BAD_REQUEST, MESSAGING_ERRORS.IDEMPOTENCY_KEY_INVALID);
    }
    return this.messaging.sendTimeOffer(req.user, clientId, { ...body, client_message_id: key });
  }

  // Phase 6C — pre-signed upload URL for voice attachments. Tighter throttle
  // than the send endpoint so a runaway client can't pin storage. The URL
  // expires in 10 minutes; the client must POST /messages within that window
  // attaching the returned public_url + duration + size + content_type.
  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 20 } })
  @Post('clients/:client_id/messages/voice-upload')
  async voiceUpload(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: VoiceUploadRequestDto,
  ) {
    // Object path is namespaced by the SENDER (coach) so a coach cannot
    // overwrite another coach's pending uploads. The clientId path param
    // exists for symmetry with the send endpoint and lets the controller
    // verify the coach actually has this client (defence-in-depth before we
    // burn a signed URL).
    // FX-1141 (B5): an empty closed page is not write admission; the pair
    // gate refuses the upload across a block.
    await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.messaging.createThreadVoiceUpload(req.user.id, clientId, body);
  }

  // A3-MSG-CORE: optional { up_to_message_id } marks read up to that message
  // (v2); an empty body keeps the legacy mark-everything behaviour.
  @Post('clients/:client_id/messages/read')
  async markRead(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: MarkReadDto = {},
  ) {
    return this.messaging.markReadByCoach(req.user.id, clientId, {
      upToMessageId: body?.up_to_message_id,
    });
  }

  // NEEDS-ANSWER-BE: Done, this client needs no answer to the messages the coach saw.
  @Post('clients/:client_id/messages/done')
  async markDone(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: MarkDoneDto,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.unanswered.done(thread, body.up_to_message_id);
  }

  // Unread numbers (the Messages badge) and, beside them, who waits for an answer (Needs you, Home).
  @Get('messages/unread-count')
  async unreadCount(@Request() req: AuthedRequest) {
    const [unread, unanswered_by_client] = await Promise.all([
      this.messaging.unreadCountForCoach(req.user.id),
      this.unanswered.byClient(req.user.id),
    ]);
    return { ...unread, unanswered_by_client };
  }

  // ---- A3-MSG-CORE (FEATURE_MESSAGING_CORE_V2, default OFF → 503) ----

  // The one inbox: every client thread, pinned first, then newest activity.
  @Get('messages/inbox')
  @UseGuards(MessagingCoreV2Guard)
  async inboxList(@Request() req: AuthedRequest, @Query() query: InboxQueryDto) {
    return this.unanswered.onInbox(req.user.id, await this.inbox.inboxForCoach(req.user.id, query));
  }

  @Get('clients/:client_id/messages/pins')
  @UseGuards(MessagingCoreV2Guard)
  async listPins(@Request() req: AuthedRequest, @Param('client_id') clientId: string) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.listPins(thread);
  }

  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Patch('clients/:client_id/messages/:message_id')
  @UseGuards(MessagingCoreV2Guard)
  async edit(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Param('message_id', new ParseUUIDPipe()) messageId: string,
    @Body() body: EditMessageDto,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.edit(thread, messageId, body.body);
  }

  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Delete('clients/:client_id/messages/:message_id')
  @UseGuards(MessagingCoreV2Guard)
  async remove(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Param('message_id', new ParseUUIDPipe()) messageId: string,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.delete(thread, messageId);
  }

  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Post('clients/:client_id/messages/:message_id/pin')
  @UseGuards(MessagingCoreV2Guard)
  async pin(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Param('message_id', new ParseUUIDPipe()) messageId: string,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.pin(thread, messageId);
  }

  @Throttle({ [THROTTLER_NAMES.COACH_MESSAGES]: { ttl: 60_000, limit: 30 } })
  @Delete('clients/:client_id/messages/:message_id/pin')
  @UseGuards(MessagingCoreV2Guard)
  async unpin(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Param('message_id', new ParseUUIDPipe()) messageId: string,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.unpin(thread, messageId);
  }

  @Put('clients/:client_id/messages/mute')
  @UseGuards(MessagingCoreV2Guard)
  async mute(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: MuteThreadDto,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.setMute(thread, body.duration);
  }

  @Put('clients/:client_id/messages/inbox-pin')
  @UseGuards(MessagingCoreV2Guard)
  async inboxPin(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: InboxPinDto,
  ) {
    const thread = await this.messaging.resolveThreadForCoach(req.user.id, clientId);
    return this.actions.setInboxPin(thread, body.pinned);
  }
}
