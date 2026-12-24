/** Pure helpers for mapping DSH owner currency to Host route parameters. */

/** Extract the turn number string from a DSH TurnLocation / owner prop. */
export function turnIdOf(turn: unknown): string | null {
  if (turn === null || turn === undefined) return null;
  if (typeof turn === 'number' && Number.isFinite(turn)) return String(Math.trunc(turn));
  if (typeof turn === 'string' && turn.trim().length > 0) return turn.trim();
  if (typeof turn === 'object') {
    const inner = (turn as { turn?: unknown }).turn;
    if (typeof inner === 'number' && Number.isFinite(inner)) return String(Math.trunc(inner));
    if (typeof inner === 'string' && inner.trim().length > 0) return inner.trim();
    if (inner !== null && typeof inner === 'object') {
      const nested = (inner as { turn?: unknown }).turn;
      if (typeof nested === 'number' && Number.isFinite(nested)) return String(Math.trunc(nested));
    }
  }
  return null;
}
