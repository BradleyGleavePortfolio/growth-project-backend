import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { CheckoutService } from '../src/checkout/checkout.service';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { ConnectService } from '../src/connect/connect.service';
import { CoachCodeToolsService } from '../src/invite-codes/coach-code-tools.service';
import { InviteCodesController } from '../src/invite-codes/invite-codes.controller';
import { PrismaService } from '../src/prisma.service';

it('the whole app starts, and link, codes, Get paid and the sale hold ONE connect service', async () => {
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const get = (t: never) => app.get(t, { strict: false }) as object;
  const connect = get(ConnectService as never);
  expect(connect).toBeInstanceOf(ConnectService);
  for (const t of [InviteCodesController, CoachCodeToolsService, CoachConnectService, CheckoutService])
    expect([t.name, Reflect.get(get(t as never), 'connect') === connect]).toEqual([t.name, true]);
  expect(Reflect.get(get(InviteCodesController as never), 'prisma')).toBe(get(PrismaService as never));
  await app.close();
}, 120_000);
