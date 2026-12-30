//! The model files: one recognizer ("pack") per group of languages, loaded when its language is first asked for.
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tinyasr::{Files, Models, lid};

/// Probability from which a language nobody expected is believed.
const SURE: f32 = 0.9;
/// `<codes joined by "-">.tzf.gz`, e.g. `en-ru-uk.tzf.gz`.
const SUFFIX: &str = ".tzf.gz";

struct Pack {
    codes: Vec<String>,
    path: PathBuf,
}

pub struct Packs {
    packs: Vec<Pack>,
    vad: Vec<u8>,
    paragraphs: Vec<u8>,
    detector: lid::Model,
    threads: usize,
    /// Most recently used last. A pack takes ~100 MB of memory.
    loaded: Mutex<Vec<(usize, Arc<Models>)>>,
    keep: usize,
}

fn unzip(path: &Path) -> Result<Vec<u8>, String> {
    let named = |e: std::io::Error| format!("{}: {e}", path.display());
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(std::fs::File::open(path).map_err(named)?).read_to_end(&mut out).map_err(named)?;
    Ok(out)
}

/// «ru-RU», «RU» → «ru»; Norwegian Bokmål and Nynorsk are one language in the packs.
pub fn plain(language: &str) -> String {
    let base = language.trim().split(['-', '_']).next().unwrap_or("").to_lowercase();
    match base.as_str() {
        "nb" | "nn" => "no".into(),
        "iw" => "he".into(),
        _ => base,
    }
}

impl Packs {
    /// `dirs`: the first one that has a file wins (the image's own models, then the volume with the other languages).
    pub fn open(dirs: &[PathBuf], threads: usize, keep: usize) -> Result<Packs, String> {
        let find = |name: &str| dirs.iter().map(|d| d.join(name)).find(|p| p.is_file()).ok_or_else(|| format!("no {name} in {dirs:?}"));
        let mut packs: Vec<Pack> = Vec::new();
        for dir in dirs {
            let Ok(entries) = std::fs::read_dir(dir) else { continue };
            let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            paths.sort();
            for path in paths {
                let Some(name) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(SUFFIX)) else { continue };
                let codes: Vec<String> = name.split('-').map(str::to_string).filter(|c| !packs.iter().any(|p| p.codes.contains(c))).collect();
                if !codes.is_empty() {
                    packs.push(Pack { codes, path });
                }
            }
        }
        if packs.is_empty() {
            return Err(format!("no *{SUFFIX} in {dirs:?}"));
        }
        let vad = unzip(&find("silero_vad.onnx.gz")?)?;
        let mut detector = lid::Model::from_bytes(&unzip(&find("tinylid.bin.gz")?)?)?;
        detector.set_vad(&vad)?;
        detector.set_threads(threads);
        Ok(Packs { packs, vad, paragraphs: unzip(&find("tinypar.tpar.gz")?)?, detector, threads, loaded: Mutex::new(Vec::new()), keep: keep.max(1) })
    }

    pub fn languages(&self) -> Vec<&str> {
        self.packs.iter().flat_map(|p| p.codes.iter().map(String::as_str)).collect()
    }

    pub fn has(&self, language: &str) -> bool {
        self.languages().contains(&language)
    }

    /// The language spoken. `prefer`: the ones expected here; another one is believed only when the detector is sure
    /// (on short phrases it takes one Russian sentence in seven for Belarusian, Bulgarian or Ukrainian, and one in forty
    /// when it chooses between Russian and English). None: no speech in the recording.
    pub fn detect(&self, audio: &[f32], prefer: &[String]) -> Option<String> {
        let known = self.languages();
        let preferred: Vec<&str> = known.iter().copied().filter(|l| prefer.iter().any(|a| a == l)).collect();
        let (language, sure) = self.detector.detect(audio, &known)?;
        let language = plain(&language);
        if preferred.is_empty() || preferred.contains(&language.as_str()) || sure >= SURE {
            return Some(language);
        }
        self.detector.detect(audio, &preferred).map(|(language, _)| plain(&language))
    }

    /// The recognizer of a language. Loading takes a part of a second and holds the others back: nobody loads a pack twice.
    pub fn get(&self, language: &str) -> Result<Arc<Models>, String> {
        let at = self.packs.iter().position(|p| p.codes.iter().any(|c| c == language)).ok_or_else(|| format!("no model for «{language}»"))?;
        let mut loaded = self.loaded.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = loaded.iter().position(|(p, _)| *p == at) {
            let entry = loaded.remove(i);
            let models = entry.1.clone();
            loaded.push(entry);
            return Ok(models);
        }
        let mut models = Models::load(Files { asr: &unzip(&self.packs[at].path)?, vad: &self.vad })?;
        models.set_para(Some(&self.paragraphs))?;
        models.set_threads(self.threads);
        let models = Arc::new(models);
        loaded.push((at, models.clone()));
        if loaded.len() > self.keep {
            loaded.remove(0);
        }
        Ok(models)
    }
}

#[cfg(test)]
mod tests {
    use super::plain;

    #[test]
    fn plain_codes() {
        for (given, code) in [("ru-RU", "ru"), (" EN ", "en"), ("pt_BR", "pt"), ("nb-NO", "no"), ("nn", "no"), ("iw", "he"), ("", "")] {
            assert_eq!(plain(given), code);
        }
    }
}
