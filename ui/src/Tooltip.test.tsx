import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { tip, TIPS, type TipKey } from "./tips";
import Tooltip from "./Tooltip";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const wait = (): void => {
  act(() => {
    vi.advanceTimersByTime(1000);
  });
};
const shown = (): string | null =>
  screen.queryByRole("tooltip")?.textContent ?? null;

function open(): { button: HTMLElement; other: HTMLElement } {
  render(
    <>
      <button type="button" {...tip("wobble", "more")}>
        Wobble
      </button>
      <span id="more">More.</span>
      <button type="button">Other</button>
      <Tooltip />
    </>,
  );
  return {
    button: screen.getByRole("button", { name: "Wobble" }),
    other: screen.getByRole("button", { name: "Other" }),
  };
}

test("every text is one sentence of at most 15 words", () => {
  for (const [key, text] of Object.entries(TIPS)) {
    expect(text.split(/\s+/).length, key).toBeLessThanOrEqual(15);
    expect(text, key).toMatch(/^[^.!?]+\.$/);
  }
});

test("every text belongs to a control", () => {
  const sources = import.meta.glob<string>(["./**/*.tsx", "!./**/*.test.tsx"], {
    query: "?raw",
    import: "default",
    eager: true,
  });
  const all = Object.values(sources).join("\n");
  for (const key of Object.keys(TIPS) as TipKey[]) {
    // Named outright, or built from its first word, as `listen-${value}` is.
    const built = `${key.slice(0, key.indexOf("-") + 1)}\${`;
    expect(
      all.includes(`"${key}"`) || (key.includes("-") && all.includes(built)),
      key,
    ).toBe(true);
  }
});

test("a screen reader reads it with the control, shown or not", () => {
  const { button } = open();
  expect(button).toHaveAccessibleDescription(`${TIPS.wobble} More.`);
});

test("it shows on keyboard focus and Esc closes it, for it alone", () => {
  const { button } = open();
  const escaped = vi.fn();
  fireEvent.keyDown(document.body, { key: "Tab" });
  window.addEventListener("keydown", escaped);
  act(() => {
    button.focus();
  });
  expect(shown()).toBe(TIPS.wobble);
  fireEvent.keyDown(button, { key: "Escape" });
  expect(shown()).toBeNull();
  expect(escaped).not.toHaveBeenCalled();
  // With nothing shown, Esc is the page's again.
  fireEvent.keyDown(button, { key: "Escape" });
  expect(escaped).toHaveBeenCalledTimes(1);
  window.removeEventListener("keydown", escaped);
});

test("a click's focus does not show it", () => {
  const { button } = open();
  fireEvent.pointerDown(button);
  act(() => {
    button.focus();
  });
  expect(shown()).toBeNull();
});

test("it shows on hover, stays while hovered itself, and goes after", () => {
  const { button, other } = open();
  fireEvent.pointerOver(button);
  wait();
  expect(shown()).toBe(TIPS.wobble);
  fireEvent.pointerOver(other);
  fireEvent.pointerOver(screen.getByRole("tooltip"));
  wait();
  expect(shown()).toBe(TIPS.wobble);
  fireEvent.pointerOver(other);
  wait();
  expect(shown()).toBeNull();
});
