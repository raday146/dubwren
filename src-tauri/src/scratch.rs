//! Hidden folders for files that are being made (SPEC §4.7.5): each next to where its files go, so
//! that moving them there is a rename. One goes when it is dropped. A crash leaves it behind, in
//! any folder the user chose, so the app keeps a record of each until it is gone, and [`sweep`]
//! removes what a record still names at the next start.
//!
//! The record's file stays locked for as long as its folder is in use. The system drops the lock
//! with the process, however that ends, so a record that can be locked has no owner left: no
//! process id to compare, and a second copy of the app is safe.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use serde_json::{json, Value};

/// Inside a scratch folder, with the text that its record has too: the proof that it is ours.
const MARKER: &str = ".scratch-id";

static NEXT: AtomicU64 = AtomicU64::new(0);

/// The folder of the records, in the app's data.
#[derive(Debug, Clone)]
pub struct Records(pub PathBuf);

/// A folder that this process made and that goes with everything in it when dropped.
pub struct Scratch {
    dir: PathBuf,
    record: PathBuf,
    /// Holds the lock.
    _file: File,
}

impl Scratch {
    /// Makes one inside `folder`, which must exist.
    ///
    /// # Errors
    /// When `folder` is missing or cannot be written to, or the record cannot be.
    pub fn new(records: &Records, folder: &Path) -> io::Result<Self> {
        let folder = folder.canonicalize()?;
        fs::create_dir_all(&records.0)?;
        let since = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
        let since = since.unwrap_or_default().as_nanos();
        loop {
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("{}-{n}", std::process::id());
            let (id, dir) = (
                format!("{name}-{since}"),
                folder.join(format!(".export-{name}")),
            );
            // Before the folder, and under its own name only once it is locked and whole: until
            // then a sweep does not look at it.
            let (draft, record) = (
                records.0.join(format!("{id}.new")),
                records.0.join(format!("{id}.json")),
            );
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&draft)?;
            file.lock()?;
            file.write_all(json!({ "id": id, "folder": dir }).to_string().as_bytes())?;
            fs::rename(&draft, &record)?;
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let scratch = Self {
                        dir,
                        record,
                        _file: file,
                    };
                    fs::write(scratch.dir.join(MARKER), id)?;
                    return Ok(scratch);
                }
                Err(e) => {
                    let _ = fs::remove_file(&record);
                    // One that is there is not ours: a process that crashed had our number.
                    if e.kind() != ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
            }
        }
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // One that stays, on a disk that is gone, keeps its record for the next start.
        if fs::remove_dir_all(&self.dir).is_ok() {
            let _ = fs::remove_file(&self.record);
        }
    }
}

/// Removes the scratch folders that a crash left behind: those with a record that no process
/// holds, and the record's own text inside. Never one by its name alone.
pub fn sweep(records: &Records) {
    let entries = fs::read_dir(&records.0).into_iter().flatten().flatten();
    for record in entries.map(|e| e.path()) {
        if record.extension().is_some_and(|e| e == "json") {
            let _ = sweep_one(&record);
        }
    }
}

