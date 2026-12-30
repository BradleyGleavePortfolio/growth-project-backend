/**
 * ACCOUNT-DATA-BE: a notification that names another person carries that person's id, so the deletion of
 * their account can find it (src/account-deletion/others-notifications.ts). The words do not change.
 */
import { BookingEmitter } from '../src/notifications/emitters/booking.emitter';
import { MessageReceivedEmitter } from '../src/notifications/emitters/message-received.emitter';

function stub<T>(value: unknown): T {
  return value as T;
}

function sink() {
  const rows: Array<{ body: string; payload: Record<string, unknown> }> = [];
  const service = {
    createNotification: async (row: (typeof rows)[number]) => (rows.push(row), { id: 'n1' }),
    sendPush: async () => null,
    getPreferences: async () => ({}),
  };
  return { rows, service: stub<never>(service) };
}

describe('a notification names its person by id', () => {
  it('a message notice carries the sender', async () => {
    const { rows, service } = sink();
    await new MessageReceivedEmitter(service).emit('client-1', {
      senderName: 'Kim',
      threadId: 'client-1',
      senderId: 'coach-1',
    });
    expect(rows[0].body).toBe('New message from Kim');
    expect(rows[0].payload).toEqual({
      senderName: 'Kim',
      threadId: 'client-1',
      senderId: 'coach-1',
    });
  });

  it('every booking notice carries the other party', async () => {
    const { rows, service } = sink();
    const prisma = stub<never>({
      coachingSession: { findUnique: async () => null },
      user: { findUnique: async () => null },
    });
    const emitter = new BookingEmitter(service, prisma);
    const at = new Date('2026-11-20T09:00:00Z');
    const base = { sessionId: 's1', scheduledAt: at, otherUserId: 'other-1' };
    const toClient = { ...base, clientUserId: 'me', coachDisplayName: 'Kim' };
    const toCoach = { ...base, coachUserId: 'me', clientDisplayName: 'Dana' };
    const toEither = { ...base, recipientUserId: 'me' };
    const move = { oldScheduledAt: at, newScheduledAt: at };
    await emitter.emitRequested({ ...toCoach, requestedAt: at, notes: null });
    await emitter.emitBooked(toCoach);
    await emitter.emitConfirmed(toClient);
    await emitter.emitDeclined({ ...toClient, requestedAt: at, declineReason: null });
    await emitter.emitCancelled({
      ...toEither,
      cancellingPartyDisplayName: 'Kim',
      cancelReason: null,
    });
    await emitter.emitRescheduled({ ...toEither, ...move, reschedulerDisplayName: 'Kim' });
    await emitter.emitMoveRequested({ ...toCoach, ...move });
    await emitter.emitReminder24h({ ...toEither, otherPartyDisplayName: 'Kim' });
    await emitter.emitReminder1h({ ...toEither, otherPartyDisplayName: 'Kim' });
    await emitter.emitLinkNeeded(toCoach);
    await emitter.emitLinkReady(toClient);
    await emitter.emitRequestExpired({
      ...toEither,
      recipientRole: 'coach',
      otherPartyDisplayName: 'Dana',
    });
    expect(rows.map((r) => r.payload.otherUserId)).toEqual(Array(12).fill('other-1'));
  });
});
