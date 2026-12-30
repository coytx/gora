//! The deterministic code generator of «Схема», ported from `main/lib/design/codegen`: a design document with boards linked to screens
//! in, the files of a React + Tailwind app out. The same document and options give the same bytes as the TypeScript.
//! `acceptance.ts` is not here (it needs a browser); only the reading of its report is, for the closing gate.
mod bindings;
mod components;
mod css_tw;
mod emit;
mod error;
mod facts;
mod fonts;
mod generate;
mod jsx;
mod outline;
mod tokens;
mod write;

pub use bindings::{API_CLIENT, ActionUse, DataKind, DataUse, Endpoint, action_name_of, api_file, flatten_binds, hook_name_of, parse_endpoint, resource_of, row_type_of};
pub use css_tw::{PLACEMENT_PROPS, TokenHints, arb, class_of, classes_of};
pub use error::CodegenError;
pub use facts::{
    ACCEPTANCE_PATH, CodegenFacts, CodegenRun, DesignFinding, FactsOptions, FrameRender, FrameRenderer, FrameView, MockupApproval, codegen_acceptance_findings, codegen_facts_for,
};
pub use fonts::{ProjectFonts, project_fonts};
pub use generate::{
    CodegenManifest, CodegenOptions, Content, FileKind, GENERATOR_VERSION, GenerateResult, GeneratedFile, GeneratedScreen, GeneratedView, MANIFEST_PATH, ManifestFile, MediaFile, MediaSource, Owner, RouteOf,
    ScreenBoards, Target, default_route, frame_hash, generate, screens_of, sha256_hex, split_screen_key,
};
pub use jsx::{camel, kebab, pascal};
pub use outline::{OUTLINE_LINES, outline_of};
pub use tokens::{TokenSet, build_tokens, token_slug};
pub use write::{WriteReport, read_manifest, write_generated};
