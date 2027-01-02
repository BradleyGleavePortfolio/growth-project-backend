import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachOrOwnerGuard } from '../common/guards/coach-or-owner.guard';
import { NoActiveSubCoachGuard } from '../common/guards/no-active-sub-coach.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { SkipClientEntitlement } from '../common/decorators/skip-client-entitlement.decorator';
import { PrismaService } from '../prisma.service';
import { PackagesService } from './packages.service';
import { CreatePackageDto, UpdatePackageDto, WelcomePackageDto } from './packages.dto';
import { PackageValidationFilter } from './package-validation.filter';
import { PackageIdempotencyFilter } from './package-idempotency.filter';
import { TrialUsageService } from './trials/trial-usage.service';
import {
  isFreePackage,
  packageQuote,
  quoteEach,
  resumableAttempts,
} from '../checkout/checkout.service';
import {
  freeTrialPackage,
  houseJoinFrom,
  houseJoinToBuy,
} from '../checkout/plan-renewal/house-join';
import { ProfilePictureService } from '../profile-picture/profile-picture.service';

const packageUnavailable = () =>
  new NotFoundException({ error: 'PACKAGE_NOT_FOUND', message: 'Package not available' });

// Coach-facing CRUD for offers / packages. Coach owns their catalog and
// can list / create / update / archive their own rows. OWNER (platform
// admin) is allowed for support but is not currently scoped to a coach
// (the request must include coach_id in the path/query for owner reads).
//
// Public client-facing reads live in PublicPackagesController below — a
// client can list a coach's active offers without being authed as that
// coach.
//
// PR-6 adds: GET :id (owner detail incl. content_count), GET
// :id/subscribers (paginated), POST :id/publish + :id/unpublish.

@ApiTags('packages')
@Controller('v1/coach/packages')
@UseGuards(JwtAuthGuard, CoachOrOwnerGuard)
// S-FEE round 4 (C-629-2): a body the DTO rejects answers 400 PACKAGE_INVALID
// with the field and the next action, never a code-less validation array.
// B-675-1: a 422 IDEMPOTENCY_KEY_REUSED carries the `package_id` the key made.
@UseFilters(PackageValidationFilter, PackageIdempotencyFilter)
export class CoachPackagesController {
  constructor(private packages: PackagesService) {}

  // Coach lists their own offer catalog; scoped by req.user.id. Students must
  // never see this (it's the management view, not the browse view). Owner is
  // included for platform support and to mirror the class-level CoachOrOwnerGuard.
  @Roles('coach', 'owner')
  @Get()
  async list(@Request() req: AuthedRequest, @Query('include_archived') includeArchived?: string) {
    // Sub-coaches act on the head-coach's catalog (the package model
    // lives on the head coach id). Resolve before query.
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    const rows = await this.packages.listForCoach(coachId, {
      includeArchived: includeArchived === 'true' || includeArchived === '1',
    });
    return { packages: rows };
  }

  // PR-6 — owner detail read. Returns the package row + a content
  // count so the editor can render "N pieces of content attached".
  // Sub-coach-scoped via resolveEffectiveCoachId; IDOR-guarded by the
  // service's requireOwnedPackage (404 on cross-coach / unknown id).
  @Roles('coach', 'owner')
  @Get(':id')
  async detail(@Request() req: AuthedRequest, @Param('id') id: string) {
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    return this.packages.getOwnedDetail(coachId, id);
  }

  // PR-6 — paginated subscribers list (buyers / active purchases on
  // this package). Powers the "who's on this" view in the editor.
  // Hard 200/page cap (gate #23). IDOR + sub-coach-scoped: ownership
  // re-checked in the service against the effective coach id.
  // Money route: NoActiveSubCoachGuard, as on the other money routes.
  @Roles('coach', 'owner')
  @UseGuards(NoActiveSubCoachGuard)
  @Get(':id/subscribers')
  async subscribers(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    const limit = Math.min(parseInt(limitRaw ?? '50', 10) || 50, 200);
    const offset = Math.max(parseInt(offsetRaw ?? '0', 10) || 0, 0);
    return this.packages.listSubscribers(coachId, id, { limit, offset });
  }

