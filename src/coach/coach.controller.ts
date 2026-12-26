import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Inject,
  Request,
  NotFoundException,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuditableRequest, AuthedRequest } from '../auth/auth-request';
import { ClientFollowsService } from './client-follows.service';
import { CoachService } from './coach.service';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachGuard } from '../auth/coach.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { realNameOrEmpty } from '../common/person-name';
import { AnalyticsService } from '../analytics/analytics.service';
import { Events } from '../analytics/events';
import { AdminPtmService } from '../admin/ptm/admin-ptm.service';
import { RiskBoardQueryDto } from '../admin/ptm/admin-ptm.dto';
import { WorkoutCommentDto } from '../workout/workout.dto';

@ApiTags('coach')
@Controller('coach')
@UseGuards(JwtAuthGuard, CoachGuard)
export class CoachController {
  constructor(
    private coachService: CoachService,
    private analytics: AnalyticsService,
    private adminPtm: AdminPtmService,
  ) {}

  // A property, so the specs that build this class by hand need no fourth argument; Nest still refuses to start without it.
  @Inject(ClientFollowsService) private readonly clientFollows!: ClientFollowsService;

  @Get('dashboard')
  async getDashboard(@Request() req: AuthedRequest) {
    return this.coachService.getDashboard(req.user.id, req.user.role);
  }

  /**
   * GET /coach/dashboard/summary
   *
   * Pre-aggregated dashboard summary designed to stay performant at 100+ clients.
   * Returns:
   *   - stats: total_clients, active_today, unread_messages, pending_checkins
   *   - attention_needed: up to 20 clients with a reason tag (missed_workout |
   *     off_macros | no_checkin | weight_flag)
   *
   * All data is computed via parallel Prisma aggregations (no N+1 queries).
   */
  //
  // Coach reads their own pre-aggregated dashboard summary (stats + the
  // first 20 attention-needed clients). The service scopes every Prisma
  // aggregation by `req.user.id`; nothing accepts a coach_id query arg, so
  // a coach cannot peek at another coach's roster stats. CoachGuard at
  // class level already restricts to coach|owner; the explicit @Roles
  // closes a Phase-10 contract-test gap (sibling handlers are on the
  // legacy allowlist with "CoachGuard at class level", but this handler
  // post-dates that allowlist and must declare its role directly).
  // OWNER is listed explicitly per C1 pattern for on-call/audit clarity
  // even though RolesGuard's owner-bypass would admit it implicitly.
  @Roles('coach', 'owner')
  @Get('dashboard/summary')
  @ApiOperation({
    summary: 'Pre-aggregated coach dashboard summary',
    description:
      'Returns aggregated stats and a capped list of clients needing attention. ' +
      'Designed for coach rosters with 100+ clients — all data is derived from ' +
      'parallel Prisma groupBy/count queries with no N+1 patterns.',
  })
  async getDashboardSummary(@Request() req: AuthedRequest) {
    return this.coachService.getDashboardSummary(req.user.id, req.user.role);
  }

  @Get('clients')
  async getClients(
    @Request() req: AuthedRequest,
    @Query('status') status?: string,
    @Query('cursor') cursor?: string,
    @Query('take') takeRaw?: string,
  ) {
    const normalized: 'active' | 'archived' | 'all' =
      status === 'archived' || status === 'all' ? status : 'active';
    const take = takeRaw ? Math.min(parseInt(takeRaw, 10) || 20, 50) : undefined;
    const rows = await this.coachService.getClients(
      req.user.id,
      normalized,
      req.user.role,
      cursor,
      take,
    );
    // UX-COACHLOOKUP-124: last active day and check-ins to review per row,
    // consent-gated like the client summary.
    return this.coachService.withRosterActivity(req.user.id, req.user.role, rows);
  }

