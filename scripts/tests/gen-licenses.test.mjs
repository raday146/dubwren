// Black-box tests for scripts/gen-licenses.mjs: a fixture repo, fake `cargo` and `uv`; no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "gen-licenses.mjs");

function put(root, path, body) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof body === "string" ? body : JSON.stringify(body));
}

/** A repo with one sidecar entry and no dependencies; `files` overrides or adds. */
function fixture(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), "licenses-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const all = {
    "resources/licenses/index.json": {
      components: [
        {
          name: "FFmpeg",
          sidecars: ["ffmpeg"],
          version: "1.0",
          spdx: "LGPL-2.1-or-later",
          licenseFiles: ["ffmpeg/COPYING"],
          sourceOffer: "ffmpeg/SOURCE-OFFER.md",
        },
      ],
    },
    "resources/licenses/ffmpeg/COPYING": "the LGPL text",
    "resources/licenses/ffmpeg/SOURCE-OFFER.md": "the source offer",
    "scripts/sidecars.json": { archives: [{ binaries: { ffmpeg: {} } }] },
    "resources/licenses/spdx/MIT.txt": "standard MIT text",
    "resources/licenses/spdx/Apache-2.0.txt": "standard Apache text",
    "bin/cargo": fakeCargo(root, []),
    "package-lock.json": { packages: {} },
    "bin/uv": FAKE_UV,
    "resources/locks/demucs-4.1.0-macos-arm64.txt": "demucs",
    ...files,
  };
  for (const [path, body] of Object.entries(all)) put(root, path, body);
  chmodSync(join(root, "bin/cargo"), 0o755);
  chmodSync(join(root, "bin/uv"), 0o755);
  return root;
}

