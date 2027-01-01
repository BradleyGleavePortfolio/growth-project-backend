import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  NotFoundException,
  Request,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { chainIndex, chainMenuFiles } from './chain-menus';
import { FoodService } from './food.service';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { OpenToCoachlessClient } from '../common/decorators/open-to-coachless-client.decorator';
import { CreateFoodDto } from './food.dto';

/** The most characters of a search text: a brand, a food and a size are far shorter. */
export const SEARCH_TEXT_MAX = 200;
/** The search text as the service takes it: one text. None lists the foods that stand there before anything is typed. */
function searchText(q: unknown): string {
  if (q === undefined) return '';
  if (typeof q === 'string' && q.length <= SEARCH_TEXT_MAX) return q;
  throw new BadRequestException(
    `The search text must be one text of at most ${SEARCH_TEXT_MAX} characters.`,
  );
}

@ApiTags('food')
@Controller('foods')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student')
// Owner 10-08 23:5x ("No reason to ever lock a client from basic functions"):
// food search, barcode and manual entry are basic self logging, reachable
// during a Day-10 dunning lock like /log/food. No package guard here either.
@OpenToCoachlessClient()
export class FoodController {
  constructor(private foodService: FoodService) {}

  // UX-FOOD-PRIV-124: every read passes the caller, who sees the shared
  // catalog and their own custom foods only.
  @Get('search')
  async search(
    @Request() req: AuthedRequest,
    @Query('q') q?: unknown,
    @Query('limit') limit?: string,
  ) {
    return this.foodService.search(searchText(q), limit ? parseInt(limit, 10) : 50, req.user.id);
  }

  /**
   * GET /foods/barcode/:upc
   *
   * Look up a food item by UPC/barcode via OpenFoodFacts API.
   * Results are cached as FoodItem rows for instant future hits.
   * Maps the OpenFoodFacts product to the app's food schema.
   */
  @Get('barcode/:upc')
  async getByBarcode(@Request() req: AuthedRequest, @Param('upc') upc: string) {
    try {
      // upsertFromOpenFoodFacts is private — expose via a new public method.
      const id = await this.foodService.lookupByBarcode(upc, req.user.id);
      return this.foodService.getById(id, req.user.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Product not found';
      if (msg.includes('not found') || msg.includes('fetch failed')) {
        throw new NotFoundException(`Barcode ${upc} not found in OpenFoodFacts`);
      }
      throw err;
    }
  }

  /** The chains a client can build a meal from, with the version of each menu. Before ':id', which takes any word. */
  @Get('chains')
  chains() {
    return chainIndex();
  }

  /** One whole menu: the steps, the parts with the chain's own numbers and the rules (chain-menus.ts). */
  @Get('chains/:key')
  chain(@Param('key') key: string) {
    const menu = chainMenuFiles().get(key);
    if (!menu) throw new NotFoundException({ error: 'not_found', code: 'foods.chains.unknown' });
    return menu;
  }

  @Get(':id')
  async getById(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.foodService.getById(id, req.user.id);
  }

  // Gated to coach + owner + student. Coaches/owners create one-off custom foods
  // for client meal plans; students need this for their offline food-log queue
  // (the flush path calls POST /foods to materialise a FoodItem before logging
  // it). Throttled per-user to keep the typo-bots out. See QA P0-F2.
  @Post()
  @UseGuards(RolesGuard)
  @Roles('coach', 'owner', 'student')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async create(@Request() req: AuthedRequest, @Body() body: CreateFoodDto) {
    return this.foodService.create(body, req.user.id);
  }
}