  // Coach mints a new offer on their own catalog; mutation scoped to req.user.id.
  // Students cannot create packages — this is a seller-side write.
  // OR-112-16: an `Idempotency-Key` makes create idempotent per coach: a
  // retry with the same key and body returns the SAME package (header
  // `Idempotent-Replayed: true`), never a second one. The key is optional so
  // older clients keep working; every current mobile create path sends one.
  @Roles('coach', 'owner')
  @Post()
  async create(
    @Request() req: AuthedRequest,
    @Body() body: CreatePackageDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void },
  ) {
    const coachId = await this.packages.resolveSellingCoachId(req.user.id);
    const { pkg, replayed } = await this.packages.createIdempotent(
      coachId,
      {
        name: body.name,
        description: body.description,
        amount_cents: body.amount_cents,
        currency: body.currency,
        trial_days: body.trial_days,
        billing_type: body.billing_type as 'one_time' | 'recurring',
        interval: body.billing_interval as 'week' | 'month' | 'year' | null | undefined,
        interval_count: body.billing_interval_count,
        duration_periods: body.duration_periods,
        recurring_amount_cents: body.recurring_amount_cents,
        recurring_interval: body.recurring_interval as 'week' | 'month' | 'year' | null | undefined,
        recurring_interval_count: body.recurring_interval_count,
      },
      idempotencyKey,
      req.user.id,
    );
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    return pkg;
  }

  // Coach edits an offer on their own catalog; service re-checks ownership by
  // req.user.id. Students must never mutate seller-side rows.
  @Roles('coach', 'owner')
  @Patch(':id')
  async update(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: UpdatePackageDto,
  ) {
    const coachId =
      body.is_active === true
        ? await this.packages.resolveSellingCoachId(req.user.id)
        : await this.packages.resolveEffectiveCoachId(req.user.id);
    return this.packages.update(coachId, id, {
      name: body.name,
      description: body.description,
      amount_cents: body.amount_cents,
      currency: body.currency,
      billing_type: body.billing_type as 'one_time' | 'recurring' | undefined,
      interval: body.billing_interval as 'week' | 'month' | 'year' | null | undefined,
      interval_count: body.billing_interval_count,
      duration_periods: body.duration_periods,
      recurring_amount_cents: body.recurring_amount_cents,
      recurring_interval: body.recurring_interval as 'week' | 'month' | 'year' | null | undefined,
      recurring_interval_count: body.recurring_interval_count,
      trial_days: body.trial_days,
      is_active: body.is_active,
    });
  }

  // PR-6 — publish/unpublish lifecycle. Idempotent: calling either
  // twice is a no-op (returns the current row). 200 on both. Publish
  // re-validates pricing; unpublish takes the package off purchasable
  // surfaces WITHOUT affecting existing buyers' entitlements.
  @Roles('coach', 'owner')
  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  async publish(@Request() req: AuthedRequest, @Param('id') id: string) {
    const coachId = await this.packages.resolveSellingCoachId(req.user.id);
    return this.packages.publish(coachId, id);
  }

  @Roles('coach', 'owner')
  @Post(':id/unpublish')
  @HttpCode(HttpStatus.OK)
  async unpublish(@Request() req: AuthedRequest, @Param('id') id: string) {
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    return this.packages.unpublish(coachId, id);
  }

  // START-SELF: the free package given to everyone who joins without paying; off until the coach turns it on.
  @Roles('coach', 'owner')
  @Put(':id/welcome')
  async welcome(
    @Request() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: WelcomePackageDto,
  ) {
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    return this.packages.setWelcome(coachId, id, body.on);
  }

  // Coach archives an offer on their own catalog; service re-checks ownership by
  // req.user.id. Students must never archive a coach's offers.
  @Roles('coach', 'owner')
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async archive(@Request() req: AuthedRequest, @Param('id') id: string) {
    const coachId = await this.packages.resolveEffectiveCoachId(req.user.id);
    return this.packages.archive(coachId, id);
  }
}

// Client-side: GET /v1/clients/me/coach/packages — lists the active
// packages the *current* client's coach has on offer. Authed as a client
// (or any user with a coach assignment). No CoachOrOwnerGuard.
@ApiTags('packages')
@Controller('v1/clients/me/coach')
@UseGuards(JwtAuthGuard)
export class ClientPackagesController {
  // PROFILE-PICTURE-BE: always there in the app (ProfilePictureModule is global); without it: no pictures.
  @Optional() @Inject(ProfilePictureService) private readonly pictures?: ProfilePictureService;

  constructor(
    private packages: PackagesService,
    private prisma: PrismaService,
    // B-TRIALS (OR-113-2) — per-client trial eligibility on the buy-side reads.
    private trials: TrialUsageService,
  ) {}

