import { Logger } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { WebSocket as WS } from 'ws';
import type { PrismaService } from '../prisma.service';

// The second step at sign-in (TWO-STEP-BE): six digits from a codes app, for a coach who switches it on. Supabase holds the
// step and checks the digits; User.second_step_on only says that this person is to be asked. Plain functions with one
// shared memory, because JwtAuthGuard is built once for each module that lists it.

/** The app sends `X-Second-Step: 1` at sign-in when it can ask for the six digits. */
const HEADER = 'x-second-step';
/** How long "the step is there" is kept for one person. "It is gone" and "no answer" are never kept. */
const KEEP_MS = 60_000;
const ASK_TIMEOUT_MS = 5_000;

const logger = new Logger('SecondStep');
const thereUntil = new Map<string, number>();
let admin: SupabaseClient | undefined;

/** The one switch. Off (unset): nobody is asked, and no app shows the row. */
export function secondStepEnabled(): boolean {
  return (process.env.SECOND_STEP_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function appAsksSecondStep(req: {
  headers?: Record<string, string | string[] | undefined>;
}): boolean {
  return req?.headers?.[HEADER] === '1';
}

/** Supabase writes `aal2` into the token of a session that passed the step. Anything else has not. */
export function passedSecondStep(claims: object | null | undefined): boolean {
  return !!claims && 'aal' in claims && claims.aal === 'aal2';
}

/** Asks Supabase now. null = no answer. A step that was begun and never checked does not count. */
export async function supabaseHasSecondStep(supabaseId: string): Promise<boolean | null> {
  thereUntil.delete(supabaseId);
  try {
    admin ??= createClient(
      process.env.SUPABASE_URL || '',
      process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      {
        auth: { persistSession: false, autoRefreshToken: false },
        realtime: { transport: WS as any },
        global: {
          fetch: (url, init) =>
            fetch(url, { ...init, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) }),
        },
      },
    );
    const { data, error } = await admin.auth.admin.mfa.listFactors({ userId: supabaseId });
    const factors: unknown = data?.factors ?? [];
    if (error || !data || !Array.isArray(factors)) {
      logger.warn(
        `second_step: no answer from the sign-in service (status=${error?.status ?? 'none'})`,
      );
      return null;
    }
    const there = factors.some((f: { status?: unknown } | null) => f?.status === 'verified');
    if (there) {
      if (thereUntil.size >= 1_000) thereUntil.clear();
      thereUntil.set(supabaseId, Date.now() + KEEP_MS);
    }
    return there;
  } catch (err) {
    logger.warn(
      `second_step: the sign-in service could not be asked (${err instanceof Error ? err.name : 'error'})`,
    );
    return null;
  }
}

/**
 * For a person with second_step_on whose token is of the first step only: must they still be asked? When Supabase no longer
 * has the step (a lost phone: it was removed there), the column is cleared and the person is in. No answer: still asked.
 */
export async function secondStepStillThere(
  prisma: Pick<PrismaService, 'user'>,
  user: { id: string; supabase_id: string; second_step_on: boolean },
): Promise<boolean> {
  if ((thereUntil.get(user.supabase_id) ?? 0) > Date.now()) return true;
  if ((await supabaseHasSecondStep(user.supabase_id)) !== false) return true;
  await prisma.user.updateMany({
    where: { id: user.id, second_step_on: true },
    data: { second_step_on: false },
  });
  user.second_step_on = false;
  logger.log(`second_step: gone at the sign-in service, cleared for user=${user.id}`);
  return false;
}

export function resetSecondStepForTests(): void {
  thereUntil.clear();
  admin = undefined;
}