  // ------------------------------------------------------------------ //
  // Phase 1E — Coach-scoped PTM risk board.                              //
  //                                                                      //
  // Privacy doctrine:                                                    //
  //   * JwtAuthGuard + CoachGuard at the class level ensures only coach  //
  //     or owner tokens reach any route on this controller.              //
  //   * req.user.id is the ONLY source for the coachId scope: the caller //
  //     cannot influence which roster is read.                           //
  //   * risk_score and success_score are nulled by the service before    //
  //     this handler sees the payload — the raw model output never       //
  //     leaves the server for non-owner tokens.                          //
  //   * An owner calling this endpoint sees only their OWN coach roster  //
  //     (coach_id = owner_id). Owners who want the platform-wide view    //
  //     use GET /admin/ptm/risk-board.                                   //
  // ------------------------------------------------------------------ //
  @Get('clients/risk-board')
  @ApiOperation({
    summary:
      "Coach-scoped PTM risk board. Returns this coach's own clients sorted by churn-risk bucket. " +
      'risk_score and success_score are always null — use the bucket field to drive UI colour.',
  })
  @ApiResponse({
    status: 200,
    description: "Cursor-paginated list of risk-board rows scoped to the calling coach's roster.",
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not hold the coach or owner role.',
  })
  async getCoachRiskBoard(@Request() req: AuthedRequest, @Query() query: RiskBoardQueryDto) {
    // CF-SHARE-GATE-128: only clients who share all four kinds of logs.
    const clientIds = await this.coachService.riskBoardClientIds(req.user.id, req.user.role);
    const board = await this.adminPtm.getRiskBoardForCoach(req.user.id, {
      bucket: query.bucket,
      cursor: query.cursor,
      limit: query.limit,
      clientIds,
    });
    // The email stands below the name on this page.
    const data = board.data.map((r) => ({ ...r, name: realNameOrEmpty(r.name, null) || 'Client' }));
    return { ...board, data };
  }

  @Post('clients/:id/archive')
  @HttpCode(HttpStatus.OK)
  async archiveClient(@Request() req: AuthedRequest, @Param('id') id: string) {
    try {
      const result = await this.coachService.archiveClient(
        req.user.id,
        id,
        req.user.role,
        auditContext(req),
      );
      this.analytics.capture(req.user.id, Events.COACH_ACTION, { action_type: 'archive_client' });
      return result;
    } catch {
      throw new NotFoundException('Client not found');
    }
  }

  @Post('clients/:id/unarchive')
  @HttpCode(HttpStatus.OK)
  async unarchiveClient(@Request() req: AuthedRequest, @Param('id') id: string) {
    try {
      const result = await this.coachService.unarchiveClient(
        req.user.id,
        id,
        req.user.role,
        auditContext(req),
      );
      this.analytics.capture(req.user.id, Events.COACH_ACTION, { action_type: 'unarchive_client' });
      return result;
    } catch {
      throw new NotFoundException('Client not found');
    }
  }

  // Audit-1 Fix #7: accept optional per-slice cursor query params so the
  // mobile timeline screen can scroll-load each data type independently.
  // All params are optional — omitting them returns the first page of 100
  // rows per slice (backwards-compatible with the current mobile client).
  @Get('clients/:id/timeline')
  async getClientTimeline(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Query('days') days?: string,
    @Query('mealsCursor') mealsCursor?: string,
    @Query('workoutsCursor') workoutsCursor?: string,
    @Query('weightsCursor') weightsCursor?: string,
    @Query('checkInsCursor') checkInsCursor?: string,
  ) {
    const daysNum = days ? parseInt(days, 10) : 90;
    return this.coachService.getClientTimeline(
      req.user.id,
      id,
      daysNum,
      req.user.role,
      {
        mealsCursor,
        workoutsCursor,
        weightsCursor,
        checkInsCursor,
      },
      auditContext(req),
    );
  }

  @Get('clients/:id/summary')
  async getClientSummary(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Query('date') date?: string,
  ) {
    return this.coachService.getClientSummary(
      req.user.id,
      clientId,
      date,
      req.user.role,
      auditContext(req),
    );
  }