  // GET /v1/clients/me/coach — returns the current client's coach profile.
  // Used by CoachIntroductionBanner on the client HomeScreen to display
  // the coach's name and avatar on day one.
  // 404 when the client has no coach assigned (expected — banner shows
  // the "waiting for coach" state instead).
  // Student-scoped: reads req.user.coach_id, which is the student→coach FK.
  // Coaches do not have coach_id set in the canonical hierarchy, so they have
  // no meaningful response here. Owner included for platform support.
  @Roles('student', 'owner')
  @Get()
  async coachProfile(@Request() req: AuthedRequest) {
    const coachId = req.user.coach_id;
    if (!coachId) {
      throw new NotFoundException({
        error: 'COACH_NOT_ASSIGNED',
        message: 'No coach assigned to this client',
      });
    }
    const coach = await this.prisma.user.findUnique({
      where: { id: coachId },
      select: { id: true, name: true },
    });
    if (!coach) {
      throw new NotFoundException({
        error: 'COACH_NOT_FOUND',
        message: 'Assigned coach not found',
      });
    }
    const pictures = await this.pictures?.linksFor(req.user.id, [coach.id]);
    return {
      id: coach.id,
      name: coach.name ?? 'Your coach',
      avatar_url: pictures?.get(coach.id) ?? null,
    };
  }

  // Student browses their assigned coach's active offer catalog (the buy-side
  // view). Scoped by req.user.coach_id. Returns empty list (not 404) when the
  // student has no coach yet — mobile renders a "no offers" state. Owner kept
  // for support; coaches do not consume this surface.
  // HOUSE-JOIN-BE — ?coach_id=<renewal.house_coach.id> lists TGP's house
  // coach's packages that charge at checkout (the door is a purchase; no $0
  // and no free trial, #166-6) while the house door is open for this client;
  // otherwise (also for the house coach's own clients, who use the plain
  // list) the purchase's non-leaking 404.
  @Roles('student', 'owner')
  @Get('packages')
  @SkipClientEntitlement()
  async list(@Request() req: AuthedRequest, @Query('coach_id') houseCoachId?: string) {
    if (houseCoachId && !(await houseJoinFrom(this.prisma, req.user.id, houseCoachId))) {
      throw packageUnavailable();
    }
    const coachId = houseCoachId || req.user.coach_id;
    if (!coachId) {
      // Returning an empty list rather than 404 — the mobile app expects
      // a list and renders "no offers yet" when empty.
      return { packages: [] };
    }
    const listed = await this.packages.listPublicForCoach(coachId, req.user.id);
    const rows = houseCoachId
      ? listed.filter((row) => !isFreePackage(row) && !freeTrialPackage(row))
      : listed;
    // B-TRIALS — each package carries trial_offer for THIS client, so the
    // sheet shows "7-day free trial, then $49 per month" only when the client
    // would really get it (one free trial per client per coach).
    const offers = await this.trials.offersForClient(req.user.id, rows);
    // BILLQUOTE — each package also carries the server's quote for THIS
    // client (due today, first later charge, trial end), from the same charge
    // rule the checkout sends to Stripe, so the app never adds money up.
    // FIX998 — an attempt the checkout would resume keeps its own dates.
    const now = new Date();
    const ids = rows.map((row) => row.id);
    const open = await resumableAttempts(this.prisma, req.user.id, ids, now);
    // CODE-PACKAGES-FOLLOWUP-BE — a row whose quote overflows a date (RangeError) is left out;
    // the rest still answer. Any other error fails the list (MONEY-FOLLOWUP-BE).
    const quoteOf = (row: (typeof rows)[number]) =>
      packageQuote(row, offers.get(row.id), now, open.get(row.id));
    return {
      packages: quoteEach(rows, quoteOf).map(({ row, quote }) => ({
        ...row,
        trial_offer: offers.get(row.id),
        quote,
      })),
    };
  }

  // Student fetches one of their assigned coach's offers for the purchase
  // sheet. The handler re-validates coach_id match + is_active + !archived +
  // published_at before returning. Owner kept for support; coaches do not
  // consume this. HOUSE-JOIN-BE: a house coach package that charges at
  // checkout (no free trial), while the house door is open for this client.
  @Roles('student', 'owner')
  @Get('packages/:id')
  @SkipClientEntitlement()
  async detail(@Request() req: AuthedRequest, @Param('id') id: string) {
    const coachId = req.user.coach_id;
    const row = await this.packages.getById(id, req.user.id);
    if (
      !row ||
      !row.is_active ||
      row.archived_at ||
      // PR-6 — DRAFT packages must not appear on the buy-side.
      !row.published_at ||
      (row.coach_id !== coachId &&
        (isFreePackage(row) || !(await houseJoinToBuy(this.prisma, req.user.id, row))))
    ) {
      throw packageUnavailable();
    }
    const offers = await this.trials.offersForClient(req.user.id, [row]);
    const offer = offers.get(row.id);
    const now = new Date();
    const open = await resumableAttempts(this.prisma, req.user.id, [row.id], now);
    return { ...row, trial_offer: offer, quote: packageQuote(row, offer, now, open.get(row.id)) };
  }
}
