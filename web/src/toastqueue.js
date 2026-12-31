// Which toasts are on screen (toast.jsx). Plain JavaScript, no React, so a test
// can hold it to its rules:
//   - at most `max` show; the rest wait their turn, oldest first, and a
//     waiting toast's timer hasn't started (its Toast isn't mounted yet);
//   - to make room for a new one, the oldest plain or undo toasts go, never a
//     commit still waiting to run: dropping one would run it early, before its
//     Undo had its few seconds. With only commits ahead of it, a new toast
//     waits for one of them to leave.
export const MAX_SHOWN = 3;

/** The list (oldest first, shown and waiting) with `toast` added. */
export function withNewToast(list, toast, isPending, max = MAX_SHOWN) {
  const next = [...list, toast];
  let over = next.length - max;
  return next.filter((t) => {
    if (over > 0 && t.id !== toast.id && !isPending(t.id)) { over -= 1; return false; }
    return true;
  });
}

/** The ones on screen: the first `max`. */
export const onScreen = (list, max = MAX_SHOWN) => list.slice(0, max);
