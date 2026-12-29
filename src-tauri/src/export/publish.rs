//! New files only (SPEC §4.7.5): an export is made in a [`crate::scratch::Scratch`] folder next to
//! where it goes, and each finished file or folder then takes the first free name: "X", "X (2)",
//! "X (3)". Nothing that is there is ever replaced, also when two exports end at the same moment.

use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};
use std::os::unix::ffi::OsStrExt as _;
use std::path::{Path, PathBuf};

/// Removes a file or folder that [`publish`] gave.
pub fn withdraw(made: &Path) {
    let _ = if made.is_dir() {
        fs::remove_dir_all(made)
    } else {
        fs::remove_file(made)
    };
}

/// A rename that fails with `AlreadyExists` when `to` is there: one step of the file system.
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    let path = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(io::Error::from);
    let (from, to) = (path(from)?, path(to)?);
    // SAFETY: two strings that end in a zero and live through the call.
    match unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// The same for a disk without such a rename (exFAT, some file servers): an empty stand-in claims
/// the name, or fails because something is there, a broken link included. The rename then replaces
/// our own stand-in: a folder one only while it is still empty. A crash between the two steps
/// leaves the empty stand-in; it cannot be told from a file of the user's, so nothing removes it.
fn claim_and_rename(from: &Path, to: &Path) -> io::Result<()> {
    let is_dir = fs::metadata(from)?.is_dir();
    if is_dir {
        fs::create_dir(to)?;
    } else {
        OpenOptions::new().write(true).create_new(true).open(to)?;
    }
    fs::rename(from, to).inspect_err(|_| {
        let _ = if is_dir {
            fs::remove_dir(to)
        } else {
            fs::remove_file(to)
        };
    })
}

fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    match rename_new(from, to) {
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) => {
            claim_and_rename(from, to)
        }
        done => done,
    }
}

/// Moves the finished `from` (a file, or a folder) into `folder` as `<name><ending>`, or with the
/// first free number. `from` must be on the same volume. Returns where it is now.
///
/// # Errors
/// When it cannot be written; then `folder` is as it was.
pub fn publish(from: &Path, folder: &Path, name: &str, ending: &str) -> io::Result<PathBuf> {
    publish_with(move_new, from, folder, name, ending)
}

fn publish_with(
    move_new: fn(&Path, &Path) -> io::Result<()>,
    from: &Path,
    folder: &Path,
    name: &str,
    ending: &str,
) -> io::Result<PathBuf> {
    for n in 1_u32.. {
        let to = folder.join(match n {
            1 => format!("{name}{ending}"),
            _ => format!("{name} ({n}){ending}"),
        });
        match move_new(from, &to) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            done => return done.map(|()| to),
        }
    }
    unreachable!("some number is free")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::{Records, Scratch};
    use crate::testutil::Tmp;
    use std::collections::BTreeSet;
    use std::os::unix::fs::symlink;
    use std::sync::Barrier;
    use std::thread;

    type Move = fn(&Path, &Path) -> io::Result<()>;
    /// What the disk does by itself, and the way for one that cannot.
    const WAYS: [Move; 2] = [move_new, claim_and_rename];

    fn scratch(folder: &Path) -> Scratch {
        Scratch::new(
            &Records(std::env::temp_dir().join("dubwren-test-records")),
            folder,
        )
        .unwrap()
    }

    fn file(scratch: &Scratch, body: &str) -> PathBuf {
        let path = scratch.path().join("x");
        fs::write(&path, body).unwrap();
        path
    }

    fn listing(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_taken_name_gets_a_number_and_what_was_there_stays() {
        for way in WAYS {
            let t = Tmp::new("publish");
            fs::write(t.0.join("Song.wav"), "the user's").unwrap();
            symlink("/nowhere", t.0.join("Song (2).wav")).unwrap();
            let made_in = scratch(&t.0);
            let made = publish_with(way, &file(&made_in, "new"), &t.0, "Song", ".wav").unwrap();
            assert_eq!(made, t.0.join("Song (3).wav"));
            // Finder's names ignore case, on most disks.
            fs::write(t.0.join("loud.WAV"), "the user's").unwrap();
            publish_with(way, &file(&made_in, "new"), &t.0, "Loud", ".wav").unwrap();
            assert_eq!(fs::read(t.0.join("loud.WAV")).unwrap(), b"the user's");
            assert_eq!(fs::read(t.0.join("Song.wav")).unwrap(), b"the user's");
            assert_eq!(fs::read(made).unwrap(), b"new");
        }
    }

    #[test]
    fn a_folder_never_joins_one_that_is_there() {
        for way in WAYS {
            let t = Tmp::new("publish-dir");
            fs::create_dir(t.0.join("Song (Stems)")).unwrap();
            let made_in = scratch(&t.0);
            let stems = made_in.path().join("stems");
            fs::create_dir(&stems).unwrap();
            fs::write(stems.join("bass.wav"), "b").unwrap();
            let made = publish_with(way, &stems, &t.0, "Song (Stems)", "").unwrap();
            assert_eq!(made, t.0.join("Song (Stems) (2)"));
            assert_eq!(listing(&made), ["bass.wav"]);
            assert!(listing(&t.0.join("Song (Stems)")).is_empty());
        }
    }

    #[test]
    fn exports_that_end_at_the_same_moment_all_get_a_name() {
        const EXPORTS: usize = 16;
        for way in WAYS {
            for _ in 0..20 {
                let t = Tmp::new("publish-race");
                let start = Barrier::new(EXPORTS);
                let made: Vec<(usize, PathBuf)> = thread::scope(|s| {
                    let all: Vec<_> = (0..EXPORTS)
                        .map(|i| {
                            let (t, start) = (&t, &start);
                            s.spawn(move || {
                                let made_in = scratch(&t.0);
                                let from = file(&made_in, &i.to_string());
                                start.wait();
                                (i, publish_with(way, &from, &t.0, "Song", ".wav").unwrap())
                            })
                        })
                        .collect();
                    all.into_iter().map(|h| h.join().unwrap()).collect()
                });
                let paths: BTreeSet<_> = made.iter().map(|(_, p)| p).collect();
                assert_eq!(paths.len(), EXPORTS);
                for (i, path) in &made {
                    assert_eq!(fs::read_to_string(path).unwrap(), i.to_string());
                }
                assert_eq!(listing(&t.0).len(), EXPORTS, "no scratch folder is left");
            }
        }
    }

    #[test]
    fn a_move_that_fails_gives_its_name_back() {
        for way in WAYS {
            let t = Tmp::new("publish-fail");
            assert!(publish_with(way, &t.0.join("missing"), &t.0, "Song", ".wav").is_err());
            assert!(listing(&t.0).is_empty());
        }
    }
}
