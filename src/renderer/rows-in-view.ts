import { useMemo, type RefObject } from "react";

/** Which of the threads' rows in Home's conversation are on screen. */
export type RowsInView = {
  /** Follows one row until the function it answers with is called. */
  watch: (id: string, row: Element) => () => void;
  subscribe: (heard: () => void) => () => void;
  /** The same set until a row comes into view or leaves it. */
  read: () => ReadonlySet<string>;
};

/** A row under the top bar's controls, or behind the list this is for, is not one the reader sees. */
const COVERED = "-58px 0px -56px 0px";

/** Kept outside React's state, so scrolling draws only what reads it. `root` is the area above the composer. */
export function rowsInView(root: () => Element | null): RowsInView {
  let shown: ReadonlySet<string> = new Set();
  const ids = new Map<Element, string>();
  const listeners = new Set<() => void>();
  let observer: IntersectionObserver | null = null;
  const settle = (changes: Iterable<readonly [Element, boolean]>) => {
    const next = new Set(shown);
    for (const [row, visible] of changes) {
      const id = ids.get(row);
      if (id !== undefined) next[visible ? "add" : "delete"](id);
    }
    if (next.size === shown.size && [...next].every((id) => shown.has(id))) return;
    shown = next;
    for (const heard of listeners) heard();
  };
  return {
    watch: (id, row) => {
      if (typeof IntersectionObserver === "undefined") return () => {};
      observer ??= new IntersectionObserver((entries) => settle(entries.map((entry) => [entry.target, entry.isIntersecting] as const)), { root: root(), rootMargin: COVERED, threshold: 0.5 });
      ids.set(row, id);
      observer.observe(row);
      return () => {
        observer?.unobserve(row);
        settle([[row, false]]);
        ids.delete(row);
      };
    },
    subscribe: (heard) => {
      listeners.add(heard);
      return () => { listeners.delete(heard); };
    },
    read: () => shown,
  };
}

export function useRowsInView(root: RefObject<Element | null>): RowsInView {
  return useMemo(() => rowsInView(() => root.current), [root]);
}
