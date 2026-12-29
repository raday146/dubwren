// Build the Settings > Licenses data (SPEC.md §6 R4, §9).
// Usage: node gen-licenses.mjs [repo-root] [out.json]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const out = resolve(process.argv[3] ?? join(root, "ui/src/licenses/generated.json"));

const read = (path) => readFileSync(join(root, path), "utf8");
const json = (path) => JSON.parse(read(path));
const fail = (message) => {
  console.error(`gen-licenses: ${message}`);
  process.exit(1);
};

const run = (command, args) =>
  execFileSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
const LICENSE_NAME = /^(licen[cs]e|copying|notice|unlicense)(?!.*\.(spdx|py|pyc|rs)$)/i;

/** The standard texts for an SPDX expression, for packages that publish no license file. */
function standardTexts(spdx = "") {
  const ids = spdx.split(/ OR | AND |[/()]/).map((id) => id.trim()).filter(Boolean);
  const path = (id) => join("resources/licenses/spdx", `${id}.txt`);
  if (!ids.every((id) => existsSync(join(root, path(id))))) return [];
  return ids.map((id) => [`${id} (standard text)`, read(path(id))]);
}

const texts = [];
const components = [];
/** `files` is [label, contents] pairs; identical texts are stored once. */
function add(component, files) {
  if (files.length === 0) fail(`no license text for ${component.name} ${component.version ?? ""}`);
  const refs = files.map(([file, body]) => {
    let text = texts.indexOf(body);
    if (text < 0) text = texts.push(body) - 1;
    return { file, text };
  });
  components.push({ ...component, texts: refs });
}

/** [name, contents] of the license files directly in `dir`. */
const licenseFilesIn = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && LICENSE_NAME.test(f.name))
    .map((f) => [f.name, readFileSync(join(dir, f.name), "utf8")]);

/** `add` for a package: without a file of its own, the standard texts of its SPDX expression. */
const addPackage = (component, files) =>
  add(component, files.length ? files : standardTexts(component.spdx));

// ── Sidecar, model and IR entries (hand-written) ─────────────────────────────
const entries = json("resources/licenses/index.json").components;
const npm = json("package-lock.json").packages;
for (const { licenseFiles, sourceOffer, sidecars, files, npm: name, ...component } of entries) {
  // An npm package with an entry here (a font) takes its version from the lock.
  if (name) {
    const installed = npm[`node_modules/${name}`];
    if (!installed) fail(`not installed: ${name}`);
    component.version = installed.version;
  }
  const paths = sourceOffer ? [...licenseFiles, sourceOffer] : licenseFiles;
  add(
    { group: "Bundled components", ...component },
    paths.map((path) => [path, read(join("resources/licenses", path))]),
  );
}
for (const archive of json("scripts/sidecars.json").archives) {
  if (archive.shipped === false) continue; // a build tool, not in the app
  for (const binary of Object.keys(archive.binaries)) {
    if (!entries.some((e) => e.sidecars?.includes(binary)))
      fail(`no license entry for sidecar ${binary}`);
  }
}
if (existsSync(join(root, "resources/ir"))) {
  for (const path of readdirSync(join(root, "resources/ir"), { recursive: true })) {
    const ir = `resources/ir/${path}`;
    if (ir.endsWith(".wav") && !entries.some((e) => e.files?.includes(ir)))
      fail(`no license entry for ${ir}`);
  }
}

// ── Rust crates linked into the app ──────────────────────────────────────────
const cargo = JSON.parse(
  run(process.env.CARGO ?? "cargo", [
    ...["metadata", "--format-version", "1", "--locked"],
    ...["--filter-platform", "aarch64-apple-darwin"],
    // The engine ships the dsp-kernels Python extension, which links pyo3 (SPEC §4.8.13).
    ...["--features", "dsp-kernels/py"],
  ]),
);
const nodes = new Map(cargo.resolve.nodes.map((node) => [node.id, node]));
const linked = new Set();
const walk = (id) => {
  if (linked.has(id)) return;
  linked.add(id);
  for (const dep of nodes.get(id).deps) {
    // `kind: null` is a normal dependency; "build" and "dev" ones are not in the binary.
    if (dep.dep_kinds.some((k) => k.kind === null)) walk(dep.pkg);
  }
};
cargo.workspace_members.forEach(walk);
const crates = cargo.packages
  .filter((p) => linked.has(p.id) && !cargo.workspace_members.includes(p.id))
  .sort((a, b) => a.name.localeCompare(b.name));
