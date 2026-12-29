/**
 * App preferences (SPEC §5.2): kept by the webview, outside the projects, so nothing here ever
 * writes to a song. Storage can be refused or damaged; the defaults stand in then.
 */

import { STEPS, type Step } from "./Steps";

const OPENING = "opening-animation";
const SCREEN = "last-screen:";
const CPU_ONLY = "cpu-only-banner";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not kept: the default is used on the next launch.
  }
}

/** "Show the opening animation"; on until the user turns it off. */
export function showsOpening(): boolean {
  return read(OPENING) !== "off";
}

export function setShowsOpening(on: boolean): void {
  write(OPENING, on ? "on" : "off");
}

/** The CPU-only banner; shown until the user dismisses it, once for all launches. */
export function showsCpuOnly(): boolean {
  return read(CPU_ONLY) !== "off";
}

export function dismissCpuOnly(): void {
  write(CPU_ONLY, "off");
}

/** The screen a song was left on. */
export function lastScreen(projectId: string): Step {
  const kept = read(SCREEN + projectId);
  return STEPS.find(({ id }) => id === kept)?.id ?? "split";
}

export function setLastScreen(projectId: string, step: Step): void {
  write(SCREEN + projectId, step);
}
