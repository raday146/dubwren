// Stands in for the app's events: what `core.ts` sends reaches the screens of this page.
type Handler = (event: { payload: unknown }) => void;
const handlers = new Map<string, Set<Handler>>();

export function listen(name: string, handler: Handler): Promise<() => void> {
  const all = handlers.get(name) ?? new Set();
  handlers.set(name, all.add(handler));
  return Promise.resolve(() => void all.delete(handler));
}

export function emit(name: string, payload: unknown): void {
  handlers.get(name)?.forEach((handler) => handler({ payload }));
}
