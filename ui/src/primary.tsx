/** One primary action per screen (SPEC §5.1): each candidate asks, and only one is given it. */
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";

/** The lowest rank wins, then the first to ask. */
export const RANK = { jobError: 0, error: 1, export: 2, run: 3 } as const;

class Claims {
  private readonly ranks = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  claim(id: string, rank: number): () => void {
    this.ranks.set(id, rank);
    this.changed();
    return () => {
      this.ranks.delete(id);
      this.changed();
    };
  }

  holds(id: string): boolean {
    let best: [string, number] | undefined;
    for (const entry of this.ranks) {
      if (!best || entry[1] < best[1]) best = entry;
    }
    return best?.[0] === id;
  }

  private changed(): void {
    this.listeners.forEach((listener) => {
      listener();
    });
  }
}

const Screen = createContext<Claims | null>(null);
const nothingToWatch = (): (() => void) => () => undefined;

/** A screen, or a modal dialog over one: what has one primary action between them. */
export function PrimaryScope({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const [claims] = useState(() => new Claims());
  return <Screen value={claims}>{children}</Screen>;
}

/** Whether this button is the screen's primary one. `null`: it is not asking. */
export function usePrimary(rank: number | null): boolean {
  const claims = useContext(Screen);
  const id = useId();
  useLayoutEffect(
    () => (rank === null ? undefined : claims?.claim(id, rank)),
    [claims, id, rank],
  );
  const held = useSyncExternalStore(
    claims?.subscribe ?? nothingToWatch,
    () => claims?.holds(id) ?? true,
  );
  return rank !== null && held;
}
