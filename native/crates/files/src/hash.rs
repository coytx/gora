//! SHA-256 of bytes, streams and files (hex, as `node:crypto` prints it).
// ring rather than sha2: its x86-64 assembly is about as fast as the OpenSSL Node hashes with, and a pass is mostly hashing.
use ring::digest::{Context, SHA256, digest};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[usize::from(byte >> 4)] as char);
        out.push(DIGITS[usize::from(byte & 15)] as char);
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex(digest(&SHA256, data).as_ref())
}

/// A long hash pauses after this many bytes, so that the holder of a lock can serve whoever waits.
pub const PIECE: usize = 4 << 20;

/// Hashes a stream through one buffer of `chunk` bytes.
pub fn sha256_reader(reader: &mut impl Read, chunk: usize) -> io::Result<String> {
    sha256_pieces(reader, chunk, &mut || {})
}

/// `sha256_reader` that calls `between` after every `PIECE` bytes.
pub fn sha256_pieces(reader: &mut impl Read, chunk: usize, between: &mut dyn FnMut()) -> io::Result<String> {
    let mut since = 0;
    let mut hash = Context::new(&SHA256);
    let mut buffer = vec![0u8; chunk.max(1)];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return Ok(hex(hash.finish().as_ref())),
            Ok(read) => {
                hash.update(&buffer[..read]);
                since += read;
                if since >= PIECE {
                    since = 0;
                    between();
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}

/// `hashFileSync` / `hashFile` of the asset store: any size, one 1 MiB buffer.
pub fn hash_file(path: &Path) -> io::Result<String> {
    sha256_reader(&mut File::open(path)?, 1024 * 1024)
}

/// The version token of an indexed file: `sha256(statToken + ':' + sha256)`.
pub fn version_of(stat_token: &str, sha256: &str) -> String {
    sha256_hex(format!("{stat_token}:{sha256}").as_bytes())
}
