/**
 * PLAN-DAYS-TELL-BE: the name of a coach's program as a client reads it. Duplicate calls the coach's copy "... (copy)"
 * (ProgramLibraryService.duplicateProgram); that is the coach's working name, so it ends where a client gets the
 * program. A name that is nothing else stays as it is.
 */
export function nameForClient(name: string): string {
  const own = name.replace(/(?: \(copy\))+$/, '');
  return own.trim() ? own : name;
}
