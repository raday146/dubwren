// The M2 case (SPEC §6) in the real webview: the app's Mix screen over 6 stems + 2 layers of a
// long song. Logs the load peak of webview + gpu, the time a stem takes to decode, and whether
// ⌘Z and ⌥-click reach the page. With S1_SPLIT it plays on Split first and goes to Mix from there.
// Quits when done.
import { createRoot } from "react-dom/client";

import { SHAPER_LATENCY } from "../../../ui/src/master/colour";
import { LIMITER_LATENCY } from "../../../ui/src/master/section";
import Mix from "../../../ui/src/mix/Mix";
import Project from "../../../ui/src/Project";
import "../../../ui/src/theme.css";
import schema from "../../../contracts/project.schema.json";
import { doc, IDS, invoke, song } from "./core";
import { faults } from "./verdict.mjs";

/** 1.2 GB, in the 2^20 bytes the footprint is read in. */
const LIMIT_MB = 1200;

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const log = (line: string): Promise<void> =>
  invoke("log", {
    line: `${(performance.now() / 1000).toFixed(0)}s ${document.visibilityState}: ${line}`,
  });

// Each file's ranges: from the first request to the last answer is what a decode costs.
const reads = new Map<string, { from: number; to: number; ranges: number }>();
const fetchFile = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith("asset:") || !url.endsWith(".wav")) {
    return fetchFile(input, init);
  }
  const read = reads.get(url) ?? { from: performance.now(), to: 0, ranges: 0 };
  reads.set(url, read);
  // A first range again after a whole file: the file is being decoded anew.
  if (String(new Headers(init?.headers).get("range")).startsWith("bytes=0-")) {
    Object.assign(read, { from: performance.now(), ranges: 0 });
  }
  const response = await fetchFile(input, init);
  // Only watches the body go by: a copy here would be counted as the app's memory.
  const body = response.arrayBuffer.bind(response);
  response.arrayBuffer = async () => {
    const bytes = await body();
    read.to = performance.now();
    read.ranges++;
    return bytes;
  };
  return response;
};

// New audio memory: a buffer that is written again asks for none.
let made = 0;
const create = BaseAudioContext.prototype.createBuffer;
BaseAudioContext.prototype.createBuffer = function (channels, frames, rate) {
  if (frames === song.frames) made++;
  return create.call(this, channels, frames, rate);
};
const { AudioBuffer: Native } = window;
window.AudioBuffer = class extends Native {
  constructor(options: AudioBufferOptions) {
    super(options);
    if (options.length === song.frames) made++;
  }
};
const decode = BaseAudioContext.prototype.decodeAudioData;
BaseAudioContext.prototype.decodeAudioData = function (...args) {
  made++;
  return decode.apply(this, args);
};

const decoded = () => [...reads.values()].filter((read) => read.ranges > 1);

async function until(what: string, done: () => boolean): Promise<void> {
  // By the clock: a covered window's timers run far slower than asked.
  const end = performance.now() + 120_000;
  for (let i = 0; performance.now() < end; i++) {
    if (done()) return;
    if (i % 100 === 99) {
      await log(
        `still waiting for ${what}: ${document.body.textContent?.slice(0, 300)}`,
      );
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const find = <E extends Element>(selector: string): E => {
  const found = document.querySelector<E>(selector);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === text,
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
};
const radio = (id: string, at: 0 | 1): HTMLInputElement =>
  document.querySelectorAll<HTMLInputElement>(
    `.strip[data-track="${id}"] input[type="radio"]`,
  )[at] as HTMLInputElement;
const status = (): string =>
  `${document.querySelector(".status-bar")?.textContent ?? ""}, ${String(made)} buffers made`;
const idle = (): boolean =>
  ![...document.querySelectorAll(".transport, .status-bar")].some((bar) =>
    bar.textContent?.includes("Loading"),
  );
/** Raw/Prep and Trim are behind each strip's "More". */
const openStrips = async (): Promise<void> => {
  document
    .querySelectorAll<HTMLElement>('.strip [aria-label^="More for"]')
    .forEach((more) => more.click());
  await sleep(200);
};

/** Where a part has been: a page that moves is drawn anew, which costs memory. */
function watchJumps(part: string): Set<number> {
  const top = (): number =>
    // Gone on the next screen, long after this was read.
    (document.querySelector(part)?.getBoundingClientRect().top ?? 0) +
    window.scrollY;
  const seen = new Set([top()]);
  new MutationObserver(() => seen.add(top())).observe(document.body, {
    subtree: true,
    childList: true,
  });
  return seen;
}

async function memory(when: string): Promise<number> {
  const line = await invoke<string>("memory");
  await log(`${when}: ${line}; ${status()}`);
  const peaks = [...line.matchAll(/(webview|gpu) \d+ MB \(peak (\d+)\)/g)];
  const peak = peaks.reduce((sum, m) => sum + Number(m[2]), 0);
  peakMb = Math.max(peakMb, peak);
  return peak;
}

function decodeTimes(): string {
  const ms = decoded()
    .map((r) => r.to - r.from)
    .sort((a, b) => a - b);
  const ranges = decoded()[0]?.ranges;
  return `${ms.length} files, ${ranges} ranges each: median ${ms[Math.floor(ms.length / 2)]?.toFixed(0)} ms, max ${ms.at(-1)?.toFixed(0)} ms`;
}

/** What the cache counts on: a buffer written again plays its new content. */
async function reuse(): Promise<void> {
  const buffer = new AudioBuffer({ length: 4410, sampleRate: 44_100 });
  const heard: number[] = [];
  for (const value of [0.25, 0.5]) {
    buffer.getChannelData(0).fill(value);
    const ctx = new OfflineAudioContext(1, 4410, 44_100);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start();
    heard.push((await ctx.startRendering()).getChannelData(0)[100] ?? 0);
  }
  await log(`RESULT reuse: a rewritten buffer played ${heard.join(" then ")}`);
}

async function keys(): Promise<void> {
  const seen: string[] = [];
  window.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() === "z") {
      seen.push(`${e.shiftKey ? "⇧" : ""}⌘Z prevented=${e.defaultPrevented}`);
    }
  });
  const trim = find<HTMLElement>('[aria-label="drums trim" i]');
  const value = (): string => trim.getAttribute("aria-valuenow") ?? "";
  await invoke("activate");
  await sleep(1500);
  trim.focus();
  trim.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
  );
  await sleep(300);
  const edited = value();
  await invoke("native_key", { shift: false });
  await sleep(1500);
  const undone = value();
  await invoke("native_key", { shift: true });
  await sleep(1500);
  await log(
    `RESULT keys: trim ${edited} → ⌘Z ${undone} → ⇧⌘Z ${value()}; keydown seen: ${seen.join(", ") || "none"}`,
  );
}

