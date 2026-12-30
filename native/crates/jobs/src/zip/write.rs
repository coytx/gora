//! Streaming writer: entries one after another with a data descriptor, deflate or stored, UTF-8 names, ZIP64
//! records when a size, an offset or the entry count needs them.
use super::{U16, U32, dos_date_time};
use crate::error::{Error, Result};
use flate2::{Compress, Compression, FlushCompress, Status};
use std::io::{Read, Write};

/// Types already compressed: stored, not deflated.
const STORED: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "avif", "mp4", "m4v", "mov", "mkv", "webm", "avi", "mp3", "m4a", "aac",
    "ogg", "opus", "flac", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "docx", "xlsx", "pptx", "odt", "ods", "odp",
    "epub", "jar", "apk", "pdf",
];

pub fn stored_by_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| STORED.iter().any(|stored| stored.eq_ignore_ascii_case(ext)))
}

struct Central {
    name: Vec<u8>,
    crc: u32,
    compressed: u64,
    size: u64,
    offset: u64,
    method: u16,
    time: u16,
    date: u16,
    dir: bool,
    mode: u32,
}

#[derive(Default)]
struct Bytes(Vec<u8>);

impl Bytes {
    fn u16(mut self, v: u16) -> Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn u32(mut self, v: u32) -> Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn u64(mut self, v: u64) -> Self {
        self.0.extend_from_slice(&v.to_le_bytes());
        self
    }
    fn raw(mut self, v: &[u8]) -> Self {
        self.0.extend_from_slice(v);
        self
    }
}

fn low(value: u64) -> u32 {
    value.min(U32) as u32
}

pub struct ZipWriter<W: Write> {
    sink: W,
    offset: u64,
    central: Vec<Central>,
    level: u32,
}

fn local_header(name: &[u8], method: u16, time: u16, date: u16, zip64: bool, descriptor: bool) -> Vec<u8> {
    let name_length = name.len().min(0xffff) as u16;
    let header = Bytes::default()
        .u32(0x0403_4b50)
        .u16(if zip64 { 45 } else { 20 })
        .u16(if descriptor { 0x0808 } else { 0x0800 })
        .u16(method)
        .u16(time)
        .u16(date)
        .u32(0)
        // crc and sizes are 0 here (data descriptor), or 0xFFFFFFFF with a ZIP64 extra.
        .u32(if zip64 { U32 as u32 } else { 0 })
        .u32(if zip64 { U32 as u32 } else { 0 })
        .u16(name_length)
        .u16(if zip64 { 20 } else { 0 })
        .raw(name);
    if zip64 { header.u16(1).u16(16).u64(0).u64(0).0 } else { header.0 }
}

impl<W: Write> ZipWriter<W> {
    pub fn new(sink: W, level: u32) -> Self {
        Self { sink, offset: 0, central: Vec::new(), level }
    }

    pub fn written(&self) -> u64 {
        self.offset
    }

    fn write(&mut self, chunk: &[u8]) -> Result<()> {
        self.offset += chunk.len() as u64;
        Ok(self.sink.write_all(chunk)?)
    }

    fn name_fits(name: &[u8]) -> Result<()> {
        if name.len() > 0xffff {
            return Err(Error::Other("a name too long for a ZIP archive".into()));
        }
        Ok(())
    }

    /// An (empty) directory entry; `name` without the trailing slash.
    pub fn add_directory(&mut self, name: &str, mtime_ms: f64) -> Result<()> {
        let name = format!("{}/", name.trim_end_matches('/')).into_bytes();
        Self::name_fits(&name)?;
        let (time, date) = dos_date_time(mtime_ms);
        let start = self.offset;
        self.write(&local_header(&name, 0, time, date, false, false))?;
        self.central.push(Central { name, crc: 0, compressed: 0, size: 0, offset: start, method: 0, time, date, dir: true, mode: 0o40755 });
        Ok(())
    }

