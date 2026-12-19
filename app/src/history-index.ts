// Positions of the app's history entries (`capsulaIdx` in `history.state`), so a refused back or forward returns with
// `history.go` and keeps the entries ahead instead of pushing over them. Plain logic (no DOM) so the tests run it.

export interface HistoryLike {
  readonly state: unknown;
  pushState(state: unknown, unused: string, url?: string): void;
  replaceState(state: unknown, unused: string, url?: string): void;
  go(delta: number): void;
}

export const IDX = 'capsulaIdx';

export const entryIdx = (st: unknown): number | undefined => {
  const v = st && typeof st === 'object' ? (st as Record<string, unknown>)[IDX] : undefined;
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
};

/** What a `popstate` means: our own return (ignored), the page already shown, a move allowed, or a move refused. */
export type PopOutcome = 'ignored' | 'same' | 'moved' | 'refused';

export function createHistoryIndex(history: HistoryLike) {
  const stamped = (idx: number) => ({ ...(history.state && typeof history.state === 'object' ? history.state : {}), [IDX]: idx });
  let idx = entryIdx(history.state) ?? 0;
  if (entryIdx(history.state) === undefined) history.replaceState(stamped(idx), '');
  /** The `popstate` our own `history.go` back to the shown page fires. */
  let ignoreNext = false;
  return {
    get index() {
      return idx;
    },
    push(url: string) {
      idx += 1;
      history.pushState({ [IDX]: idx }, '', url);
    },
    replace(url: string) {
      history.replaceState(stamped(idx), '', url);
    },
    /**
     * A `popstate` to `state`: `shown` says whether its address is the page already shown. A refused move goes back
     * by the distance it came (`history.go`), keeping the entries ahead; an entry without a position falls back to
     * pushing the shown page again.
     */
    pop(state: unknown, shown: boolean, mayLeave: () => boolean, shownUrl: string): PopOutcome {
      const next = entryIdx(state);
      if (ignoreNext) {
        ignoreNext = false;
        if (shown) {
          if (next !== undefined) idx = next;
          return 'ignored';
        }
      }
      if (shown) {
        if (next !== undefined) idx = next;
        return 'same';
      }
      if (!mayLeave()) {
        const delta = next === undefined ? 0 : idx - next;
        if (delta) {
          ignoreNext = true;
          history.go(delta);
        } else {
          idx += 1;
          history.pushState(stamped(idx), '', shownUrl);
        }
        return 'refused';
      }
      if (next !== undefined) idx = next;
      return 'moved';
    },
  };
}
