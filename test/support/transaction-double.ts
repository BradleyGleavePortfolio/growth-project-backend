/**
 * FIX-1343-1: the brand list is read inside a short transaction with its own time limit, so a Prisma double of a food
 * search needs `$transaction`. It runs the callback on the same double, whose limit statement does nothing.
 */
export function withTransaction<T extends { $queryRaw: unknown }>(db: T) {
  const tx = { $queryRaw: db.$queryRaw, $executeRawUnsafe: async () => 0 };
  return { ...db, $transaction: async (run: (tx: unknown) => unknown) => run(tx) };
}
