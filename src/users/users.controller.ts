import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { RecentAuthGuard } from '../auth/recent-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import type { AuditableRequest, AuthedRequest } from '../auth/auth-request';
import { Roles } from '../common/decorators/roles.decorator';
import { UsersService } from './users.service';
import { PreferencesService } from './preferences.service';
import { AccountService } from './account.service';
import { AccountDeletionService } from '../account-deletion/account-deletion.service';
import type { UserPreferencesPatch } from './preferences.dto';
import { AllowDeletionScheduled } from '../common/decorators/allow-deletion-scheduled.decorator';
import { SetMyNameDto } from './dto/set-my-name.dto';
import { UpdatePushTokenDto } from './dto/update-push-token.dto';
import { AllowBeforeAgeConfirmed } from '../auth/client-age';

@ApiTags('users')
@ApiBearerAuth('bearer')
@ApiResponse({ status: 401, description: 'Missing or invalid bearer token.' })
@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student')
export class UsersController {
  constructor(
    private usersService: UsersService,
    private preferencesService: PreferencesService,
    private accountService: AccountService,
    private readonly accountDeletionService: AccountDeletionService,
    private readonly authService: AuthService,
  ) {}

  @ApiOperation({
    summary: 'Get personalization preferences',
    description:
      'Returns current preferences with defaults filled in, and tour: { skipped, seen }, what the account remembers ' +
      'of the tour of the app.',
  })
  @ApiResponse({ status: 200, description: 'Preferences object.' })
  @Get('me/preferences')
  getPreferences(@Request() req: AuthedRequest) {
    return this.preferencesService.getPreferences(req.user.id);
  }

  @ApiOperation({
    summary: 'Patch personalization preferences',
    description:
      'Merges a partial UserPreferencesDto into the stored prefs. tour takes { seen?: string[], skipped?: true, ' +
      'restart?: true }: seen adds, skipped sticks, restart empties both first.',
  })
  @ApiResponse({ status: 200, description: 'Updated preferences object.' })
  @ApiResponse({ status: 400, description: 'Validation error.' })
  @Patch('me/preferences')
  patchPreferences(@Request() req: AuthedRequest, @Body() body: UserPreferencesPatch) {
    return this.preferencesService.patchPreferences(req.user.id, body);
  }

  @ApiOperation({
    summary: 'Save the name of a person who has none',
    description:
      'Fills a missing name once and answers the GET /auth/me body. The same name again is a 200. ' +
      'A real name is never replaced.',
  })
  @ApiResponse({ status: 200, description: 'The GET /auth/me body, with the saved name.' })
  @ApiResponse({
    status: 400,
    description: 'name_is_address: an email address, or no code: a validation error.',
  })
  @ApiResponse({ status: 409, description: 'name_already_set: a real name is saved.' })
  // NAME-ASK-BE: open before the age step, which is inside the setup questions,
  // so the phone can ask a new Google or Apple sign-up for the name first.
  @AllowBeforeAgeConfirmed()
  @Patch('me/name')
  async setMyName(@Request() req: AuthedRequest, @Body() dto: SetMyNameDto) {
    await this.usersService.fillMissingName(req.user.id, dto.name);
    return this.authService.getMe(req.user.id);
  }

  @ApiOperation({
    summary: 'Founding-member rank',
    description:
      'Returns 1-indexed join rank, total user count, and whether the user is a Founding Member (rank ≤ 1000).',
  })
  @ApiResponse({ status: 200, description: 'Founding-member info.' })
  @Get('me/founding-number')
  getFoundingNumber(@Request() req: AuthedRequest) {
    return this.usersService.getFoundingNumber(req.user.id);
  }

  @ApiOperation({
    summary: 'Stats for the caller’s circle',
    description:
      'How many users in the caller’s coach→student group trained today, plus group size.',
  })
  @ApiResponse({ status: 200, description: 'Circle stats.' })
  @Get('me/circle-stats')
  getCircleStats(@Request() req: AuthedRequest) {
    return this.usersService.getCircleStats(req.user.id);
  }

