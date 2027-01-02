// The parts of the release scripts that need no Mac: the tag and the private folders.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SCRIPTS, "..");
const { version } = JSON.parse(readFileSync(join(ROOT, "src-tauri/tauri.conf.json"), "utf8"));

const run = (script, args, env = {}) =>
  spawnSync(join(SCRIPTS, script), args, { encoding: "utf8", env: { ...process.env, ...env } });

test("a tag that is not the app's version stops the release", () => {
  const checkTag = (tag) => run("release.sh", ["--check-tag"], { RELEASE_TAG: tag });

  assert.equal(checkTag(`v${version}`).status, 0);
  assert.equal(checkTag("").status, 0);
  for (const wrong of ["v0.0.1", version, `v${version}-beta`]) {
    const { status, stderr } = checkTag(wrong);
    assert.equal(status, 1, wrong);
    assert.match(stderr, /the tag is/);
  }
});

test("an ffmpeg that is not from our own release stops the release", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const check = (...archives) => {
    const manifest = join(folder, "sidecars.json");
    writeFileSync(manifest, JSON.stringify({ archives }));
    return run("release.sh", ["--check-tag"], { RELEASE_TAG: "", SIDECARS_MANIFEST: manifest });
  };
  const archive = (url, ...names) => ({
    url,
    binaries: Object.fromEntries(names.map((name) => [name, {}])),
  });
  const ours = "https://github.com/raday146/dubwren/releases/download";
  const uv = archive("https://github.com/astral-sh/uv/releases/download/1/uv.tar.gz", "uv");

  assert.equal(check(archive(`${ours}/ffmpeg-1/a.tar.gz`, "ffmpeg", "ffprobe"), uv).status, 0);
  for (const wrong of [
    [uv],
    [archive("https://github.com/someone/dubwren/releases/download/1/a.tar.gz", "ffmpeg", "ffprobe")],
    [archive(`${ours}/../../../../someone/a/releases/download/1/a.tar.gz`, "ffmpeg", "ffprobe")],
    [archive(`${ours}/1/a.tar.gz`, "ffmpeg"), archive("https://example.com/b.tar.gz", "ffprobe")],
  ]) {
    const { status, stderr } = check(...wrong);
    assert.equal(status, 1, JSON.stringify(wrong));
    assert.match(stderr, /not from a release of raday146\/dubwren/);
  }
});

test("a file that names a private folder stops the release", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const check = (text) => {
    writeFileSync(join(folder, "a.bin"), `\0${text}\0`);
    return run("check-release-app.sh", ["--paths", folder]);
  };

  // In parts, or scripts/check-hardcoded-paths.sh takes this line for such a path.
  const githubs = ["", "Users", "runner", "work", "a.cpp"].join("/");
  assert.equal(check(githubs).status, 0);
  const { status, stdout } = check("/Users/someone/.cargo/registry/a.rs");
  assert.equal(status, 1);
  assert.match(stdout, /\/Users\/someone in .*a\.bin/);
  assert.equal(check(join(ROOT, "target/a.o")).status, 1);
});
