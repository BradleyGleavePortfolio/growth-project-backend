import { Logger } from '@nestjs/common';
import type { ConnectModuleState } from './connect.module-state';
import type { StripeConnectApiService } from './stripe-connect-api.service';

// CONNECT-READY-RECHECK-BE (OR-DYN-9): Stripe was asked once, while the server
// started, whether Connect is usable. One slow answer then read as "off" for
// every coach and client until a restart. Now a money request that finds the
// gate not ready because that call failed asks again and uses the answer:
//   - at most one call per minute in this process, counted from the start of
//     the last one (the boot call included); requests that arrive during a
//     call share it;
//   - a call ends with the Stripe client's own limit, or one second later when
//     the answer itself hangs; an answer after that is ignored;
//   - it only turns the gate on, never off;
//   - ConnectModule arms it only after a failed Stripe call, never for a
//     missing or malformed key: that needs a restart.
export const CONNECT_READY_RECHECK_COOLDOWN_MS = 60_000;

const logger = new Logger('ConnectReadyRecheck');

/** The platform check, bounded. The boot check and every re-check are this one call. */
export async function checkPlatformEnabled(stripe: StripeConnectApiService): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Stripe Connect platform check failed')),
      stripe.requestTimeoutMs + 1_000,
    );
  });
  try {
    await Promise.race([stripe.assertPlatformEnabled(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Let money requests ask Stripe again after a failed call that started at `lastCallAt`. */
export function armReadyRecheck(
  state: ConnectModuleState,
  stripe: StripeConnectApiService,
  lastCallAt: number,
): void {
  let inFlight: Promise<void> | null = null;

  const recheck = async (): Promise<void> => {
    try {
      await checkPlatformEnabled(stripe);
      state.ready = true;
      state.reason = null;
      logger.log('Stripe Connect platform re-check passed; routes enabled.');
    } catch {
      // Still not ready: the caller answers today's 503 with the boot reason.
    } finally {
      inFlight = null;
    }
  };

  state.recheck = () => {
    if (inFlight) return inFlight;
    const now = Date.now();
    if (now - lastCallAt < CONNECT_READY_RECHECK_COOLDOWN_MS) return Promise.resolve();
    lastCallAt = now;
    inFlight = recheck();
    return inFlight;
  };
}

/** Is Connect usable now? Every request that needs the gate asks here. */
export async function isConnectReady(state: ConnectModuleState): Promise<boolean> {
  if (!state.ready) await state.recheck?.();
  return state.ready;
}
