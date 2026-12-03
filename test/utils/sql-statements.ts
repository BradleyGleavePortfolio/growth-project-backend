/**
 * MIGRATION-SPLIT-BE: split a Postgres script into the statements Prisma's $executeRawUnsafe runs
 * one at a time (it takes one statement per call), as Postgres itself reads the script.
 *
 * Cuts only on a top-level ";". Never inside a dollar-quoted body ($$ ... $$ or $tag$ ... $tag$,
 * closed only by the same tag; a "$" right after an identifier character is part of the identifier
 * and $1 is a parameter, as in Postgres), a single-quoted string ('' escapes; E'' strings also take
 * backslash escapes), a double-quoted identifier ("" escapes), a "--" line comment or a block
 * comment (nested, as Postgres nests them). Top-level comments are dropped, as the old reader did;
 * a comment inside a dollar-quoted body is part of the body and stays. Each statement is trimmed and
 * empty ones are left out. Unterminated input throws instead of guessing where a statement ends.
 */
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

export function sqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  const fail = (what: string): never => {
    throw new Error(
      `sqlStatements: unterminated ${what} at line ${sql.slice(0, i).split('\n').length}`,
    );
  };
  // Index just past the closing quote of the string or identifier that opens at i.
  const quoted = (q: string, backslash: boolean): number => {
    for (let j = i + 1; j < sql.length; j++) {
      if (backslash && sql[j] === '\\') j++;
      else if (sql[j] === q && sql[j + 1] === q) j++;
      else if (sql[j] === q) return j + 1;
    }
    return fail(q === "'" ? 'string' : 'quoted identifier');
  };
  while (i < sql.length) {
    const c = sql[i];
    const prev = i > 0 ? sql[i - 1] : ' ';
    let end = -1;
    if (c === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 0;
      let j = i;
      do {
        if (j >= sql.length) fail('block comment');
        const step = sql.startsWith('/*', j) ? 1 : sql.startsWith('*/', j) ? -1 : 0;
        depth += step;
        j += step === 0 ? 1 : 2;
      } while (depth > 0);
      cur += ' ';
      i = j;
      continue;
    }
    if (c === "'") end = quoted("'", /[eE]/.test(prev) && !IDENT_CHAR.test(sql[i - 2] ?? ' '));
    else if (c === '"') end = quoted('"', false);
    else if (c === '$' && !IDENT_CHAR.test(prev)) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(sql)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        end = close === -1 ? fail(`dollar-quoted body ${tag}`) : close + tag.length;
      }
    }
    if (end === -1) end = i + 1;
    cur += sql.slice(i, end);
    i = end;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
