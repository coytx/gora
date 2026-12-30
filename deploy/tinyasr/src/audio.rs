//! Any recording → 16 kHz mono samples. A plain 16 kHz WAV (the phone's live dictation) is read here, the rest by ffmpeg.
use std::{io::Write, process::Stdio, time::Duration};

const RATE: u32 = tinyasr::SAMPLE_RATE;
const DECODE_LIMIT: Duration = Duration::from_secs(60);

pub fn pcm16(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect()
}

/// The samples of a 16 kHz mono PCM16 WAV; None for any other file.
fn plain_wav(data: &[u8]) -> Option<Vec<f32>> {
    if data.get(..4)? != b"RIFF" || data.get(8..12)? != b"WAVE" {
        return None;
    }
    let (mut at, mut fits) = (12usize, false);
    loop {
        let id = data.get(at..at + 4)?;
        let size = u32::from_le_bytes(data.get(at + 4..at + 8)?.try_into().ok()?) as usize;
        let body = at + 8;
        if id == b"fmt " {
            let f = data.get(body..body + 16)?;
            fits = u16::from_le_bytes([f[0], f[1]]) == 1 && u16::from_le_bytes([f[2], f[3]]) == 1 && u32::from_le_bytes([f[4], f[5], f[6], f[7]]) == RATE && u16::from_le_bytes([f[14], f[15]]) == 16;
        } else if id == b"data" {
            return fits.then(|| pcm16(&data[body..body.saturating_add(size).min(data.len())]));
        }
        at = body.checked_add(size)?.checked_add(size & 1)?;
    }
}

pub async fn decode(data: Vec<u8>) -> Result<Vec<f32>, String> {
    if let Some(samples) = plain_wav(&data) {
        return Ok(samples);
    }
    // Through a file, not a pipe: an MP4 often keeps its index at the end, and ffmpeg has to go back to the start.
    let mut file = tempfile::NamedTempFile::new().map_err(|e| format!("temporary file: {e}"))?;
    file.write_all(&data).map_err(|e| format!("temporary file: {e}"))?;
    let run = tokio::process::Command::new("ffmpeg")
        .args(["-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-i"])
        .arg(file.path())
        .args(["-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let done = tokio::time::timeout(DECODE_LIMIT, run).await.map_err(|_| "decoding took too long".to_string())?.map_err(|e| format!("ffmpeg: {e}"))?;
    if !done.status.success() || done.stdout.is_empty() {
        return Err("the recording could not be decoded".into());
    }
    Ok(pcm16(&done.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
        let mut out = b"RIFF\0\0\0\0WAVELIST\x03\0\0\0abc\0fmt \x10\0\0\0\x01\0".to_vec();
        out.extend(channels.to_le_bytes());
        out.extend(rate.to_le_bytes());
        out.extend((rate * 2).to_le_bytes());
        out.extend([2, 0, 16, 0]);
        out.extend(b"data");
        out.extend(((samples.len() * 2) as u32).to_le_bytes());
        out.extend(samples.iter().flat_map(|s| s.to_le_bytes()));
        out
    }

    #[test]
    fn reads_only_what_it_understands() {
        assert_eq!(plain_wav(&wav(16_000, 1, &[0, 16384, -32768])), Some(vec![0.0, 0.5, -1.0]));
        assert_eq!(plain_wav(&wav(48_000, 1, &[1])), None);
        assert_eq!(plain_wav(&wav(16_000, 2, &[1, 1])), None);
        assert_eq!(plain_wav(b"OggS and so on"), None);
        assert_eq!(plain_wav(&wav(16_000, 1, &[1])[..50]), None);
        // A length of the whole stream unknown to the writer (0xffffffff): what is there is taken.
        let mut open = wav(16_000, 1, &[16384]);
        let at = open.len() - 6;
        open[at..at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(plain_wav(&open), Some(vec![0.5]));
    }
}