fn sweep_one(record: &Path) -> io::Result<()> {
    let file = File::open(record)?;
    match file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(()), // in use, here or in another copy
        Err(TryLockError::Error(e)) => return Err(e),
    }
    let entry: Value = serde_json::from_slice(&fs::read(record)?).unwrap_or_default();
    let (Some(id), Some(dir)) = (entry["id"].as_str(), entry["folder"].as_str()) else {
        return fs::remove_file(record);
    };
    let dir = Path::new(dir);
    if !dir.parent().is_some_and(Path::is_dir) {
        return Ok(()); // a disk that is not connected: another time
    }
    if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        match fs::read_to_string(dir.join(MARKER)) {
            Ok(marker) if marker == id => fs::remove_dir_all(dir)?,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                // It crashed before the marker was written, so it is empty; else it is not ours.
                let _ = fs::remove_dir(dir);
            }
            Ok(_) => {}
            Err(e) => return Err(e),
        }
    }
    fs::remove_file(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;

    fn count(dir: &Path) -> usize {
        fs::read_dir(dir).map_or(0, Iterator::count)
    }

    /// What a crash leaves: everything is still there, and the lock is gone.
    fn crash(scratch: Scratch) -> PathBuf {
        let (dir, record) = (scratch.dir.clone(), scratch.record.clone());
        let text = fs::read(&record).unwrap();
        let kept = dir.with_extension("kept");
        fs::rename(&dir, &kept).unwrap();
        drop(scratch);
        fs::rename(&kept, &dir).unwrap();
        fs::write(record, text).unwrap();
        dir
    }

    #[test]
    fn a_scratch_folder_goes_with_all_it_has_and_leaves_no_record() {
        let (t, records) = (Tmp::new("scratch"), Tmp::new("records"));
        let records = Records(records.0.join("deeper"));
        let scratch = Scratch::new(&records, &t.0).unwrap();
        fs::write(scratch.path().join("half.wav"), "x").unwrap();
        assert_eq!(count(&records.0), 1);
        drop(scratch);
        assert_eq!((count(&t.0), count(&records.0)), (0, 0));
    }

    #[test]
    fn the_next_start_removes_what_a_crash_left_in_any_folder() {
        let (t, other, r) = (Tmp::new("scratch"), Tmp::new("chosen"), Tmp::new("records"));
        let records = Records(r.0.clone());
        for folder in [&t.0, &other.0] {
            let scratch = Scratch::new(&records, folder).unwrap();
            fs::create_dir(scratch.path().join("stems")).unwrap();
            fs::write(scratch.path().join("stems/1.wav"), "half").unwrap();
            crash(scratch);
            fs::write(folder.join("Song.wav"), "the user's").unwrap();
        }
        sweep(&records);
        assert_eq!((count(&t.0), count(&other.0), count(&r.0)), (1, 1, 0));
        assert_eq!(fs::read(other.0.join("Song.wav")).unwrap(), b"the user's");
    }

    #[test]
    fn a_folder_in_use_stays() {
        let (t, r) = (Tmp::new("scratch"), Tmp::new("records"));
        let records = Records(r.0.clone());
        let scratch = Scratch::new(&records, &t.0).unwrap();
        fs::write(scratch.path().join("half.wav"), "x").unwrap();
        sweep(&records);
        assert!(scratch.path().join("half.wav").is_file());
        assert_eq!(count(&r.0), 1);
    }

    #[test]
    fn a_folder_that_only_has_the_name_is_never_touched() {
        let (t, r) = (Tmp::new("scratch"), Tmp::new("records"));
        let records = Records(r.0.clone());
        // No record at all.
        fs::create_dir(t.0.join(".export-1-1")).unwrap();
        // A record, but the folder there now is somebody else's: another marker, or none.
        for marker in [Some("other"), None] {
            let dir = crash(Scratch::new(&records, &t.0).unwrap());
            fs::remove_file(dir.join(MARKER)).unwrap();
            fs::write(dir.join("mine.txt"), "the user's").unwrap();
            if let Some(text) = marker {
                fs::write(dir.join(MARKER), text).unwrap();
            }
        }
        // Or a link to somewhere else.
        let dir = crash(Scratch::new(&records, &t.0).unwrap());
        let real = t.0.join("real");
        fs::rename(&dir, &real).unwrap();
        std::os::unix::fs::symlink(&real, &dir).unwrap();
        sweep(&records);
        assert_eq!(count(&t.0), 5);
        assert!(real.join(MARKER).is_file());
        assert_eq!(count(&r.0), 0, "looked at once");
    }

    #[test]
    fn a_disk_that_is_not_connected_keeps_its_record() {
        let (t, r) = (Tmp::new("scratch"), Tmp::new("records"));
        let records = Records(r.0.clone());
        let disk = t.0.join("disk");
        fs::create_dir(&disk).unwrap();
        crash(Scratch::new(&records, &disk).unwrap());
        fs::rename(&disk, t.0.join("away")).unwrap();
        sweep(&records);
        assert_eq!(count(&r.0), 1);
        fs::rename(t.0.join("away"), &disk).unwrap();
        sweep(&records);
        assert_eq!((count(&disk), count(&r.0)), (0, 0));
    }

    /// The lock against a real process that is killed, not one that ends in order.
    #[test]
    fn a_killed_process_no_longer_holds_its_folder() {
        const RECORDS: &str = "DUBWREN_TEST_SCRATCH_RECORDS";
        const FOLDER: &str = "DUBWREN_TEST_SCRATCH_FOLDER";
        if let (Some(records), Some(folder)) = (std::env::var_os(RECORDS), std::env::var_os(FOLDER))
        {
            let _held = Scratch::new(&Records(records.into()), Path::new(&folder)).unwrap();
            std::thread::sleep(std::time::Duration::from_secs(60));
            return;
        }
        let (t, r) = (Tmp::new("scratch"), Tmp::new("records"));
        let records = Records(r.0.clone());
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "scratch::tests::a_killed_process_no_longer_holds_its_folder",
            ])
            .env(RECORDS, &r.0)
            .env(FOLDER, &t.0)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let there = || {
            let dirs = fs::read_dir(&t.0).unwrap().flatten();
            dirs.map(|e| e.path().join(MARKER)).any(|m| m.is_file())
        };
        while !there() {
            assert!(child.try_wait().unwrap().is_none(), "the child ended");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        sweep(&records);
        assert!(there(), "the other copy of the app is still at work");
        child.kill().unwrap();
        child.wait().unwrap();
        sweep(&records);
        assert_eq!((count(&t.0), count(&r.0)), (0, 0));
    }
}
