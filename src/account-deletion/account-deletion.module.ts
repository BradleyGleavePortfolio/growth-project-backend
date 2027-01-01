import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { AccountDeletionController } from './account-deletion.controller';
import { DeletionReceiptController } from './deletion-receipt.controller';
import { AccountDeletionService } from './account-deletion.service';
import { AppleTokenRevocationService } from './apple-token-revocation.service';
import { AccountDeletionStorageService } from './account-deletion.storage';
import { AccountDeletionBillingService } from './account-deletion.billing';
import { AccountDeletionVendorsService } from './account-deletion.vendors';
import { StripeApiService } from '../billing/stripe-api.service';
import { StripeConnectApiService } from '../connect/stripe-connect-api.service';
import { SchedulingModule } from '../scheduling/scheduling.module';

// PrismaService is provided globally via PrismaModule — no need to import here.
// AuditService is provided globally via AuditModule (see app.module.ts).
// AuthModule is imported so JwtAuthGuard can resolve its JwksVerifierService
// dependency within this module context. MuxService comes from the global
// VideoModule; StripeApiService is a stateless REST client provided here.

@Module({
  // SchedulingModule: a deleted account's sessions ahead are cancelled.
  imports: [ConfigModule, AuthModule, SchedulingModule],
  controllers: [AccountDeletionController, DeletionReceiptController],
  providers: [
    AccountDeletionService,
    AppleTokenRevocationService,
    AccountDeletionStorageService,
    AccountDeletionBillingService,
    AccountDeletionVendorsService,
    StripeApiService,
    // Sol B-679-7 — stateless REST client; finds unbound checkout subscriptions
    // and deletes the person's Stripe customers.
    StripeConnectApiService,
  ],
  exports: [AccountDeletionService],
})
export class AccountDeletionModule {}
