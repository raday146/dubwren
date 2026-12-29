/** The dark studio theme (SPEC §5.4) and what the CSP allows it to load (§8). */
import { describe, expect, it } from "vitest";

import tauri from "../../src-tauri/tauri.conf.json";
import spec from "../../SPEC.md?raw";
import html from "../index.html?raw";
import config from "../vite.config";
import main from "./main.tsx?raw";
import css from "./theme.css?raw";

// SPEC §5.4, the dark column.
const DARK = {
  "bg-0": "#0e0f11",
  "bg-1": "#15171a",
  "bg-2": "#1c1f23",
  line: "#2a2e33",
  "text-1": "#e8e6e3",
  "text-2": "#a3a09b",
  accent: "#e8b04b",
  danger: "#e5484d",
  ok: "#5bb98c",
  "stem-drums": "#e07a5f",
  "stem-bass": "#8e7cc3",
  "stem-vocals": "#e8a5b8",
  "stem-other": "#6fb3a8",
  "stem-guitar": "#c9a86a",
  "stem-piano": "#8fb3d9",
  "stem-aux": "#9dbf7a",
};

function token(name: string): string {
  const found = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, "i").exec(css);
  if (!found?.[1]) throw new Error(`no --${name}`);
  return found[1].toLowerCase();
}

/** The first rule ending in `selector`, up to its closing brace; "" if there is none. */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  return start < 0 ? "" : css.slice(start, css.indexOf("}", start));
}

/** WCAG 2.1 relative luminance. */
function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("theme", () => {
  it("is dark, with the SPEC's tokens", () => {
    expect(html).toContain('<html lang="en" data-theme="dark">');
    expect(css).toContain(':root[data-theme="dark"]');
    const names = Object.keys(DARK);
    expect(Object.fromEntries(names.map((n) => [n, token(n)]))).toEqual(DARK);
  });

  it.each([
    ["text-1", "bg-0"],
    ["text-1", "bg-1"],
    ["text-1", "bg-2"],
    ["text-2", "bg-0"],
    ["text-2", "bg-1"],
    ["text-2", "bg-2"],
    ["danger", "bg-0"],
    ["danger", "bg-1"],
    // The primary button and a pressed Solo.
    ["bg-0", "accent"],
    // A pressed Mute.
    ["bg-0", "mute"],
  ])("--%s on --%s meets WCAG AA", (text, background) => {
    expect(contrast(token(text), token(background))).toBeGreaterThanOrEqual(
      4.5,
    );
  });
});

