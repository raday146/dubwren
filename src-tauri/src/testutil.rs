//! Scratch dirs and stand-in programs for tests.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// A unique scratch dir under the OS temp dir, removed on drop.
pub struct Tmp(pub PathBuf);

/// Makes names unique within the process. A clock reading is not enough: macOS reports time in
/// whole microseconds, so tests that start together got the same folder and deleted each
/// other's files (`DirectoryNotEmpty`).
static NEXT: AtomicU64 = AtomicU64::new(0);

impl Tmp {
    pub fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "dubwren-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        // macOS temp dirs are symlinks (/var -> /private/var); tests compare real paths.
        Self(fs::canonicalize(dir).unwrap())
    }
}

impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn write_exec(path: &Path, body: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(test)]
mod tests {
    use super::Tmp;

    #[test]
    fn scratch_dirs_made_at_the_same_moment_are_distinct() {
        // Regression: names built from the clock collided on macOS (microsecond clock), so two
        // tests shared one folder and one's cleanup hit the other's files (DirectoryNotEmpty).
        let handles: Vec<_> = (0..64)
            .map(|_| std::thread::spawn(|| Tmp::new("same-moment").0.clone()))
            .collect();
        let mut dirs: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        dirs.sort();
        dirs.dedup();
        assert_eq!(dirs.len(), 64);
    }
}
