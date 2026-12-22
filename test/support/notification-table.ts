/**
 * An in-memory Notification table for webhook specs that mock
 * NotificationsService. Its rows are what the mocked createNotification was
 * asked to write: production writes the row with the service's own client,
 * outside the webhook transaction, so a rolled-back delivery never removes one.
 *
 * findFirst understands the filters the payout alert check sends: plain
 * fields, AND, and a payload JSON path with equals. Any other filter shape
 * throws, so a spec never passes on a filter this table ignored.
 */
type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

function rowMatches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Where[]).every((w) => rowMatches(row, w));
    if (key === 'payload') {
      const { path, equals, ...rest } = cond as { path: string[]; equals: unknown };
      if (!Array.isArray(path) || Object.keys(rest).length > 0) {
        throw new Error(`notification-table: unsupported payload filter ${JSON.stringify(cond)}`);
      }
      const value = path.reduce<unknown>((v, k) => (v as Row | null | undefined)?.[k], row.payload);
      return value === equals;
    }
    if (cond !== null && typeof cond === 'object') {
      throw new Error(`notification-table: unsupported filter on ${key}`);
    }
    return row[key] === cond;
  });
}

export function notificationTableFrom(createNotification: jest.Mock) {
  const rows = () => createNotification.mock.calls.map(([input]) => input as Row);
  return {
    findFirst: jest.fn(async ({ where }: { where: Where }) => {
      const hit = rows().find((r) => rowMatches(r, where));
      return hit ? { ...hit } : null;
    }),
  };
}
