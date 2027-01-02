import type { AuthedRequest } from '../src/auth/auth-request';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { OnboardingController } from '../src/onboarding/onboarding.controller';
import type { OnboardingService } from '../src/onboarding/onboarding.service';

// OK-KEPT: POST /me/onboarding/physician-ok is the client's own word, for the own account and nobody else's.
describe('POST /me/onboarding/physician-ok', () => {
  it('is for a signed-in client, and speaks for the account that is signed in', async () => {
    expect(Reflect.getMetadata('__guards__', OnboardingController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
    ]);
    expect(Reflect.getMetadata('roles', OnboardingController)).toEqual(['student']);
    expect(Reflect.getMetadata('path', OnboardingController.prototype.physicianOk)).toBe(
      'physician-ok',
    );

    const sayPhysicianOk = jest.fn(async () => ({ physician_ok_at: null }));
    const service: Partial<OnboardingService> = { sayPhysicianOk };
    const controller = new OnboardingController(service as OnboardingService);
    const request: Partial<AuthedRequest> = {
      user: { id: 'client-1', role: 'student' } as AuthedRequest['user'],
    };
    await controller.physicianOk(request as AuthedRequest);
    expect(sayPhysicianOk).toHaveBeenCalledWith('client-1');
  });
});
