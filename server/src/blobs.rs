//! Content-addressed blob store: `<data>/blobs/<ab>/<cdef…>` where `abcdef…` is the SHA-256.
//!
//! Writes always go to `<data>/tmp/*.part` first and are atomically renamed into place, so a blob
//! path either does not exist or holds the complete, verified content. Identical content is stored
//! once (dedupe).

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::util::{is_sha256_hex, new_id};

/// Blob store rooted at the app data directory.
#[derive(Debug, Clone)]
pub struct BlobStore {
    blobs: PathBuf,
    tmp: PathBuf,
}

impl BlobStore {
    /// Creates the store (and its directories) under `data_dir`.
    pub fn open(data_dir: &Path) -> io::Result<Self> {
        let blobs = data_dir.join("blobs");
        let tmp = data_dir.join("tmp");
        fs::create_dir_all(&blobs)?;
        fs::create_dir_all(&tmp)?;
        Ok(Self { blobs, tmp })
    }

    /// Final path of a blob. `sha` must be a valid lowercase hex digest.
    pub fn path(&self, sha: &str) -> PathBuf {
        debug_assert!(is_sha256_hex(sha));
        self.blobs.join(&sha[..2]).join(&sha[2..])
    }

    /// Whether the blob is present.
    pub fn exists(&self, sha: &str) -> bool {
        is_sha256_hex(sha) && self.path(sha).is_file()
    }

    /// Size of a present blob.
    pub fn size(&self, sha: &str) -> Option<u64> {
        if !is_sha256_hex(sha) {
            return None;
        }
        fs::metadata(self.path(sha)).ok().map(|m| m.len())
    }

    /// Fresh temporary path on the same filesystem as the store.
    pub fn temp_path(&self) -> PathBuf {
        self.tmp.join(format!("{}.part", new_id("tmp")))
    }

    /// Directory for scratch work (zip extraction, analysis).
    pub fn tmp_dir(&self) -> &Path {
        &self.tmp
    }

    /// Moves a fully written temp file into place. Returns `true` if the blob was new.
    pub fn commit_temp(&self, tmp: &Path, sha: &str) -> io::Result<bool> {
        let dest = self.path(sha);
        if dest.is_file() {
            fs::remove_file(tmp)?;
            return Ok(false);
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(tmp, &dest)?;
        Ok(true)
    }

    /// Stores bytes, returning `(sha256, size)`.
    pub fn put_bytes(&self, bytes: &[u8]) -> io::Result<(String, u64)> {
        let sha = hex::encode(Sha256::digest(bytes));
        if self.exists(&sha) {
            return Ok((sha, bytes.len() as u64));
        }
        let tmp = self.temp_path();
        {
            let mut f = File::create(&tmp)?;
            f.write_all(bytes)?;
            f.sync_all()?;
        }
        self.commit_temp(&tmp, &sha)?;
        Ok((sha, bytes.len() as u64))
    }

    /// Copies a reader into the store, failing with `InvalidData` past `limit` bytes.
    pub fn put_reader(&self, reader: impl Read, limit: u64) -> io::Result<(String, u64)> {
        let tmp = self.temp_path();
        let result = (|| {
            let mut w = HashingWriter::new(File::create(&tmp)?);
            let copied = io::copy(&mut reader.take(limit.saturating_add(1)), &mut w)?;
            if copied > limit {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "entry too large",
                ));
            }
            let (file, sha, size) = w.finish();
            file.sync_all()?;
            Ok((sha, size))
        })();
        match result {
            Ok((sha, size)) => {
                self.commit_temp(&tmp, &sha)?;
                Ok((sha, size))
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                Err(e)
            }
        }
    }
}

impl BlobStore {
    /// Hashes a file that already lives in this store's temp directory and renames it into place.
    pub fn put_owned_temp(&self, tmp: &Path) -> io::Result<(String, u64)> {
        let mut hasher = Sha256::new();
        let size = io::copy(&mut File::open(tmp)?, &mut HashWrite(&mut hasher))?;
        let sha = hex::encode(hasher.finalize());
        self.commit_temp(tmp, &sha)?;
        Ok((sha, size))
    }
}

struct HashWrite<'a>(&'a mut Sha256);

impl Write for HashWrite<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Writer that hashes and counts everything written through it.
pub struct HashingWriter<W> {
    inner: W,
    hasher: Sha256,
    size: u64,
}

impl<W: Write> HashingWriter<W> {
    /// Wraps a writer.
    pub fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            size: 0,
        }
    }

    /// Returns the inner writer, the hex digest and the byte count.
    pub fn finish(self) -> (W, String, u64) {
        (self.inner, hex::encode(self.hasher.finalize()), self.size)
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.size += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_bytes_should_dedupe_identical_content() {
        let dir = tempfile::tempdir().unwrap();
        let store = BlobStore::open(dir.path()).unwrap();
        let (a, _) = store.put_bytes(b"hello").unwrap();
        let (b, _) = store.put_bytes(b"hello").unwrap();
        assert_eq!(a, b);
        assert!(store.path(&a).ends_with(&a[2..]));
        assert!(store.exists(&a));
    }
}
