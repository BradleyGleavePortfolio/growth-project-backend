import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { CopilotService } from '../../src/copilot/copilot.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
it('LO: the running app hands Send the one notices service with a queue behind it', async () => {
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const copilot = app.get(CopilotService, { strict: false });
  const given = Reflect.get(copilot, 'notifications');
  expect(given).toBeInstanceOf(NotificationsService);
  expect(given).toBe(app.get(NotificationsService, { strict: false }));
  expect(Reflect.get(given, 'pushDelivery')?.constructor?.name).toBe('PushDeliveryService');
  await app.close();
}, 90_000);