async function altClick(): Promise<void> {
  let alt: boolean | null = null;
  window.addEventListener("click", (e) => (alt = e.altKey), { once: true });
  const raw = radio("drums", 0);
  raw.scrollIntoView({ block: "center" });
  await sleep(300);
  const box = (raw.parentElement as HTMLElement).getBoundingClientRect();
  await invoke("native_click", {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    height: window.innerHeight,
  });
  // Past the 500 ms autosave.
  await sleep(1500);
  await log(
    `RESULT ⌥-click on Raw: click seen with altKey=${alt}, Raw checked=${raw.checked}, saved variant=${doc?.tracks[0]?.variant}`,
  );
}

/** Everything that went wrong in sight: any of it fails the run. */
const errors: string[] = [];
/** The highest peak of the runs' parts, for the verdict at the end. */
let peakMb = 0;

// Without these a page that fails to start only shows as one that logs nothing.
window.addEventListener("error", (e) => {
  errors.push(e.message);
  void log(`page error: ${e.message}`);
});
window.addEventListener("unhandledrejection", (e) => {
  errors.push(String(e.reason));
  void log(`page rejection: ${e.reason}`);
});
// The app's screens say an error in an alert; one that is gone again still counts.
new MutationObserver(() => {
  for (const alert of document.querySelectorAll('[role="alert"]')) {
    const text = alert.textContent?.trim();
    if (text && !errors.includes(text)) errors.push(text);
  }
}).observe(document.body, {
  subtree: true,
  childList: true,
  characterData: true,
});

/** The Split screen as the user leaves it: played, with every stem heard both ways. */
async function split(): Promise<void> {
  localStorage.setItem("last-screen:mix-check", "split");
  const nothing = (): void => undefined;
  createRoot(find("#root")).render(
    <Project
      source={{
        projectDir: "/mix-check",
        name: "Mix check",
        sr: 44_100,
        channels: 2,
        durationSec: song.frames / 44_100,
        lufsI: null,
        truePeakDbtp: null,
        warnings: [],
      }}
      active
      onBack={nothing}
      onBusy={nothing}
    />,
  );
  await until("the stems", () => !!document.querySelector(".stems .segmented"));
  button("Play").click();
  await sleep(8000);
  await memory("Split, playing");
  const raws = document.querySelectorAll<HTMLInputElement>(
    '.stems .segmented label:first-child input[type="radio"]',
  );
  for (const raw of raws) {
    raw.click();
    await sleep(1500);
  }
  await memory(`Split, ${String(raws.length)} stems on Raw`);
  step("Mix");
}

/** Goes to another of the song's screens. */
function step(name: string): void {
  [...document.querySelectorAll("button")]
    .find((b) => b.textContent?.includes(name) && b.closest("header"))
    ?.click();
}