// `uv export` names the engine's set; `uv pip install` copies `wheels/<set>/` into the target.
const FAKE_UV = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
if (args[0] === "export") fs.writeFileSync(after("-o"), "engine");
else {
  const set = "wheels/" + fs.readFileSync(after("-r"), "utf8");
  fs.mkdirSync(after("--target"), { recursive: true });
  if (fs.existsSync(set)) fs.cpSync(set, after("--target"), { recursive: true });
}
`;

/** An installed wheel: METADATA, RECORD and the listed files. */
function wheel(root, set, name, headers, files) {
  const info = `${name}-1.0.dist-info`;
  const record = [`${info}/METADATA`, ...Object.keys(files)].map((f) => `${f},sha256=x,1`);
  put(root, `wheels/${set}/${info}/METADATA`, `Name: ${name}\nVersion: 1.0\n${headers}\n\nbody`);
  put(root, `wheels/${set}/${info}/RECORD`, record.join("\n"));
  for (const [path, body] of Object.entries(files)) put(root, `wheels/${set}/${path}`, body);
}

/** Prints `cargo metadata` for an app depending on `crates` ({name, version, license, kind, deps}). */
function fakeCargo(root, crates) {
  const manifest = (c) => join(root, "crates", c.name, "Cargo.toml");
  for (const c of crates) put(root, `crates/${c.name}/Cargo.toml`, "[package]");
  const edges = (list) => list.map((c) => ({ pkg: c.name, dep_kinds: [{ kind: c.kind ?? null }] }));
  const metadata = {
    workspace_members: ["app"],
    packages: crates.map((c) => ({ id: c.name, ...c, authors: ["Ann"], manifest_path: manifest(c) })),
    resolve: {
      nodes: [
        { id: "app", deps: edges(crates.filter((c) => !c.transitive)) },
        ...crates.map((c) => ({ id: c.name, deps: edges(c.deps ?? []) })),
      ],
    },
  };
  return `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(metadata)}\nJSON\n`;
}

function generate(root) {
  const out = join(root, "out.json");
  const env = { ...process.env, CARGO: join(root, "bin/cargo"), UV: join(root, "bin/uv") };
  execFileSync(process.execPath, [SCRIPT, root, out], { env, stdio: "pipe" });
  const { components, texts } = JSON.parse(readFileSync(out, "utf8"));
  return components.map((c) => ({
    ...c,
    texts: Object.fromEntries(c.texts.map((ref) => [ref.file, texts[ref.text]])),
  }));
}

const named = (components, name) => components.find((c) => c.name === name);

test("lists each sidecar entry with its license text and source offer", (t) => {
  const ffmpeg = named(generate(fixture(t)), "FFmpeg");
  assert.equal(ffmpeg.spdx, "LGPL-2.1-or-later");
  assert.deepEqual(ffmpeg.texts, {
    "ffmpeg/COPYING": "the LGPL text",
    "ffmpeg/SOURCE-OFFER.md": "the source offer",
  });
});

test("fails when a sidecar has no license entry", (t) => {
  const root = fixture(t, {
    "scripts/sidecars.json": { archives: [{ binaries: { ffmpeg: {}, uv: {} } }] },
  });
  assert.throws(() => generate(root), /no license entry for sidecar uv/);
});

test("fails when an impulse response has no license entry", (t) => {
  const root = fixture(t, { "resources/ir/rooms/booth.wav": "RIFF" });
  assert.throws(() => generate(root), /no license entry for resources\/ir\/rooms\/booth\.wav/);
});

test("lists the Rust crates linked into the app, not build or dev dependencies", (t) => {
  const tauri = { name: "tauri", version: "2.1.0", license: "Apache-2.0 OR MIT" };
  const glue = { name: "glue", version: "0.1.0", license: "MIT", transitive: true };
  const root = fixture(t);
  put(root, "bin/cargo", fakeCargo(root, [
    { ...tauri, deps: [glue] },
    glue,
    { name: "tauri-build", version: "2.0.0", license: "MIT", kind: "build" },
    { name: "tempfile", version: "3.0.0", license: "MIT", kind: "dev" },
  ]));
  put(root, "crates/tauri/LICENSE_MIT", "tauri's MIT");
  put(root, "crates/tauri/src/license.rs", "not a license");
  const components = generate(root);
  assert.deepEqual(components.map((c) => c.name), ["FFmpeg", "glue", "tauri"]);
  assert.deepEqual(named(components, "tauri").texts, { LICENSE_MIT: "tauri's MIT" });
  // `glue` publishes no license file: the standard text of its SPDX id stands in.
  assert.deepEqual(named(components, "glue").texts, { "MIT (standard text)": "standard MIT text" });
  assert.equal(named(components, "glue").note, "Authors: Ann");
});

test("fails when a dependency has no license file and no standard text", (t) => {
  const root = fixture(t);
  put(root, "bin/cargo", fakeCargo(root, [{ name: "odd", version: "1.0.0", license: "WTFPL" }]));
  assert.throws(() => generate(root), /no license text for odd 1\.0\.0/);
});

test("lists the npm packages shipped in the interface, not dev dependencies", (t) => {
  const root = fixture(t, {
    "package-lock.json": {
      packages: {
        "": { name: "root" },
        ui: { name: "@dubwren/ui" },
        "node_modules/@dubwren/ui": { link: true },
        "node_modules/react": { version: "19.0.0", license: "MIT" },
        "node_modules/vite": { version: "8.0.0", license: "MIT", dev: true },
      },
    },
    "node_modules/react/LICENSE": "react's MIT",
  });
  const components = generate(root);
  assert.deepEqual(components.map((c) => c.name), ["FFmpeg", "react"]);
  assert.equal(named(components, "react").spdx, "MIT");
  assert.deepEqual(named(components, "react").texts, { LICENSE: "react's MIT" });
});

test("lists an npm package with an entry of its own once, in the installed version", (t) => {
  const entry = { name: "Figtree", npm: "@fontsource/figtree", spdx: "OFL-1.1", licenseFiles: ["figtree/OFL.txt"] };
  const lock = (packages) => ({ "package-lock.json": { packages } });
  const files = {
    "resources/licenses/index.json": { components: [entry] },
    "resources/licenses/figtree/OFL.txt": "Figtree's OFL",
    "scripts/sidecars.json": { archives: [] },
  };
  const installed = { "node_modules/@fontsource/figtree": { version: "5.3.0", license: "OFL-1.1" } };
  const components = generate(fixture(t, { ...files, ...lock(installed) }));
  assert.deepEqual(components.map((c) => [c.name, c.version]), [["Figtree", "5.3.0"]]);
  assert.deepEqual(components[0].texts, { "figtree/OFL.txt": "Figtree's OFL" });
  assert.throws(() => generate(fixture(t, files)), /not installed: @fontsource\/figtree/);
});

test("lists the engine's Python dependencies and the separation engine's", (t) => {
  const root = fixture(t);
  wheel(root, "engine", "soundfile", "License: BSD 3-Clause License", {
    "soundfile-1.0.dist-info/LICENSE": "soundfile's BSD",
    "_soundfile_data/COPYING": "libsndfile's LGPL",
    "soundfile/license.py": "not a license",
  });
  wheel(root, "demucs", "demucs", "License-Expression: MIT", {
    "demucs-1.0.dist-info/licenses/AUTHORS": "Meta",
  });
  const components = generate(root);
  assert.deepEqual(
    components.slice(1).map((c) => [c.group, c.name, c.version, c.spdx]),
    [
      ["Audio engine (Python)", "soundfile", "1.0", "BSD 3-Clause License"],
      ["Separation engine (Python)", "demucs", "1.0", "MIT"],
    ],
  );
  assert.deepEqual(named(components, "soundfile").texts, {
    "soundfile-1.0.dist-info/LICENSE": "soundfile's BSD",
    "_soundfile_data/COPYING": "libsndfile's LGPL",
  });
  assert.deepEqual(named(components, "demucs").texts, {
    "demucs-1.0.dist-info/licenses/AUTHORS": "Meta",
  });
});

test("names the license by its classifier when a wheel puts the whole text in `License:`", (t) => {
  const root = fixture(t);
  const headers =
    "License: Copyright (c) 2001-2002 Enthought, Inc. 2003, SciPy Developers.\n" +
    "Classifier: License :: OSI Approved :: BSD License";
  wheel(root, "engine", "scipy", headers, { "scipy-1.0.dist-info/LICENSE.txt": "SciPy's BSD" });
  assert.equal(named(generate(root), "scipy").spdx, "BSD License");
});
