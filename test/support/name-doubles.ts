/**
 * What the suites about a person with no name share (name-source-readers-be, name-coach-words-be): one
 * person, and a Prisma double that hands a service only the columns it selects.
 */
export const stub = <T>(v: unknown): T => v as T;
export const AT = new Date('2026-12-20T12:00:00Z');
export type Call = (...args: unknown[]) => unknown;

/** The columns of `row` a Prisma `select` asks for; the whole row without one. */
function selected(row: unknown, select: unknown): unknown {
  if (Array.isArray(row)) return row.map((r) => selected(r, select));
  if (!row || !select || typeof row !== 'object' || row instanceof Date) return row;
  const from = new Map(Object.entries(row));
  return Object.fromEntries(
    Object.entries(select)
      .filter(([key, wanted]) => wanted && from.has(key))
      .map(([key, wanted]) => [key, selected(from.get(key), wanted.select)]),
  );
}

/** The row with each relation an `include` names cut to the columns that asks for. */
function included(row: unknown, include: object): unknown {
  if (Array.isArray(row)) return row.map((r) => included(r, include));
  if (!row || typeof row !== 'object') return row;
  const from = new Map(Object.entries(row));
  const relations = Object.entries(include).filter(([key]) => from.has(key));
  return {
    ...row,
    ...Object.fromEntries(relations.map(([key, r]) => [key, selected(from.get(key), r.select)])),
  };
}

/**
 * A Prisma double: the reads named here answer as given (only the columns selected), any other
 * finds nothing. `raw` answers $queryRaw.
 */
export function db(given: Record<string, Record<string, Call>>, raw: Call = () => []): unknown {
  const none =
    (method: string): Call =>
    async () =>
      /^(findMany|groupBy)$/.test(method) ? [] : method === 'count' ? 0 : null;
  const reading =
    (read: Call): Call =>
    async (...args) => {
      const [q] = args as Array<{ select?: unknown; include?: object } | undefined>;
      const row = await read(...args);
      return q?.include ? included(row, q.include) : selected(row, q?.select);
    };
  return new Proxy(given, {
    get: (_t, model: string) =>
      model === '$queryRaw'
        ? async (...args: unknown[]) => raw(...args)
        : new Proxy(given[model] ?? {}, {
            get: (m, k: string) => (m[k] ? reading(m[k]) : none(k)),
          }),
  });
}

/** Builds a service with only the dependencies its case reads. */
export function make<T>(Service: new (...args: never[]) => T, ...deps: unknown[]): T {
  return new Service(...(deps as never[]));
}

export const EMAIL = 'jo.smith@example.com';
export const person = (name: string, over: object = {}) => ({
  ...{ id: 'cl1', name, email: EMAIL, role: 'student', coach_id: 'co1', archived_at: null },
  ...over,
});
/** Every user read answers with this one person. */
export const users = (row: object) => ({
  user: { findUnique: async () => row, findFirst: async () => row, findMany: async () => [row] },
});
export const pick = <T, K extends keyof T>(rows: T[], key: K): Array<T[K]> =>
  rows.map((r) => r[key]);
