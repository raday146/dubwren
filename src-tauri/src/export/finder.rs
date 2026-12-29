//! "Show in Finder" (SPEC §4.8.9). The opening itself sits behind [`FolderOpener`] so tests
//! never launch Finder; core only ever opens a folder inside the project's stem exports.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Opens a folder in the OS file manager.
pub trait FolderOpener {
    /// # Errors
    /// A user-facing message when the folder cannot be opened.
    fn open(&self, dir: &Path) -> Result<(), String>;
}

/// macOS `open <dir>`.
pub struct Finder;

impl FolderOpener for Finder {
    fn open(&self, dir: &Path) -> Result<(), String> {
        open(Command::new("/usr/bin/open").arg(dir))
    }
}

/// Selects `file` in a Finder window. The caller has checked that it may be shown.
///
/// # Errors
/// A user-facing message when Finder cannot be opened.
pub fn reveal(file: &Path) -> Result<(), String> {
    open(Command::new("/usr/bin/open").arg("-R").arg(file))
}

fn open(command: &mut Command) -> Result<(), String> {
    let status = command
        .status()
        .map_err(|e| format!("Could not open Finder: {e}"))?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| "Could not open Finder.".to_owned())
}

/// `<project>/renders/exports/stems` (SPEC §4.8.3).
#[must_use]
pub fn exports_root(project: &Path) -> PathBuf {
    project.join("renders/exports/stems")
}

/// `dir` made absolute, when it is an existing folder inside the project's stem exports.
fn export_folder(project: &Path, dir: &Path) -> Result<PathBuf, String> {
    let real = dir
        .canonicalize()
        .map_err(|_| "That export folder no longer exists.".to_owned())?;
    let root = exports_root(project)
        .canonicalize()
        .map_err(|_| "This project has no exports yet.".to_owned())?;
    (real.starts_with(&root) && real != root && real.is_dir())
        .then_some(real)
        .ok_or_else(|| "That is not one of this project's export folders.".to_owned())
}

/// Opens an export folder of `project` with `opener`.
///
/// # Errors
/// A user-facing message when `dir` is not an export folder of the project, or cannot be opened.
pub fn show(opener: &dyn FolderOpener, project: &Path, dir: &Path) -> Result<(), String> {
    opener.open(&export_folder(project, dir)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;
    use std::cell::RefCell;
    use std::fs;

    #[derive(Default)]
    struct Recorder(RefCell<Vec<PathBuf>>);

    impl FolderOpener for Recorder {
        fn open(&self, dir: &Path) -> Result<(), String> {
            self.0.borrow_mut().push(dir.to_owned());
            Ok(())
        }
    }

    fn project_with_export(t: &Tmp) -> PathBuf {
        let export = exports_root(&t.0).join("take1");
        fs::create_dir_all(&export).unwrap();
        export
    }

    #[test]
    fn opens_the_export_folder() {
        let t = Tmp::new("finder");
        let export = project_with_export(&t);
        let opener = Recorder::default();
        show(&opener, &t.0, &export).unwrap();
        assert_eq!(*opener.0.borrow(), [export]);
    }

    #[test]
    fn refuses_anything_outside_the_projects_exports() {
        let t = Tmp::new("finder");
        project_with_export(&t);
        let outside = Tmp::new("finder-outside");
        let sneaky = exports_root(&t.0).join("take1/../../../../..");
        let opener = Recorder::default();
        for dir in [
            outside.0.clone(),
            t.0.clone(),
            exports_root(&t.0),
            sneaky,
            exports_root(&t.0).join("missing"),
            PathBuf::from("/"),
        ] {
            assert!(show(&opener, &t.0, &dir).is_err(), "{}", dir.display());
        }
        assert!(opener.0.borrow().is_empty(), "nothing was opened");
    }

    #[test]
    fn a_project_without_exports_has_nothing_to_show() {
        let t = Tmp::new("finder");
        let opener = Recorder::default();
        assert!(show(&opener, &t.0, &t.0.join("renders")).is_err());
    }

    #[test]
    fn an_opener_failure_reaches_the_caller() {
        struct Broken;
        impl FolderOpener for Broken {
            fn open(&self, _: &Path) -> Result<(), String> {
                Err("no Finder".into())
            }
        }
        let t = Tmp::new("finder");
        let export = project_with_export(&t);
        assert_eq!(show(&Broken, &t.0, &export), Err("no Finder".into()));
    }
}