/** On to Master: every preview played, all settings shown, the song checked, and three exact previews. */
async function master(): Promise<void> {
  const before = made;
  step("Master");
  const says = (text: string): boolean =>
    document.querySelector(".master")?.textContent?.includes(text) ?? false;
  const choose = async (label: string): Promise<void> => {
    [...document.querySelectorAll<HTMLElement>(".master label")]
      .find((l) => l.textContent?.startsWith(label))
      ?.click();
    await sleep(500);
  };
  await until("Master", () => says("Is it ready?"));
  await until("its audio", () => !says("Loading audio"));
  const jumps = watchJumps(".song-map");
  await memory("Master, loaded");
  button("Play").click();
  await sleep(5000);
  button("Check the song").click();
  await until("the check", () => says("The mastered song"));
  button("Show all settings").click();
  await memory("Master, checked, with all settings");
  for (const sound of ["Vintage", "Warm", "Vintage"]) {
    await choose(sound);
    await choose("Your mix");
    await choose("Mastered");
    button("Make exact preview").click();
    await until("the exact preview", () => says("You hear the exact preview"));
    await memory(
      `Master, exact preview (${document.querySelector(".loudness")?.textContent ?? ""})`,
    );
    await sleep(3000);
  }
  await sleep(20_000);
  const peak = await memory("after the exact previews");
  await log(
    `RESULT master: ${String(made - before)} song-long buffers made; load peak webview + gpu ${peak} MB, limit ${LIMIT_MB} MB: ${peak <= LIMIT_MB ? "PASS" : "FAIL"}`,
  );
  await log(
    `RESULT Master's layout: the waveform jumped ${String(jumps.size - 1)} ways`,
  );
  await latencies();
}

/** What the live preview counts on (`colour.ts`, `section.ts`), in this webview. */
async function latencies(): Promise<void> {
  const at = 40_000;
  const found: number[] = [];
  for (const kind of ["shaper", "limiter"]) {
    const ctx = new OfflineAudioContext(1, at + 2048, 44_100);
    const impulse = ctx.createBuffer(1, at + 2048, 44_100);
    impulse.getChannelData(0)[at] = 0.01;
    const source = ctx.createBufferSource();
    source.buffer = impulse;
    let node: AudioNode = ctx.createDynamicsCompressor();
    if (kind === "shaper") {
      const shaper = ctx.createWaveShaper();
      shaper.curve = new Float32Array([-1, 0, 1]);
      shaper.oversample = "4x";
      node = shaper;
    }
    source.connect(node).connect(ctx.destination);
    source.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    let peak = 0;
    out.forEach((x, i) => {
      if (Math.abs(x) > Math.abs(out[peak] ?? 0)) peak = i;
    });
    found.push(peak - at);
  }
  await log(
    `RESULT latency: shaper ${String(found[0])} (counted on ${String(SHAPER_LATENCY)}), limiter ${String(found[1])} (${String(LIMITER_LATENCY)})`,
  );
}

async function run(): Promise<void> {
  await log("page started");
  const config = await invoke<{
    seconds: string;
    split: boolean;
    master: boolean;
  }>("config");
  const seconds = Number(config.seconds);
  song.frames = seconds * 44_100;
  if (config.split || config.master) await split();
  else {
    createRoot(find("#root")).render(
      <Mix projectId="mix-check" coreWrites={0} />,
    );
  }

  await until("the strips", () => !!document.querySelector(".strip"));
  await sleep(500);
  await until("the audio", idle);
  const jumps = watchJumps(".timeline");
  await openStrips();
  await memory(`loaded (${seconds} s stems)`);
  await log(`RESULT decode: ${decodeTimes()}`);

  button("Play").click();
  await sleep(5000);
  // Every track to Raw and back: files are decoded on demand and others dropped.
  for (const [n, id] of IDS.entries()) {
    // A layer has no Raw/Prep choice.
    if (!radio(id, 0)) continue;
    const t0 = performance.now();
    radio(id, 0).click();
    await sleep(2000);
    const read = [...reads.values()].filter((r) => r.to > t0);
    await log(
      read.length
        ? `switch ${id} to Raw: decoded, ${(Math.max(...read.map((r) => r.to)) - t0).toFixed(0)} ms after the click; ${status()}`
        : `switch ${id} to Raw: already decoded; ${status()}`,
    );
    if (n % 3 === 0) {
      radio(id, 1).click();
      await sleep(2000);
    }
  }
  await sleep(20_000);
  const peak = await memory("after switching every track");
  await log(
    `RESULT layout: the timeline jumped ${String(jumps.size - 1)} ways`,
  );
  await log(
    `RESULT memory: load peak webview + gpu ${peak} MB, limit ${LIMIT_MB} MB: ${peak <= LIMIT_MB ? "PASS" : "FAIL"}`,
  );
  if (config.master) {
    await master();
    await log("DONE");
    return;
  }
  button("Stop").click();
  await reuse();
  await keys();
  await altClick();
  await log("DONE");
}

run()
  .catch(async (e) => {
    errors.push(String(e));
    await log(`ERROR: ${e}`);
  })
  .then(async () => {
    const found = faults({
      format: doc?.schemaVersion,
      appFormat: schema.properties.schemaVersion.const,
      errors,
      peakMb,
      limitMb: LIMIT_MB,
    });
    for (const fault of found) await log(`FAULT: ${fault}`);
    await log(`RESULT check-memory: ${found.length ? "FAIL" : "PASS"}`);
    await invoke("quit", { failed: found.length > 0 });
  });
