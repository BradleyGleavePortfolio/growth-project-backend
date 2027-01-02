import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseEnumPipe,
  Put,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachGuard } from '../auth/coach.guard';
import { RolesGuard } from '../auth/roles.guard';
import { OpenToCoachlessClient } from '../common/decorators/open-to-coachless-client.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { FirstDaysScanDto, SCANS, type Scan } from './first-days.dto';
import { FirstDaysService } from './first-days.service';

/** THIRTY-DAYS: the client's own page. Their own counts and numbers, so it is open like the logging itself. */
@ApiTags('first-days')
@Controller('first-days')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student')
@OpenToCoachlessClient()
export class ClientFirstDaysController {
  constructor(private readonly days: FirstDaysService) {}

  @Get()
  mine(@Request() req: AuthedRequest) {
    return this.days.mine(req.user.id);
  }

  /** Types in a scan or changes it; the same one sent twice is one. Answers with the whole page. */
  @Put('scans/:which')
  saveScan(
    @Request() req: AuthedRequest,
    @Param('which', new ParseEnumPipe(SCANS)) which: Scan,
    @Body() dto: FirstDaysScanDto,
  ) {
    return this.days.saveScan(req.user.id, which, dto);
  }

  @Delete('scans/:which')
  deleteScan(@Request() req: AuthedRequest, @Param('which', new ParseEnumPipe(SCANS)) which: Scan) {
    return this.days.deleteScan(req.user.id, which);
  }
}

/** THIRTY-DAYS: the same numbers for the coach whose client it is now; anybody else gets 404. */
@ApiTags('coach')
@Controller('coach')
@UseGuards(JwtAuthGuard, CoachGuard)
@Roles('coach', 'owner')
export class CoachFirstDaysController {
  constructor(private readonly days: FirstDaysService) {}

  @Get('first-days')
  list(@Request() req: AuthedRequest) {
    return this.days.list(req.user);
  }

  @Get('clients/:id/first-days')
  client(@Request() req: AuthedRequest, @Param('id') clientId: string) {
    return this.days.client(req.user, clientId);
  }
}