// SPEC §5.4, the lobby table; its danger colour is ours, lighter than the studio's.
describe("the lobby look", () => {
  const LOBBY = {
    "bg-0": "#1c1b2e",
    "bg-1": "#282741",
    line: "#3b3958",
    "line-strong": "#837da0",
    "text-1": "#f6eee3",
    "text-2": "#b9b3c9",
  };
  const block = rule("\n.lobby");
  const lobby = (name: string): string => {
    const found = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`).exec(block);
    if (!found?.[1]) throw new Error(`no lobby --${name}`);
    return found[1];
  };

  it("has the SPEC's tokens, over the studio's own names", () => {
    const names = Object.keys(LOBBY);
    expect(Object.fromEntries(names.map((n) => [n, lobby(n)]))).toEqual(LOBBY);
    // The amber button is the same on every screen, so the lobby has none of its own.
    expect(block).not.toMatch(/--(on-)?accent:/);
    expect(token("on-accent")).toBe("#0e0f11");
    expect(rule("button.primary")).toContain("font-weight: 600");
    expect(css).toMatch(
      /button\.solo\[aria-pressed="true"\] \{\s*background: var\(--accent\);\s*border-color: var\(--accent\);\s*color: var\(--on-accent\);/,
    );
  });

  it.each(["bg-0", "bg-1"])("reads and shows on --%s (WCAG AA)", (ground) => {
    const on = lobby(ground);
    for (const text of ["text-1", "text-2", "danger", "ok"]) {
      expect(contrast(lobby(text), on)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(lobby("line-strong"), on)).toBeGreaterThanOrEqual(3);
    expect(contrast(token("accent"), on)).toBeGreaterThanOrEqual(3);
  });

  it("fills what is on with its text colour, and only outlines what is off", () => {
    expect(rule("\n.lobby button")).toContain("background: transparent;");
    const on = rule('.lobby button[aria-pressed="true"]');
    expect(on).toContain("background: var(--text-1);");
    expect(on).toContain("color: var(--bg-0);");
  });

  it("has 44 px buttons", () => {
    expect(rule("\n.lobby button")).toContain("min-height: 44px;");
  });

  it("uses fonts that are bundled, in the weights the SPEC names", () => {
    expect(block).toContain("Figtree");
    expect(rule(".lobby h3")).toContain('"Bricolage Grotesque"');
    const fonts = [...main.matchAll(/@fontsource\/([\w-]+\/\d+)\.css/g)];
    expect(fonts.map(([, font]) => font)).toEqual(
      expect.arrayContaining([
        "bricolage-grotesque/700",
        "figtree/400",
        "figtree/500",
        "figtree/600",
      ]),
    );
    expect(css + html).not.toMatch(/https?:/);
  });
});

describe("the sky", () => {
  const fill = (part: string): string => {
    const hex = /#[0-9a-f]{6}/.exec(rule(`.landscape .${part}`))?.[0];
    if (!hex) throw new Error(`no colour for ${part}`);
    return hex;
  };

  // 52 px bold is large text: 3:1 (WCAG 1.4.3). The brighter hills stay under the name.
  it("keeps the app's name readable on all that is behind it", () => {
    for (const ground of [
      token("sky"),
      fill("dusk"),
      fill("glow"),
      fill("far"),
    ]) {
      expect(contrast(token("logo"), ground)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("section colours", () => {
  const sections = [1, 2, 3, 4, 5, 6].map((n) => token(`section-${String(n)}`));

  it("are the SPEC's six, none of them a stem colour (§5.1)", () => {
    expect(sections).toEqual([
      "#7b8794",
      "#918678",
      "#7e9084",
      "#94808a",
      "#7a8f94",
      "#8d9078",
    ]);
    const stems = Object.entries(DARK)
      .filter(([name]) => name.startsWith("stem-"))
      .map(([, hex]) => hex);
    expect(sections.filter((hex) => stems.includes(hex))).toEqual([]);
  });

  // SPEC §5.4 has a light column too, though only the dark theme is built so far: the colours the
  // light one will use must not collide either.
  it("are distinct from the stem colours in the light theme as well (§5.4)", () => {
    const light = new Map(
      [
        ...spec.matchAll(
          /^\| `((?:stem|section)\.\w+)`[^|]*\| `#\w{6}` \| `(#\w{6})` \|/gm,
        ),
      ].map(([, name, hex]) => [name as string, (hex as string).toLowerCase()]),
    );
    const of = (prefix: string): string[] =>
      [...light].filter(([n]) => n.startsWith(prefix)).map(([, hex]) => hex);
    expect(of("section.")).toHaveLength(6);
    expect(of("stem.")).toHaveLength(7);
    const apart = (a: string, b: string): number =>
      Math.hypot(
        ...[1, 3, 5].map(
          (at) =>
            parseInt(a.slice(at, at + 2), 16) -
            parseInt(b.slice(at, at + 2), 16),
        ),
      );
    for (const section of of("section.")) {
      for (const stem of of("stem.")) {
        expect(apart(section, stem)).toBeGreaterThanOrEqual(30);
      }
    }
  });

  it("keep a section's name readable", () => {
    // The block is its colour at 22 % over --bg-1; --text-1 sits on that.
    for (const hex of sections) {
      expect(contrast(token("text-1"), token("bg-1"))).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(hex, token("bg-1"))).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("layer seconds fields", () => {
  it("are wide enough for 9999.99 (7 characters, so at least 7ch of content)", () => {
    const width = /width:\s*calc\((\d+)ch \+ (\d+)px\);/.exec(
      rule(".layer .seconds"),
    );
    expect(Number(width?.[1])).toBeGreaterThanOrEqual(7);
    // The padding (2 x 6px) and border (2 x 1px) come out of the width.
    expect(Number(width?.[2])).toBeGreaterThanOrEqual(14);
  });
});

describe("controls", () => {
  it.each(["bg-0", "bg-1", "bg-2"])(
    "have a border that shows on --%s (WCAG 1.4.11)",
    (background) => {
      expect(
        contrast(token("line-strong"), token(background)),
      ).toBeGreaterThanOrEqual(3);
    },
  );

  it("use it, and give way when pressed", () => {
    expect(css).toMatch(
      /textarea \{[^}]*border: 1px solid var\(--line-strong\);/,
    );
    expect(css).toMatch(
      /button:active:not\(:disabled\) \{\s*transform: scale\(0\.97\);/,
    );
  });
});

/** A token of the SPEC §5.4 table, which has the light theme that is not built yet too. */
function specToken(name: string, theme: "dark" | "light"): string {
  const row = new RegExp(
    "^\\| `--" + name + "`[^|]*\\| `(#\\w{6})` \\| `(#\\w{6})` \\|",
    "m",
  ).exec(spec);
  const hex = row?.[theme === "dark" ? 1 : 2];
  if (!hex) throw new Error(`no --${name} in the SPEC`);
  return hex.toLowerCase();
}

describe("a Hybrid Bus row that is off", () => {
  const colour = (selector: string): string => {
    const found = /var\(--([\w-]+)\)/.exec(rule(selector));
    if (!found?.[1]) throw new Error(`no colour in ${selector}`);
    return found[1];
  };

  // Its values can still be edited, so they are not "disabled" to WCAG.
  it.each(["dark", "light"] as const)(
    "is dimmed by colour, its values still AA in the %s theme",
    (theme) => {
      expect(css).not.toMatch(/\.bus-row\[data-off\][^}]*opacity/);
      const text = specToken(
        colour(".bus-row[data-off] .control .value"),
        theme,
      );
      const fill = specToken(
        colour('.bus-row[data-off] .control [role="slider"]'),
        theme,
      );
      const ratio = (a: string, ground: string): number =>
        contrast(a, specToken(ground, theme));
      // The number is on the panel, or on a field while it is typed; the fill is in the slider.
      expect(ratio(text, "bg-1")).toBeGreaterThanOrEqual(4.5);
      expect(ratio(text, "bg-2")).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fill, "bg-2")).toBeGreaterThanOrEqual(3);
    },
  );
});

