import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { resolveChallengesFlag } from './community-challenges-flag.guard';
import { CommunityChallengesRepository } from './community-challenges.repository';

// A backlog (the first run ever, or after a long stop) drains over the next minutes.
const TICK_BATCH_SIZE = 250;

/**
 * CHALLENGE-LIFE-BE: closes a challenge on its last day, as community-events.scheduler.ts moves an event: once a
 * minute, one statement that claims what it closes (closeDue), so two servers never close the same one.
 * FEATURE_COMMUNITY_CHALLENGES off freezes it, as it freezes every write. A challenge is over at `ends_at` for
 * everyone already (community-challenge-life.ts); this writes it down.
 */
@Injectable()
export class CommunityChallengesScheduler {
  private readonly logger = new Logger(CommunityChallengesScheduler.name);
  private running = false;

  constructor(private readonly repo: CommunityChallengesRepository) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'community-challenges-close' })
  async tick(): Promise<void> {
    if (process.env.NODE_ENV === 'test' || this.running) return;
    this.running = true;
    try {
      const closed = await this.runOnce();
      if (closed > 0) this.logger.log(`community-challenges closed: ${closed}`);
    } catch (err) {
      const why = err instanceof Error ? err.message : 'unknown';
      this.logger.error(`community-challenges tick crashed: ${why}`);
    } finally {
      this.running = false;
    }
  }

  /** For tests and ops: one tick at `now`. Answers how many challenges it closed. */
  async runOnce(now = new Date()): Promise<number> {
    if (!resolveChallengesFlag()) return 0;
    return (await this.repo.closeDue(now, TICK_BATCH_SIZE)).length;
  }
}
