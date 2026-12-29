//! Dev and packaged builds share no state (SPEC.md §8.1): where each one keeps it. "Dev" is a
//! debug build.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tauri::utils::config::FsScope;
use tauri::{Manager, Runtime};

/// A dev build's redirects of its data and cache folders (tests, the measured install).
pub(crate) const APP_DIR_VAR: &str = "DUBWREN_APP_DIR";

/// `tauri.conf.json`'s identifier: what the packaged app uses.
const IDENTIFIER: &str = "io.github.raday146.dubwren";

/// `src-tauri/` of the checkout a dev build was built from. Empty in a release build, so the
/// shipped app does not carry the path at all (`just check-release`).
pub(crate) const SOURCE_DIR: &str = if cfg!(debug_assertions) {
    env!("CARGO_MANIFEST_DIR")
} else {
    ""
};

/// The identifier that names the app's data and cache folders.
#[must_use]
pub fn identifier(dev: bool) -> String {
    let suffix = if dev { ".dev" } else { "" };
    format!("{IDENTIFIER}{suffix}")
}

/// A developer's redirect (an env var naming a folder or command): dropped by a packaged build,
/// which must not be steered into a dev build's state by its environment.
#[must_use]
pub fn dev_only<T>(value: Option<T>, dev: bool) -> Option<T> {
    value.filter(|_| dev)
}

/// The redirect in `var`, for this build: [`dev_only`] of the environment.
pub(crate) fn dev_env(var: &str) -> Option<OsString> {
    dev_only(std::env::var_os(var), cfg!(debug_assertions))
}

/// `~/Music/Dubwren/Projects` (SPEC.md §4.2), or [`dev_projects`] in a dev build.
pub(crate) fn projects_dir(dev: bool) -> Option<PathBuf> {
    if dev {
        return Some(dev_projects());
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Music/Dubwren/Projects"))
}

/// The folder under `~/Library/Logs`.
pub(crate) fn log_folder(dev: bool) -> &'static str {
    if dev {
        "Dubwren-dev"
    } else {
        "Dubwren"
    }
}

/// [`splitter_dir`] of the running app.
pub(crate) fn app_splitter_dir<R: Runtime>(app: &impl Manager<R>) -> PathBuf {
    let bundled = app.path().resource_dir().unwrap_or_default();
    splitter_dir(&bundled, cfg!(debug_assertions))
}

/// The projects folder of a dev build: `./.dev-data/Projects` of the checkout it was built from.
/// No `..` in it: the asset protocol refuses such a path.
#[must_use]
pub fn dev_projects() -> PathBuf {
    let manifest = Path::new(SOURCE_DIR);
    let repo = manifest.parent().unwrap_or(manifest);
    repo.join(".dev-data/Projects")
}

/// The separation engine: `splitter/` in the bundle's resource folder. A dev build whose folder
/// lacks it uses the one `scripts/fetch-splitter.sh` built in the checkout.
#[must_use]
pub fn splitter_dir(resources: &Path, dev: bool) -> PathBuf {
    let bundled = resources.join("splitter");
    if dev && !bundled.join("files.json").is_file() {
        return Path::new(SOURCE_DIR).join("../target/splitter");
    }
    bundled
}

/// Turns the packaged app's config (`tauri.conf.json`) into a dev build's.
pub fn isolate(config: &mut tauri::Config, dev: bool) {
    if !dev {
        return;
    }
    config.identifier = identifier(dev);
    // Replaced, not extended: a dev webview cannot read the packaged app's projects either.
    // ponytail: the path is used as a glob; a checkout folder with `[`, `*` or `?` needs escaping.
    config.app.security.asset_protocol.scope =
        FsScope::AllowedPaths(vec![dev_projects().join("**")]);
}
