/// <reference types="node" />
/**
 * The app's Content-Security-Policy, enforced (SPEC §8). The other audio tests run with
 * `bypassCSP`, so only these see a policy that keeps the `dsp-kernels` WASM from compiling in the
 * worklet: once under the policy `tauri dev` serves, once under the packaged app's.
 */
import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

const PACKAGED = (
  JSON.parse(
    readFileSync(
      new URL("../../src-tauri/tauri.conf.json", import.meta.url),
      "utf8",
    ),
  ) as { app: { security: { csp: string } } }
).app.security.csp;
const PAGE = "/e2e/blank.html";
const CSP = "content-security-policy";

test.use({ bypassCSP: false });

/** Opens the page under `csp` in place of the policy the dev server sent. */
async function openUnder(page: Page, csp: string): Promise<void> {
  await page.route(`**${PAGE}`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), [CSP]: csp },
    });
  });
  await page.goto(PAGE);
}

/** What the glue compressor reports when its kernel cannot start; `null` when it plays. */
function glueError(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const module = "/e2e/glueRender.ts";
    const m = (await import(module)) as typeof import("./glueRender");
    return m.glueError();
  });
}

test("the kernel compiles in the worklet under the policy `tauri dev` serves", async ({
  page,
}) => {
  const response = await page.goto(PAGE);
  expect(response?.headers()[CSP]).toContain("script-src");
  expect(await glueError(page)).toBeNull();
});

test("the kernel compiles in the worklet under the packaged app's policy", async ({
  page,
}) => {
  await openUnder(page, PACKAGED);
  expect(await glueError(page)).toBeNull();
});

test("without 'wasm-unsafe-eval' the kernel is refused, so these tests would tell", async ({
  page,
}) => {
  await openUnder(page, PACKAGED.replace(" 'wasm-unsafe-eval'", ""));
  expect(await glueError(page)).toContain("Content Security Policy");
});

// WebKit keeps the policy of a page it has cached when the server answers 304, so a window that
// has seen an older policy would stay on it for good.
for (const path of ["/", "/src/mix/bus.worklet.js"]) {
  test(`a cached ${path} is sent again with today's policy, never as 304`, async ({
    request,
  }) => {
    const first = (await request.get(path)).headers();
    expect(first.etag).toBeTruthy();
    const again = await request.get(path, {
      headers: { "If-None-Match": first.etag ?? "" },
    });
    expect(again.status()).toBe(200);
    expect(again.headers()[CSP]).toBe(first[CSP]);
  });
}
