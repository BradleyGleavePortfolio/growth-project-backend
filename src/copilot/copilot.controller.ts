import {
  Body,
  CanActivate,
  Controller,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/auth.guard';
import type { AuthedRequest } from '../auth/auth-request';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CopilotService } from './copilot.service';
import { LogBoxService } from './log-box.service';

/** Server kill switch for Path Copilot (mirrors the app's EXPO_PUBLIC_FF_CLIENT_PATH_COPILOT). Unset = off = 404. */
export const FEATURE_CLIENT_PATH_COPILOT_ENV = 'FEATURE_CLIENT_PATH_COPILOT';
export function isCopilotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.FEATURE_CLIENT_PATH_COPILOT ?? '').toLowerCase() === 'true';
}

@Injectable()
export class CopilotFeatureGuard implements CanActivate {
  canActivate(): boolean {
    if (!isCopilotEnabled()) throw new NotFoundException();
    return true;
  }
}

/** `cursor` is the last item's message_id: a RomanMessage id (cuid), so a string, capped like ListMessagesQueryDto's. */
export class CopilotQuestionsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;
}

/** ROMAN-LOGS: the lines the client took out of the box ("Remove"). Left out: the whole box ("Not now"). */
export class DismissLogBoxDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(7, { each: true })
  lines?: number[];
}

@Controller('client/copilot')
@UseGuards(CopilotFeatureGuard, JwtAuthGuard, RolesGuard)
@Roles('student')
export class CopilotController {
  constructor(
    private readonly copilot: CopilotService,
    private readonly logBox: LogBoxService,
  ) {}

  @Get()
  recent(@Request() req: AuthedRequest) {
    return this.copilot.recent(req.user);
  }

  /** COPILOT-BE2: past questions (CP-A-44/45), newest first, 20 a page; `cursor` is the last item's message_id. */
  @Get('questions')
  questions(@Request() req: AuthedRequest, @Query() query: CopilotQuestionsQueryDto) {
    return this.copilot.questions(req.user, query.cursor);
  }

  @Post('suggestions/:id/send')
  @HttpCode(200)
  send(@Request() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.copilot.send(req.user, id);
  }

  /** ROMAN-LOGS: Not now, or Remove with `lines`. Answers the box as it stands; 404 for a box that is not the caller's. */
  @Post('boxes/:id/dismiss')
  @HttpCode(200)
  dismiss(@Request() req: AuthedRequest, @Param('id') id: string, @Body() body: DismissLogBoxDto) {
    return this.logBox.dismiss(req.user.id, id, body.lines);
  }
}