    /// A file read once from `source`; `size` is the expected length (ZIP64 when it nears 4 GiB). `step` sees
    /// every chunk that was read and may stop the archive.
    pub fn add_file(
        &mut self,
        name: &str,
        source: &mut dyn Read,
        size: u64,
        mtime_ms: f64,
        mode: u32,
        step: &mut dyn FnMut(u64) -> Result<()>,
    ) -> Result<()> {
        let store = stored_by_name(name);
        let name = name.as_bytes().to_vec();
        Self::name_fits(&name)?;
        let method = if store { 0 } else { 8 };
        let (time, date) = dos_date_time(mtime_ms);
        let start = self.offset;
        // Decided before the bytes, so a file that grows past 4 GiB while it is read fails loudly.
        let zip64 = size >= 0xf000_0000;
        self.write(&local_header(&name, method, time, date, zip64, true))?;
        let mut crc = crc32fast::Hasher::new();
        let (mut read_total, mut compressed) = (0u64, 0u64);
        let mut deflate = (!store).then(|| Compress::new(Compression::new(self.level), false));
        let mut input = vec![0u8; 64 * 1024];
        let mut output = Vec::with_capacity(64 * 1024);
        loop {
            let read = match source.read(&mut input) {
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            crc.update(&input[..read]);
            read_total += read as u64;
            let finish = read == 0;
            match &mut deflate {
                None => {
                    compressed += read as u64;
                    self.write(&input[..read])?;
                }
                Some(deflate) => {
                    let mut pending = &input[..read];
                    loop {
                        output.clear();
                        let before = deflate.total_in();
                        let flush = if finish { FlushCompress::Finish } else { FlushCompress::None };
                        let status = deflate.compress_vec(pending, &mut output, flush).map_err(|error| Error::Other(error.to_string()))?;
                        pending = &pending[(deflate.total_in() - before) as usize..];
                        compressed += output.len() as u64;
                        self.write(&output)?;
                        let full = output.len() == output.capacity();
                        if status == Status::StreamEnd || (!finish && pending.is_empty() && !full) {
                            break;
                        }
                    }
                }
            }
            if finish {
                break;
            }
            step(read as u64)?;
        }
        if !zip64 && (read_total >= U32 || compressed >= U32) {
            return Err(Error::Other("file grew past 4 GiB while being archived".into()));
        }
        let crc = crc.finalize();
        let descriptor = Bytes::default().u32(0x0807_4b50).u32(crc);
        let descriptor = if zip64 {
            descriptor.u64(compressed).u64(read_total)
        } else {
            descriptor.u32(low(compressed)).u32(low(read_total))
        };
        self.write(&descriptor.0)?;
        let mode = 0o100_000 | (mode & 0o777);
        self.central.push(Central { name, crc, compressed, size: read_total, offset: start, method, time, date, dir: false, mode });
        Ok(())
    }

    /// Writes the central directory and returns the sink.
    pub fn finish(mut self) -> Result<W> {
        let directory_start = self.offset;
        for entry in std::mem::take(&mut self.central) {
            let needs64 = entry.size >= U32 || entry.compressed >= U32 || entry.offset >= U32;
            let fields: Vec<u64> = [entry.size, entry.compressed, entry.offset].into_iter().filter(|v| *v >= U32).collect();
            let extra = if needs64 {
                fields.iter().fold(Bytes::default().u16(1).u16((fields.len() * 8) as u16), |extra, v| extra.u64(*v)).0
            } else {
                Vec::new()
            };
            let header = Bytes::default()
                .u32(0x0201_4b50)
                .u16((3 << 8) | 45) // made by Unix, spec 4.5
                .u16(if needs64 { 45 } else { 20 })
                .u16(if entry.dir { 0x0800 } else { 0x0808 })
                .u16(entry.method)
                .u16(entry.time)
                .u16(entry.date)
                .u32(entry.crc)
                .u32(low(entry.compressed))
                .u32(low(entry.size))
                .u16(entry.name.len() as u16)
                .u16(extra.len() as u16)
                .u16(0)
                .u16(0)
                .u16(0)
                .u32((entry.mode << 16) | if entry.dir { 0x10 } else { 0 })
                .u32(low(entry.offset))
                .raw(&entry.name)
                .raw(&extra);
            self.write(&header.0)?;
            self.central.push(entry);
        }
        let directory_size = self.offset - directory_start;
        let count = self.central.len() as u64;
        if count >= U16 || directory_start >= U32 || directory_size >= U32 {
            let end64 = self.offset;
            let record = Bytes::default()
                .u32(0x0606_4b50)
                .u64(44)
                .u16((3 << 8) | 45)
                .u16(45)
                .u32(0)
                .u32(0)
                .u64(count)
                .u64(count)
                .u64(directory_size)
                .u64(directory_start)
                .u32(0x0706_4b50)
                .u32(0)
                .u64(end64)
                .u32(1);
            self.write(&record.0)?;
        }
        let end = Bytes::default()
            .u32(0x0605_4b50)
            .u16(0)
            .u16(0)
            .u16(count.min(U16) as u16)
            .u16(count.min(U16) as u16)
            .u32(low(directory_size))
            .u32(low(directory_start))
            .u16(0);
        self.write(&end.0)?;
        self.sink.flush()?;
        Ok(self.sink)
    }
}
