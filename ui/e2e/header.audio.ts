/**
 * "Loading audio…" comes and goes with every Raw/Prep switch on Mix. When it moved the page, the
 * webview drew all of it again each time, in up to 80 MB of new surfaces.
 */
import { expect, test } from "@playwright/test";

/** The header of a song with Mix open, as `Project` and `Mix` build it. */
const HEADER = `
  <div class="project"><header class="screen-header">
    <button type="button">← Library</button>
    <h1>A song with a name of some length</h1>
    <div><div class="transport">
      <button type="button" class="play">▶</button>
      <button type="button" class="stop">■</button>
      <span role="timer" class="num">0:00 / 5:00</span>
    </div></div>
    <div class="song-tempo"><span class="num">120 BPM</span></div>
    <nav class="steps"><button>Split</button><button>Mix</button><button>Master</button></nav>
  </header><main class="mix">The timeline</main></div>`;

// The app's smallest window and the one it opens with.
for (const width of [1024, 1200]) {
  test(`"Loading audio…" moves nothing at ${String(width)} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/e2e/blank.html");
    await page.evaluate(async (html) => {
      const theme = "/src/theme.css";
      await import(theme);
      document.documentElement.dataset.theme = "dark";
      document.body.innerHTML = html;
    }, HEADER);
    const boxes = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("button, h1, .num, main")].map((el) =>
          JSON.stringify(el.getBoundingClientRect()),
        ),
      );
    const before = await boxes();
    await page.evaluate(() => {
      document
        .querySelector(".stop")
        ?.insertAdjacentHTML(
          "afterend",
          '<span role="status" class="loading-audio">Loading audio…</span>',
        );
    });
    expect(await boxes()).toEqual(before);
    const [note, main] = await Promise.all(
      ['[role="status"]', "main"].map((s) => page.locator(s).boundingBox()),
    );
    // In one line, between Play and the screen under the header.
    expect(note?.height).toBeLessThanOrEqual(12);
    expect((note?.y ?? 0) + (note?.height ?? 0)).toBeLessThanOrEqual(
      main?.y ?? 0,
    );
  });
}
