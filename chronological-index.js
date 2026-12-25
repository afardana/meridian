// chronological-index.js — where a late entry belongs in an append-ordered list (leaf module).

/** Index right after the last item dated at or before `at`; items without a date are passed over. */
export function chronologicalIndex(list, at, dateOf) {
  const t = Date.parse(at);
  for (let i = list.length - 1; i >= 0; i--) {
    if (Date.parse(dateOf(list[i])) <= t) return i + 1;
  }
  return 0;
}
