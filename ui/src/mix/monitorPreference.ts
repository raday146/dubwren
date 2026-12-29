/**
 * The monitor mode as an app preference (SPEC §4.7.6): one for the whole app, never in a
 * `ProjectDocument`, and Stereo again on every launch, so it is not persisted anywhere.
 */

import { useSyncExternalStore } from "react";

import { DEFAULT_MONITOR, type MonitorSetting } from "./monitor";

let current: MonitorSetting = DEFAULT_MONITOR;
const listeners = new Set<() => void>();

export function getMonitor(): MonitorSetting {
  return current;
}

export function setMonitor(patch: Partial<MonitorSetting>): void {
  current = { ...current, ...patch };
  listeners.forEach((listener) => {
    listener();
  });
}

/** Back to Stereo, as a launch does. */
export function resetMonitor(): void {
  setMonitor(DEFAULT_MONITOR);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMonitor(): MonitorSetting {
  return useSyncExternalStore(subscribe, getMonitor);
}
