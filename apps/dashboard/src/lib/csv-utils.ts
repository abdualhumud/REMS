/**
 * Safe CSV cell: quotes the value and neutralises spreadsheet formula injection
 * (cells starting with = + - @ TAB CR are executed by Excel/Sheets). Numbers stay numeric.
 */
export function csvCell(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}
