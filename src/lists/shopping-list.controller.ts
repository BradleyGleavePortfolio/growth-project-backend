import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import type { RecipeViewer } from '../recipes/recipe-access';
import { ShoppingListChangeDto } from './shopping-list.dto';
import { ShoppingListService } from './shopping-list.service';

const viewerOf = ({ user }: AuthedRequest): RecipeViewer => ({
  id: user.id,
  role: user.role,
  coach_id: user.coach_id,
});

/**
 * SHOP-V1-BE-1: the one shopping list, beside /lists/grocery and /lists/shopping, which stay as they are for the phones
 * that read them. Every route is about the caller alone: no one, a coach included, can name another person's list.
 */
@ApiTags('lists')
@Controller('me/shopping-list')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student')
export class ShoppingListController {
  constructor(private readonly shoppingList: ShoppingListService) {}

  /** GET /me/shopping-list?date=2027-01-28: the phone's own day, at most one day from the server's. */
  @Get()
  list(@Request() req: AuthedRequest, @Query('date') date?: string) {
    return this.shoppingList.list(viewerOf(req), date);
  }

  /** PATCH /me/shopping-list: ticks, "Take off", "Clear checked" and their Undo, for any ids of the list at once. */
  @Patch()
  change(@Request() req: AuthedRequest, @Body() body: ShoppingListChangeDto) {
    return this.shoppingList.change(viewerOf(req), body);
  }

  /** PUT /me/shopping-list/recipes/:id: the food of a recipe the caller chose; it is on the list once. */
  @Put('recipes/:id')
  putRecipe(@Request() req: AuthedRequest, @Param('id') id: string) {
    return this.shoppingList.putRecipe(viewerOf(req), id);
  }
}
