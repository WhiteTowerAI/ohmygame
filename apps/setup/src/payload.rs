//! The package, appended to the installer by scripts/setup.ts:
//!
//!   [the program][package: tar, zstd][meta: JSON][meta's length: u32 LE][package's length: u64 LE]["OMGSETUP"]
//!
//! An installer without one (a plain `cargo build`) can still uninstall, which is what uninstall.exe is: the
//! program part alone.

use serde::Deserialize;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

const MAGIC: &[u8; 8] = b"OMGSETUP";
const TRAILER: u64 = 4 + 8 + 8;

#[derive(Deserialize, Clone)]
pub struct Meta {
    /// The package's version (its lib/omg/VERSION).
    pub version: String,
    /// What it takes on disk once unpacked, in bytes.
    pub size: u64,
}

pub struct Payload {
    pub meta: Meta,
    /// Where the program ends and the package starts.
    pub start: u64,
    pub length: u64,
}

pub fn read(exe: &Path) -> io::Result<Option<Payload>> {
    let mut file = File::open(exe)?;
    let total = file.metadata()?.len();
    if total < TRAILER {
        return Ok(None);
    }
    let mut trailer = [0u8; TRAILER as usize];
    file.seek(SeekFrom::Start(total - TRAILER))?;
    file.read_exact(&mut trailer)?;
    if &trailer[12..] != MAGIC {
        return Ok(None);
    }
    let meta_length = u32::from_le_bytes(trailer[..4].try_into().unwrap()) as u64;
    let length = u64::from_le_bytes(trailer[4..12].try_into().unwrap());
    let start = total
        .checked_sub(TRAILER + meta_length + length)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "the installer is damaged"))?;
    let mut meta = vec![0; meta_length as usize];
    file.seek(SeekFrom::Start(start + length))?;
    file.read_exact(&mut meta)?;
    let meta = serde_json::from_slice(&meta).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(Some(Payload { meta, start, length }))
}

/// Counts what has been read, for progress.
struct Counted<R> {
    inner: R,
    read: u64,
    total: u64,
    report: Box<dyn FnMut(f64) + Send>,
    last: u64,
}

impl<R: Read> Read for Counted<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buffer)?;
        self.read += count as u64;
        if self.read - self.last > self.total / 200 + 1 {
            self.last = self.read;
            (self.report)(self.read as f64 / self.total.max(1) as f64);
        }
        Ok(count)
    }
}

/// Unpacks the package into `into`, reporting how far it is from 0 to 1.
pub fn unpack(exe: &Path, payload: &Payload, into: &Path, report: impl FnMut(f64) + Send + 'static) -> io::Result<()> {
    let mut file = File::open(exe)?;
    file.seek(SeekFrom::Start(payload.start))?;
    let counted = Counted { inner: BufReader::with_capacity(1 << 20, file.take(payload.length)), read: 0, total: payload.length, report: Box::new(report), last: 0 };
    let decoder = ruzstd::decoding::StreamingDecoder::new(counted).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
    let mut archive = tar::Archive::new(BufReader::with_capacity(1 << 20, decoder));
    for entry in archive.entries()? {
        entry?.unpack_in(into)?;
    }
    Ok(())
}

/// Writes the program without the package to `to`: what uninstall.exe is.
pub fn write_program(exe: &Path, payload: &Payload, to: &Path) -> io::Result<()> {
    io::copy(&mut File::open(exe)?.take(payload.start), &mut File::create(to)?)?;
    Ok(())
}
