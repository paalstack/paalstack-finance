/**
 * Today as YYYY-MM-DD in the user's own day.
 *
 * `new Date().toISOString().slice(0, 10)` is UTC, which is wrong for the five and
 * a half hours after midnight IST: a transaction recorded at 02:00 local would be
 * dated yesterday. This product is Indian-first, so the check names the zone
 * explicitly rather than trusting the server clock, which on Vercel is UTC.
 *
 * Lives here rather than in `lib/mcp/write-tools.ts`, where it started, because
 * the voice path needs the same answer and importing it from the MCP write stack
 * would drag the ledger write machinery into a route that only wants a date.
 */
export const todayInIndia = (now = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
