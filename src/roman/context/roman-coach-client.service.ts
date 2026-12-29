/**
 * COACH-ROMAN-CLIENT-BE: what one coach turn may hold, decided by code before a prompt is built: the block of the one
 * client the coach means, today's answer with a line under it, or a question back without a model.
 */
import { Injectable, Logger } from '@nestjs/common';
import { AiEgressService } from '../../ai-egress/ai-egress.service';
import { AuditAction, AuditService } from '../../audit/audit.service';
import { ConsentService } from '../../consent/consent.service';
import { storedAboutOf, type StoredAbout } from '../../copilot/copilot-turn';
import { PrismaService } from '../../prisma.service';
import { SubCoachScopeService } from '../../sub-coach/sub-coach-scope.service';
import { romanErrorTag } from '../roman-error-tag';
import {
  findCoachClient,
  firstNameOf,
  notAllowedLine,
  notReadLine,
  type CoachClient,
} from './roman-coach-client';
import { readCoachClientBlock, type CoachClientBlock } from './roman-coach-client-block';

/** What code decided for one coach turn, before any prompt is built. */
export type CoachTurn =
  /** Nobody is named and nobody was the subject. */
  | { kind: 'none' }
  /** A question back, without a model and without spend. `about`: the clients it names. */
  | { kind: 'ask'; about: string[]; text: string }
  /** Today's turn; `line`, when there is one, goes under the reply and `about` onto it. */
  | { kind: 'held'; about?: string; line?: string }
  | { kind: 'client'; about: string; first: string; block: CoachClientBlock };

@Injectable()
export class RomanCoachClientService {
  private readonly logger = new Logger(RomanCoachClientService.name);

  constructor(
    readonly prisma: PrismaService,
    readonly egress: AiEgressService,
    private readonly scope: SubCoachScopeService,
    readonly consent: ConsentService,
    private readonly audit: AuditService,
  ) {}

  /**
   * `heldBack`: the client's AI help went between the check and the send, so nothing is read again. Nothing about a
   * client is read before their AI help is checked, and a failed read leaves the whole block out, never half of it.
   */
  async turnOf(
    coachId: string,
    sessionId: string,
    message: string,
    heldBack = false,
  ): Promise<CoachTurn> {
    let roster: CoachClient[];
    let before: StoredAbout | null;
    try {
      const [ids, last] = await Promise.all([
        this.scope.getAuthorizedClientIds(coachId),
        this.prisma.romanMessage.findFirst({
          where: { session_id: sessionId, user_id: coachId, role: 'roman' },
          orderBy: { created_at: 'desc' },
          select: { copilot: true },
        }),
      ]);
      before = storedAboutOf(last?.copilot);
      const select = { id: true, name: true };
      roster = await this.prisma.user.findMany({ where: { id: { in: ids } }, select });
    } catch (err) {
      this.logger.warn(`roman.coach_roster_failed: ${romanErrorTag(err)}`);
      return { kind: 'held' };
    }

    const about = before?.about;
    // A full name is that client, whoever was asked about. Else, after a question back, its own clients come first ("Kim").
    const everybody = findCoachClient(roster, message);
    const among = Array.isArray(about) ? roster.filter((c) => about.includes(c.id)) : [];
    const answer = findCoachClient(among, message, true);
    const full = everybody.kind === 'one' && everybody.full;
    const found = answer.kind === 'one' && !full ? answer : everybody;
    if (found.kind === 'unclear') {
      return { kind: 'ask', about: found.clients.map((c) => c.id), text: found.question };
    }
    const client = found.kind === 'one' ? found.client : roster.find((c) => c.id === about);
    if (!client) return { kind: 'none' };

    const first = firstNameOf(client.name);
    const allowed =
      !heldBack &&
      (await this.egress.consentedClients([client.id], 'base', 'coach')).has(client.id);
    if (!allowed) {
      return heldBack || found.kind === 'one'
        ? { kind: 'held', about: client.id, line: notAllowedLine(first) }
        : { kind: 'held' };
    }
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      actorId: coachId,
      actorRole: 'coach',
      targetUserId: client.id,
      targetType: 'user',
      targetId: client.id,
      tenantCoachId: coachId,
      metadata: { view: 'roman_chat' },
    });
    try {
      const block = await readCoachClientBlock(this, coachId, client.id, new Date());
      return { kind: 'client', about: client.id, first, block };
    } catch (err) {
      this.logger.warn(`roman.coach_client_read_failed: ${romanErrorTag(err)}`);
      return { kind: 'held', about: client.id, line: notReadLine(first) };
    }
  }
}
