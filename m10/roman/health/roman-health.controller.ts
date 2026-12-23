import { Controller, Get, Header, HttpStatus, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { RomanModelHealthService } from './roman-model-health.service';

/**
 * GET /health/roman (ROMAN-HEALTH-BE, owner list item 48): can Roman answer?
 *
 * Public like /health/deep: an uptime monitor carries no sign-in. Not behind
 * RomanFeatureGuard, so it answers while Roman is off. It only reads the last
 * boot or 15-minute probe (RomanModelHealthService): a GET never reaches the
 * model, so calling it costs nothing.
 *
 * 200 while Roman is off, starting or ready. 503 only while Roman is on and
 * the last probe failed or there is no model key. The body carries no error
 * text.
 */
@ApiExcludeController()
@Public()
@Controller('health')
export class RomanHealthController {
  constructor(private readonly health: RomanModelHealthService) {}

  @Get('roman')
  @Header('Cache-Control', 'no-store')
  roman(@Res({ passthrough: true }) res: Response) {
    const snap = this.health.snapshot();
    const ok = !(snap.enabled && (snap.status === 'down' || snap.status === 'unconfigured'));
    if (!ok) res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return {
      ok,
      status: snap.status,
      enabled: snap.enabled,
      model: snap.model,
      probed_at: snap.probedAt ? snap.probedAt.toISOString() : null,
      timestamp: new Date().toISOString(),
    };
  }
}