for (const crate of crates) {
  const files = licenseFilesIn(dirname(crate.manifest_path));
  addPackage(
    {
      group: "App (Rust crates)",
      name: crate.name,
      version: crate.version,
      spdx: crate.license,
      ...(files.length === 0 && { note: `Authors: ${crate.authors.join(", ")}` }),
    },
    files,
  );
}

// ── npm packages bundled into the interface ──────────────────────────────────
for (const [path, pkg] of Object.entries(npm)) {
  if (!path.includes("node_modules/") || pkg.dev || pkg.devOptional || pkg.link) continue;
  if (entries.some((e) => path === `node_modules/${e.npm}`)) continue;
  addPackage(
    {
      group: "Interface (npm packages)",
      name: path.split("node_modules/").pop(),
      version: pkg.version,
      spdx: pkg.license,
    },
    licenseFilesIn(join(root, path)),
  );
}

// ── Python: the dependencies of the audio engine and of the separation engine ──
// Both are installed from their locks, so the texts are the ones in the locked wheels.
const uv = process.env.UV ?? "uv";
const work = join(root, "target/licenses");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

/** Name, version, license and license files of one installed Python package. */
function readDistInfo(site, info) {
  const metadata = readFileSync(join(site, info, "METADATA"), "utf8").split(/\r?\n\r?\n/)[0];
  const header = (name) => metadata.match(new RegExp(`^${name}: (.+)$`, "m"))?.[1].trim();
  const classifier = metadata.match(/^Classifier: License :: (?:.+ :: )?(.+)$/m)?.[1];
  // Old wheels put the whole license text in `License:`; only a short value is a name.
  const short = header("License")?.length <= 40 ? header("License") : undefined;
  const spdx = header("License-Expression") ?? short ?? classifier;
  const files = readFileSync(join(site, info, "RECORD"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.replace(/,[^,]*,[^,]*$/, ""))
    .filter(
      (path) =>
        LICENSE_NAME.test(basename(path)) || /\.dist-info\/licenses\/./.test(path),
    )
    .map((path) => [path, readFileSync(join(site, path), "utf8")]);
  return { name: header("Name"), version: header("Version"), spdx, files };
}

function addPython(group, requirements) {
  const site = join(work, `${basename(requirements)}.site`);
  // torch 2.15 has wheels for macOS 14 and later, the version the app targets.
  process.env.MACOSX_DEPLOYMENT_TARGET = "14.0";
  run(uv, [
    ...["pip", "install", "--quiet", "--target", site, "--require-hashes"],
    // The locks are complete; the separation engine's leaves hf-xet out on purpose.
    ...["--no-deps", "--python-version", "3.12", "--python-platform", "aarch64-apple-darwin"],
    ...["-r", requirements],
  ]);
  const found = readdirSync(site)
    .filter((entry) => entry.endsWith(".dist-info"))
    .map((info) => readDistInfo(site, info))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const { files, ...component } of found) {
    addPackage({ group, ...component }, files);
  }
}

const engineRequirements = join(work, "engine.txt");
run(uv, [
  ...["export", "--quiet", "--project", "engine", "--frozen", "--no-dev", "--no-emit-project"],
  // A path dependency has no hash; its Rust crates are listed above.
  ...["--no-emit-package", "dsp-kernels"],
  ...["-o", engineRequirements],
]);
addPython("Audio engine (Python)", engineRequirements);
for (const lock of readdirSync(join(root, "resources/locks")).filter((f) => f.endsWith(".txt"))) {
  addPython("Separation engine (Python)", join("resources/locks", lock));
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ components, texts }));