  // TRAIN-BE2: the caller's own comment on a client's logged workout (404 unless the client is theirs now).
  @Roles('coach', 'owner')
  @Put('clients/:id/workouts/:workoutId/comment')
  async putWorkoutComment(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Param('workoutId') workoutId: string,
    @Body() dto: WorkoutCommentDto,
  ) {
    return this.coachService.setWorkoutComment(
      req.user.id,
      clientId,
      workoutId,
      dto.body,
      req.user.role,
    );
  }

  @Roles('coach', 'owner')
  @Delete('clients/:id/workouts/:workoutId/comment')
  async deleteWorkoutComment(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Param('workoutId') workoutId: string,
  ) {
    return this.coachService.setWorkoutComment(
      req.user.id,
      clientId,
      workoutId,
      null,
      req.user.role,
    );
  }

  // K1WEEK: this week's workout assignments for the client file's ring, in the
  // client's own week. 404 unless the client is the caller's now.
  @Roles('coach', 'owner')
  @Get('clients/:id/week')
  async getClientWeek(@Request() req: AuthedRequest, @Param('id') clientId: string) {
    return this.coachService.getClientWeek(req.user.id, clientId, req.user.role, auditContext(req));
  }

  // CLIENT-FOLLOWS-BE: what this client follows now (programs, meal plans, last and next session) and the client's
  // past sessions with their recaps. The week's gates: 404 unless the client is the caller's now.
  @Roles('coach', 'owner')
  @Get('clients/:id/follows')
  async getClientFollows(@Request() req: AuthedRequest, @Param('id') clientId: string) {
    const caller = { id: req.user.id, role: req.user.role, ...auditContext(req) };
    return this.clientFollows.getFollows(caller, clientId);
  }

  @Roles('coach', 'owner')
  @Get('clients/:id/sessions/past')
  async getClientPastSessions(
    @Request() req: AuthedRequest,
    @Param('id') clientId: string,
    @Query('before') before?: string,
    @Query('before_id') before_id?: string,
    @Query('limit') limit?: string,
  ) {
    const caller = { id: req.user.id, role: req.user.role, ...auditContext(req) };
    return this.clientFollows.getPastSessions(caller, clientId, { before, before_id, limit });
  }

  // GET /coach/my-guidelines (the client's own read) lives in
  // ClientGuidelinesController: this class's CoachGuard refused every client.
  @Get('guidelines/:client_id')
  async getGuidelines(@Request() req: AuthedRequest, @Param('client_id') clientId: string) {
    return this.coachService.getGuidelines(req.user.id, clientId);
  }

  @Post('guidelines/:client_id')
  async postGuidelines(
    @Request() req: AuthedRequest,
    @Param('client_id') clientId: string,
    @Body() body: { guidelines: string },
  ) {
    const result = await this.coachService.postGuidelines(req.user.id, clientId, body.guidelines);
    this.analytics.capture(req.user.id, Events.COACH_ACTION, { action_type: 'post_guidelines' });
    return result;
  }

  @Get('alerts')
  async getAlerts(@Request() req: AuthedRequest) {
    return this.coachService.getAlerts(req.user.id, req.user.role);
  }
}

// Best-effort extraction of remote IP + User-Agent for audit-log context.
// Mirrors the helper in admin.controller.ts and users.controller.ts.
function auditContext(req: AuditableRequest): { ip: string | null; userAgent: string | null } {
  const xffRaw = req?.headers?.['x-forwarded-for'];
  const xff = Array.isArray(xffRaw) ? xffRaw[0] : xffRaw || '';
  const fwdIp = xff.split(',')[0]?.trim();
  const ip = fwdIp || req?.ip || req?.socket?.remoteAddress || null;
  const uaRaw = req?.headers?.['user-agent'];
  const userAgent = Array.isArray(uaRaw) ? (uaRaw[0] ?? null) : (uaRaw ?? null);
  return { ip: ip || null, userAgent: userAgent || null };
}
