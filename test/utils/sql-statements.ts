/**
 * MIGRATION-SPLIT-BE, first commit: the reader test/rls/timed-sets-unit-migration-rls.spec.ts uses
 * today, moved here as written (strip "--" to the end of the line, split on every ";"), so
 * test/utils/sql-statements.spec.ts runs against it and shows where it cuts a statement.
 */
export function sqlStatements(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s);
}
