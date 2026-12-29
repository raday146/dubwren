import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Vitest globals are off, so RTL cannot register its own auto-cleanup.
afterEach(cleanup);

// jsdom has <dialog> but not its methods; the webview's own make the page behind a modal inert.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};

// jsdom has no media queries: none matches.
window.matchMedia ??= (media) =>
  ({ media, matches: false }) as unknown as MediaQueryList;
