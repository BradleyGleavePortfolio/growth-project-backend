/**
 * ONE-POOL: how many payment events may have their transaction open at once in this process.
 *
 * While its transaction is open an event also reads and writes outside it (a lookup, a nested
 * transaction): up to three connections in all. The whole app shares one pool of ten
 * (docs/database-pool.md), so three events can always finish and somebody else still gets a place;
 * without a limit ten events at once each wait for a connection the others hold.
 */
export const WEBHOOK_TRANSACTIONS_AT_ONCE = 3;

/**
 * A turn goes back by itself after this long. By then the transaction is closed in any case: it
 * waits at most 2 s for its connection and stays open at most 5 s (Prisma's own limits). What may
 * still run is a call to somebody else, a mail service that does not answer, and no payment waits
 * for that.
 */
export const TURN_LIMIT_MS = 7_500;

/** First come, first served. `enter` resolves with the call that gives the turn back, once. */
export class WebhookTurns {
  private free = WEBHOOK_TRANSACTIONS_AT_ONCE;
  private readonly waiting: Array<() => void> = [];

  async enter(): Promise<() => void> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((go) => this.waiting.push(go));
    let held = true;
    const leave = () => {
      if (!held) return;
      held = false;
      clearTimeout(limit);
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    };
    const limit = setTimeout(leave, TURN_LIMIT_MS);
    return leave;
  }
}

/** The one counter of this process: payment events and the account setup after a web purchase. */
export const webhookTurns = new WebhookTurns();
