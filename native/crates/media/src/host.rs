//! The fonts and the fidelity report of a Figma import, as `gora_canvas::figma::run_pipeline` asks its host for them.
use crate::canvas_png::{BoardCapture, measure_board};
use crate::fidelity::{FidelityInput, run_fidelity};
use crate::google_fonts::{FontEnv, FontFetch, download_google_fonts, project_fonts};
use gora_canvas::figma::{FidelityRequest, FidelityResult, FontResult, FontUse, FrameScore, ImportHost, ImportProgress};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::render::{DocRef, Library, RenderOptions};
use std::path::Path;

pub struct MediaImportHost<'a> {
    pub writer: &'a CanvasWriter,
    pub store: &'a CanvasStore,
    pub fetch: &'a (dyn FontFetch + Sync),
    pub fonts: FontEnv,
    pub browser: Option<&'a (dyn BoardCapture + Sync)>,
    pub progress: &'a (dyn Fn(ImportProgress) + Sync),
}

impl ImportHost for MediaImportHost<'_> {
    fn progress(&self, progress: ImportProgress) {
        (self.progress)(progress);
    }

    fn download_fonts(&self, root: &Path, uses: &[FontUse], progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String> {
        let done = download_google_fonts(self.writer, root, uses, &self.fonts, self.fetch, progress).map_err(|e| e.message)?;
        Ok(FontResult { found: done.found, missing: done.missing })
    }

    fn fidelity(&self, request: FidelityRequest<'_>, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String> {
        let fonts = project_fonts(request.root);
        let media = self.store.media_of_boards(request.root, request.boards).map_err(|e| e.to_string())?;
        let document = request.doc.to_document();
        let library = Library::new(&document.boards);
        let media_of = |src: &str| media.get(src).cloned();
        let options = RenderOptions { doc: Some(DocRef::from(&document)), media: Some(&media_of), fonts: &fonts.families, library: Some(&library), ..RenderOptions::default() };
        let browser = self.browser.map(|b| b as &dyn BoardCapture);
        let frames = request.figma_frames;
        let report = run_fidelity(self.writer, &FidelityInput {
            root: request.root,
            boards: request.boards,
            reference: &|id| (request.reference)(id),
            figma_node: &|id| frames.get(id).copied(),
            measure: &|board| measure_board(board, &options, &fonts.css, browser),
            source: request.source,
            fonts_missing: request.fonts_missing,
            notes: request.notes,
            limit: None,
            now_ms: self.now_ms(),
            progress,
        })
        .map_err(|e| e.message)?;
        let score = |f: &crate::fidelity::FrameFidelity| FrameScore { id: f.id.clone(), name: f.name.clone(), score: f.score, pixel_match: f.pixel_match };
        Ok(FidelityResult { score: report.score, frames: report.frames.iter().map(score).collect() })
    }
}
