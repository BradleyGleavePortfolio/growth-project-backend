import { Module } from '@nestjs/common';
import { ListsController } from './lists.controller';
import { ListsService } from './lists.service';
import { ShoppingListController } from './shopping-list.controller';
import { ShoppingListService } from './shopping-list.service';
import { AuthModule } from '../auth/auth.module';

// PrismaService provided globally via PrismaModule.
@Module({
  imports: [AuthModule],
  controllers: [ListsController, ShoppingListController],
  providers: [ListsService, ShoppingListService],
})
export class ListsModule {}
