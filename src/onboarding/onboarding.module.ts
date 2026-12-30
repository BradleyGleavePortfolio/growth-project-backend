import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkoutBuilderModule } from '../workout-builder/workout-builder.module';
import { CoachConsultationController, OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';

// PrismaService provided globally via PrismaModule. NotificationsModule: the phone
// notice of a flagged client (FLAG-PUSH-BE).
@Module({
  imports: [AuthModule, NotificationsModule, WorkoutBuilderModule],
  controllers: [OnboardingController, CoachConsultationController],
  providers: [OnboardingService],
  exports: [OnboardingService],
})
export class OnboardingModule {}
