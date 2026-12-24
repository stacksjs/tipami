/**
 * One line of the production `.env`.
 *
 * Two parsers read that file: Bun, and the one the deploy uses. Both cut an
 * unquoted value at a `#`. They disagree inside quotes: Bun expands a `$` even
 * in single quotes, and does not undo `\\` or `\"` in double ones. So each value
 * gets the quotes that both read back as it was typed.
 */
export function envLine(name: string, value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error(`${name} must be a single line.`)
  if (/^[\w@%+=:,./-]*$/.test(value))
    return `${name}=${value}`
  if (!/['$]/.test(value))
    return `${name}='${value}'`
  if (!/["\\]/.test(value))
    return `${name}="${value.replaceAll('$', '\\$')}"`
  throw new Error(`${name} mixes characters no quoting keeps intact: use one without $ and ' or without " and \\.`)
}