  @ApiOperation({
    summary: 'Request a GDPR/CCPA personal-data export',
    description:
      'Synchronously assembles the snapshot, persists a DataExportRequest row, ' +
      'and returns a handle. Fetch the payload at GET /users/me/data-export/:id.',
  })
  @ApiResponse({ status: 201, description: 'Export request handle.' })
  @Post('me/data-export')
  requestDataExport(@Request() req: AuthedRequest) {
    return this.accountService.requestDataExport(req.user.id, auditContext(req));
  }

  @ApiOperation({ summary: 'Fetch a previously requested data export by id' })
  @ApiResponse({ status: 200, description: 'Data export payload.' })
  @ApiResponse({ status: 404, description: 'Export not found or not owned by caller.' })
  @Get('me/data-export/:id')
  getDataExport(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.accountService.getDataExport(req.user.id, id);
  }

  @ApiOperation({
    summary: 'Schedule account deletion (30-day grace period)',
    description:
      'Idempotent — a second call within the grace window returns the same scheduled_at. ' +
      'Use POST /users/me/account/cancel-deletion to undo.',
  })
  @ApiResponse({ status: 200, description: 'Deletion scheduled (or already scheduled).' })
  @Delete('me/account')
  @UseGuards(RecentAuthGuard)
  async deleteAccount(@Request() req: AuthedRequest) {
    // Delegate to the canonical deletion pipeline so all data is cleaned up
    // consistently. The legacy AccountService.scheduleDeletion() only tombstoned
    // shallow profile fields; AccountDeletionService.requestDeletion() runs
    // the full grace-period and finalization flow.
    return this.accountDeletionService.requestDeletion(req.user.id, auditContext(req));
  }

  @ApiOperation({ summary: 'Cancel a scheduled account deletion' })
  @ApiResponse({ status: 200, description: 'Deletion canceled.' })
  @ApiResponse({ status: 404, description: 'No deletion scheduled.' })
  @Post('me/account/cancel-deletion')
  @AllowDeletionScheduled()
  cancelDeletion(@Request() req: AuthedRequest) {
    return this.accountService.cancelDeletion(req.user.id, auditContext(req));
  }

  @ApiOperation({ summary: 'Get deletion status (canonical path)' })
  @ApiResponse({ status: 200, description: 'Deletion status.' })
  @Get('me/account/deletion-status')
  @AllowDeletionScheduled()
  deletionStatus(@Request() req: AuthedRequest) {
    return this.accountService.getDeletionStatus(req.user.id);
  }

  @ApiOperation({
    summary: 'Get deletion status (mobile-friendly alias)',
    description: 'Same body as GET /users/me/account/deletion-status.',
  })
  @ApiResponse({ status: 200, description: 'Deletion status.' })
  @Get('me/account/status')
  @AllowDeletionScheduled()
  accountStatus(@Request() req: AuthedRequest) {
    return this.accountService.getDeletionStatus(req.user.id);
  }

  @ApiOperation({
    summary: 'Register or clear Expo push token',
    description:
      'Stores the Expo push token for the authenticated user so the backend can ' +
      'deliver push notifications. Send token: null to clear (e.g. on sign-out).',
  })
  @ApiResponse({ status: 200, description: 'Token updated.' })
  @ApiResponse({ status: 400, description: 'Validation error.' })
  // FIXAGE2 R5: sign-out clears this phone's push token first, so a client
  // the age gate refuses can still sign out. Only this and me/name are open.
  @AllowBeforeAgeConfirmed()
  @Patch('me/push-token')
  async updatePushToken(@Request() req: AuthedRequest, @Body() dto: UpdatePushTokenDto) {
    return this.usersService.updatePushToken(req.user.id, dto.token);
  }
}

// Best-effort extraction of remote IP + User-Agent. Mirrors the helper in
// admin.controller.ts; kept inline here to avoid an extra util module for
// two callers.
function auditContext(req: AuditableRequest): { ip: string | null; userAgent: string | null } {
  const xffRaw = req?.headers?.['x-forwarded-for'];
  const xff = Array.isArray(xffRaw) ? xffRaw[0] : xffRaw || '';
  const fwdIp = xff.split(',')[0]?.trim();
  const ip = fwdIp || req?.ip || req?.socket?.remoteAddress || null;
  const uaRaw = req?.headers?.['user-agent'];
  const userAgent = Array.isArray(uaRaw) ? (uaRaw[0] ?? null) : (uaRaw ?? null);
  return { ip: ip || null, userAgent: userAgent || null };
}
