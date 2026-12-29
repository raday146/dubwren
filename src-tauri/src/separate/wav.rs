//! Sample-exact WAV lengths for the finish check (§4.3: stem length matches the source ±1
//! sample). ffprobe only reports seconds, so read the RIFF header ourselves.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

/// Frames (samples per channel) in a PCM/float WAV file.
///
/// # Errors
/// Not a RIFF/WAVE file, or no `fmt ` and `data` chunks.
pub fn frame_count(path: &Path) -> io::Result<u64> {
    let bad = |why: &str| io::Error::new(io::ErrorKind::InvalidData, why.to_owned());
    let mut f = File::open(path)?;
    let file_len = f.metadata()?.len();
    let mut head = [0_u8; 12];
    f.read_exact(&mut head)?;
    if &head[..4] != b"RIFF" || &head[8..] != b"WAVE" {
        return Err(bad("not a WAV file"));
    }
    let mut block_align = 0_u64;
    loop {
        let mut chunk = [0_u8; 8];
        f.read_exact(&mut chunk).map_err(|_| bad("no data chunk"))?;
        let size = u64::from(u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]));
        match &chunk[..4] {
            b"fmt " => {
                let mut fmt = vec![0_u8; usize::try_from(size).map_err(|_| bad("fmt too big"))?];
                f.read_exact(&mut fmt)?;
                if fmt.len() < 14 {
                    return Err(bad("short fmt chunk"));
                }
                block_align = u64::from(u16::from_le_bytes([fmt[12], fmt[13]]));
                if size % 2 == 1 {
                    f.seek(SeekFrom::Current(1))?;
                }
            }
            b"data" => {
                if block_align == 0 {
                    return Err(bad("data before fmt"));
                }
                let pos = f.stream_position()?;
                // A streamed WAV can carry 0xFFFFFFFF; then the file length decides.
                let bytes = if size == u64::from(u32::MAX) {
                    file_len - pos
                } else {
                    size.min(file_len - pos)
                };
                return Ok(bytes / block_align);
            }
            _ => {
                f.seek(SeekFrom::Current(
                    i64::try_from(size + size % 2).map_err(|_| bad("chunk"))?,
                ))?;
            }
        }
    }
}

/// Test helper: a float32 stereo WAV of `frames` frames of low-level noise-free tone.
#[cfg(test)]
pub fn write_test_wav(path: &Path, frames: u32, sr: u32) {
    let data_len = frames * 8;
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16_u32.to_le_bytes());
    out.extend_from_slice(&3_u16.to_le_bytes()); // IEEE float
    out.extend_from_slice(&2_u16.to_le_bytes());
    out.extend_from_slice(&sr.to_le_bytes());
    out.extend_from_slice(&(sr * 8).to_le_bytes());
    out.extend_from_slice(&8_u16.to_le_bytes());
    out.extend_from_slice(&32_u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.resize(out.len() + data_len as usize, 0);
    std::fs::write(path, out).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;

    #[test]
    fn counts_frames_exactly() {
        let t = Tmp::new("wav");
        let p = t.0.join("a.wav");
        write_test_wav(&p, 44_101, 44_100);
        assert_eq!(frame_count(&p).unwrap(), 44_101);
    }

    #[test]
    fn skips_extra_chunks_and_reads_a_real_conformed_header() {
        let t = Tmp::new("wav");
        let p = t.0.join("a.wav");
        write_test_wav(&p, 10, 44_100);
        let mut bytes = std::fs::read(&p).unwrap();
        // Insert a LIST chunk (odd size, padded) between fmt and data.
        let list = [b"LIST".as_slice(), &3_u32.to_le_bytes(), b"abc\0"].concat();
        bytes.splice(36..36, list);
        std::fs::write(&p, bytes).unwrap();
        assert_eq!(frame_count(&p).unwrap(), 10);
    }

    #[test]
    fn rejects_non_wav_and_truncated_data() {
        let t = Tmp::new("wav");
        let p = t.0.join("a.wav");
        std::fs::write(&p, b"definitely not audio").unwrap();
        assert!(frame_count(&p).is_err());
        write_test_wav(&p, 100, 44_100);
        let bytes = std::fs::read(&p).unwrap();
        std::fs::write(&p, &bytes[..bytes.len() - 80]).unwrap();
        assert_eq!(frame_count(&p).unwrap(), 90);
    }
}
