/**
 * ONE-POOL: how many payment events may have their transaction open at once in this process.
 *
 * While its transaction is open an event also reads and writes outside it (a lookup, a nested
 * transaction): up to three connections in all. The whole app shares one pool of ten
 * (docs/database-pool.md), so three events can always finish and somebody else still gets a place;
 * without a limit ten events at once each wait for a connection the others hold.
 */
export const WEBHOOK_TRANSACTIONS_AT_ONCE = 3;

/** First come, first served. `enter` resolves with the call that gives the turn back. */
export class WebhookTurns {
  private free = WEBHOOK_TRANSACTIONS_AT_ONCE;
  private readonly waiting: Array<() => void> = [];

  async enter(): Promise<() => void> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((go) => this.waiting.push(go));
    return () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    };
  }
}