describe("a destructive button", () => {
  it("is outlined in the danger colour, on a ground where its text passes AA", () => {
    expect(css).toMatch(
      /button\.danger \{\s*background: transparent;\s*border-color: var\(--danger\);\s*color: var\(--danger\);/,
    );
  });
});

describe("transport", () => {
  it("stays in view while the stem list scrolls", () => {
    expect(css).toMatch(/\.transport \{[^}]*position: sticky;[^}]*top: 0;/);
  });
});

describe("pressed Solo and Mute", () => {
  it("differ: Solo is the accent, Mute a neutral", () => {
    expect(rule('button.solo[aria-pressed="true"]')).toContain("var(--accent)");
    expect(rule('button.mute[aria-pressed="true"]')).toContain("var(--mute)");
    expect(token("mute")).not.toBe(token("accent"));
    // No shared rule painting every pressed button amber.
    expect(css).not.toMatch(/^button\[aria-pressed/m);
  });
});

describe("silent stem rows", () => {
  it("dims their waveform only, by a token", () => {
    expect(css).toContain("--silent-opacity: 0.35;");
    expect(css).toMatch(
      /li\[data-silent\] canvas \{\s*opacity: var\(--silent-opacity\);/,
    );
  });
});

describe("the focused stem row", () => {
  it("is outlined, whether the focus is on it or inside it", () => {
    expect(css).toMatch(
      /\.stems li:focus-within \{\s*outline: 2px solid var\(--accent\);/,
    );
  });
});

describe("the playhead", () => {
  it("dims what has not played with a see-through token, edged by a line", () => {
    expect(css).toContain("--unplayed-veil: rgb(21 23 26 / 0.5);");
    expect(rule(".playhead")).toContain("background: var(--unplayed-veil);");
    expect(rule(".playhead")).toContain(
      "border-left: 1px solid var(--text-1);",
    );
  });

  // Unplayed audio keeps its stem colour; a silenced row loses it.
  it("leaves a silenced row apart from unplayed audio, by colour", () => {
    expect(rule("li[data-silent] canvas")).toContain("filter: grayscale(1);");
  });
});

describe("Split", () => {
  // jsdom has no layout. The same columns in every row put their waveforms, and so the playheads,
  // at the same x.
  it("lays every stem row out in the same columns", () => {
    expect(rule(".split .stems > li")).toMatch(
      /grid-template-columns: 190px 44px 44px 108px 72px minmax\(0, 1fr\);/,
    );
  });

  it("marks the chosen card by more than colour: raised, with a thicker edge", () => {
    const chosen = rule(".preset-cards .card:has(input:checked)");
    expect(chosen).toContain("background: var(--bg-2);");
    expect(chosen).toContain("box-shadow: inset 0 0 0 1px var(--accent);");
    expect(contrast(token("accent"), token("bg-0"))).toBeGreaterThanOrEqual(3);
  });

  it("shows which card the keyboard is on, whose radio button is not drawn", () => {
    expect(
      rule('.preset-cards .card:has(input[type="radio"]:focus-visible)'),
    ).toContain("outline: 2px solid var(--accent);");
  });

  it("says that a choice needs a new separation in readable grey, not amber", () => {
    expect(rule(".preset-cards .separates")).not.toContain("color");
    expect(rule(".preset-cards label")).toContain("color: var(--text-2);");
    for (const ground of ["bg-1", "bg-2"]) {
      expect(contrast(token("text-2"), token(ground))).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it("has 44 px buttons and keeps the main one in reach", () => {
    expect(rule(".tempo-menu button")).toContain("min-height: 44px;");
    expect(rule(".split-actions")).toMatch(/position: sticky;[^}]*bottom: 0;/);
  });
});

describe("content security policy", () => {
  it("is the packaged app's: its own scripts and WebAssembly, no eval", () => {
    expect(tauri.app.security.csp).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src ipc: asset:; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
  });

  it("can load the bundled fonts and meter worklet, refused as data: URLs", () => {
    expect(config.build?.assetsInlineLimit).toBe(0);
  });
});
