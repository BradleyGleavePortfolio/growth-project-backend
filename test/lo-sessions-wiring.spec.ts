/** LO seat: loaded the way the server loads, the deletion really gets the one session lifecycle of the scheduling module. */
import { AppModule } from '../src/app.module';
import { AccountDeletionModule } from '../src/account-deletion/account-deletion.module';
import { AccountDeletionService } from '../src/account-deletion/account-deletion.service';
import { SchedulingModule } from '../src/scheduling/scheduling.module';
import { SchedulingSessionLifecycleService } from '../src/scheduling/scheduling-session-lifecycle.service';

it('whole app loaded first: no cycle leaves the parameter or the import empty', () => {
  expect(AppModule).toBeDefined();
  const params = Reflect.getMetadata('design:paramtypes', AccountDeletionService);
  expect(params).toHaveLength(9);
  expect(params[8]).toBe(SchedulingSessionLifecycleService);
  expect(params.every((p: unknown) => p !== undefined && p !== Object)).toBe(true);
  expect(Reflect.getMetadata('imports', AccountDeletionModule).every(Boolean)).toBe(true);
  expect(Reflect.getMetadata('imports', AccountDeletionModule)).toContain(SchedulingModule);
  expect(Reflect.getMetadata('exports', SchedulingModule)).toContain(SchedulingSessionLifecycleService);
});
