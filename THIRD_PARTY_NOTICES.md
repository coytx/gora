# Third-party notices

Components bundled into Gora that are distributed under their own licences.

## elkjs 0.9.3

- Purpose: layered layout with compound nodes and orthogonal edge routing for the Structure map and data views (lazy-loaded, renderer only).
- Licence: Eclipse Public License 2.0 (EPL-2.0), https://www.eclipse.org/legal/epl-2.0/
- Source: https://github.com/kieler/elkjs (the Eclipse Layout Kernel, https://github.com/eclipse/elk)
- Used unmodified. The licence text is shipped with the package in `node_modules/elkjs/LICENSE.md`. Source code of the library is available at the URLs above.

## Open Design (nexu-io/open-design), ideas and formats only

- Purpose: the design layer of the Design section (docs/design-contract.md) adapts three ideas: the brand direction fields (six OKLch colours, fonts, mood, references, 3-5 observable rules, a one-sentence summary), the token layers (`identity`, `structure`, `default`, `slot` with an alias) and the five-state coverage of a screen (loading, empty, error, populated, edge).
- Licence: Apache License 2.0, https://www.apache.org/licenses/LICENSE-2.0
- Source: https://github.com/nexu-io/open-design (read at commit 829d4c6, version 0.27.3).
- Nothing was copied verbatim: the field names, types and rules in `src/shared/design.ts` are written anew for Gora's own contract, with this reference as the source of the ideas. No file of that repository is bundled or modified. If a file is ever copied verbatim, its licence text and copyright notice must be kept with it and listed here.
- Not used: the `design-systems/` catalogue (third-party brand descriptions without confirmed brand rights) and the skills with their own licences.

- Craft rules and lint: `src/shared/design-craft.ts` restates the six craft rule files (typography, colour, states, accessibility, motion, anti-AI-slop) in Gora's own words from the upstream `craft/` files (anti-ai-slop upstream is itself adapted from an MIT-licensed source); the lint rules in `src/shared/design-lint.ts` are written anew from the idea of their artifact linter and the CSS token inventory in `src/shared/design-css.ts` from the idea of their component manifest; nothing is copied verbatim.

- Later phases of the design layer (code scan and drift in `src/main/lib/design/scan/`, the layout pipeline in `src/main/lib/design/pipeline/`, the views in `src/renderer/features/structure/design/`, the unique-brand rules in `src/main/lib/design/brand-rules.ts` and `src/shared/design-brand-rules.ts`) are written for Gora and copy nothing from that repository; the ideas they take from it are the ones the paragraphs above list (the craft and anti-slop rules, the five-state coverage, the brand fields). The scan reads the user's own project; its test fixtures (`src/main/lib/design/scan/__fixtures__/`) are small invented projects.
- Fonts: the brand sample page names the font a brand chooses and shows it only if the system has it; no font file is bundled or fetched for it.

## PT Sans (Regular, Bold; latin and cyrillic subsets)

- Purpose: the font of the presentation preview and the PDF export (embedded as base64 in the page, never fetched).
- Licence: SIL Open Font License 1.1, copyright 2009 ParaType Ltd. The licence text is in `src/main/lib/presentations/fonts/OFL.txt`.
- Source: https://fonts.google.com/specimen/PT+Sans (subsets as packaged by https://fontsource.org/fonts/pt-sans). Used unmodified.

## pptxgenjs 4.0.1

- Purpose: writing .pptx files (presentation export, main process; bundled into the server).
- Licence: MIT, https://github.com/gitbrent/PptxGenJS. Its dependency jszip is used under its MIT option (jszip is dual-licensed MIT OR GPL-3.0-or-later); pako is MIT AND Zlib; image-size and queue are MIT.
- Presenton (Apache 2.0, https://github.com/presenton/presenton) was studied for the idea of a model-written outline, layout choice and content pipeline; no code or prompts were copied.

## @figma/rest-api-spec 0.47.0 (development only)

- Purpose: the TypeScript types of the Figma REST API. The canvas importer reads Figma files loosely and does not depend on it at run time; the test fixtures (`src/shared/design-canvas/__tests__/fixtures`) and `figma-source.ts` use its types, so the shape of the fixtures is checked against Figma's own definitions. `import type` only: it is not bundled into the app.
- Licence: MIT (Copyright (c) 2023 Figma), https://github.com/figma/rest-api-spec/blob/main/LICENSE (the file was read in the published package, `node_modules/@figma/rest-api-spec/LICENSE`).
- Source: https://github.com/figma/rest-api-spec

## Juice agent plugin (test fixture only)

- Purpose: `src/main/lib/gora-plugins/ext/__tests__/fixtures/juice-plugin.zip` is a copy of the published Juice agent plugin package, used only by the plugin-install tests. It is not bundled into the app.
- Licence: MIT (declared in the package `plugin.json`).
- Source: https://tryjuice.ai

## Rust crates in gora-core and the window module (`native/`)

- Purpose: `gora-core` (the sidecar in the server image and the desktop app) and the WASM module of the «Схема» section are built from the crates of `native/` (AGPL-3.0-only), which link these crates statically. Versions: `native/Cargo.lock`.
- Licences (every one of them can be combined with AGPL-3.0); where a crate offers a choice, the permissive MIT, Apache-2.0 or Zlib option is used. Source and licence texts: https://crates.io/crates/<name>.
  - MIT OR Apache-2.0: allocator-api2, anyhow, arrayvec, base64, bitflags, block-buffer, bytecount, bytemuck, cfg-if, cpufeatures, crc32fast, crossbeam-deque, crossbeam-epoch, crossbeam-utils, crypto-common, data-url, digest, either, equivalent, errno, fallible-iterator, fallible-streaming-iterator, fastrand, fdeflate, fearless_simd, filtra, filtra_core, filtra_kernels, filtra_types, flate2, font-types, form_urlencoded, getrandom, gif, hashbrown, hashlink, idna, idna_adapter, image-webp, indexmap, itoa, kurbo, libc, log, memmap2, nonmax, notify-types, num-bigint, num-integer, num-traits, once_cell, percent-encoding, png, polycool, psm, quick-error, rayon, rayon-core, read-fonts, regex, regex-automata, regex-syntax, resvg, roxmltree, rustc-hash, serde, serde_core, serde_json, sha1, sha2, simdutf8, simplecss, siphasher, skrifa, smallvec, stable_deref_trait, stacker, static_assertions, svgtypes, tempfile, typenum, unicode-bidi, unicode-script, unicode-segmentation, unicode-vo, unicode-width, url, usvg, utf16_iter, utf8_iter, utf_types, uuid, wasm-bindgen, wasm-bindgen-shared, weezl, write16, wuff
  - MIT: bytes, castaway, color_quant, compact_str, core_maths, cow-utils, float-cmp, fontconfig-parser, fontdb, generic-array, harfrust, imagesize, libm, libsqlite3-sys, mio, nix, oxc_allocator, oxc_ast, oxc_ast_visit, oxc_data_structures, oxc_diagnostics, oxc_ecmascript, oxc_estree, oxc_index, oxc_parser, oxc_regular_expression, oxc_span, oxc_str, oxc_syntax, phf, phf_shared, pico-args, rgb, rusqlite, simd-adler32, skia-bindings, skia-safe, smawk, strict-num, taffy, textwrap, xmlwriter, zmij, zmij_ecma
  - Unicode-3.0: icu_collator, icu_collator_data, icu_collections, icu_locale_core, icu_locale_fallback, icu_locale_fallback_data, icu_normalizer, icu_normalizer_data, icu_properties, icu_properties_data, icu_provider, icu_segmenter, icu_segmenter_data, litemap, potential_utf, tinystr, writeable, yoke, zerofrom, zerotrie, zerovec
  - Unlicense OR MIT: aho-corasick, byteorder-lite, memchr, same-file, walkdir
  - (MIT OR Apache-2.0) AND Unicode-3.0: unicode-id-start, unicode-ident, unicode-normalization
  - ISC: inotify, inotify-sys, untrusted
  - Zlib OR MIT OR Apache-2.0: objc2-core-foundation, objc2-core-services, tinyvec
  - Apache-2.0 WITH LLVM-exception OR MIT OR Apache-2.0: linux-raw-sys, rustix
  - Zlib: foldhash, slotmap, zlib-rs
  - 0BSD OR MIT OR Apache-2.0: adler2
  - Apache-2.0 AND ISC: ring
  - Apache-2.0 OR BSL-1.0: ryu-js
  - BSD-2-Clause: arrayref
  - CC0-1.0: notify
  - CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception: blake3
  - CC0-1.0 OR MIT-0 OR Apache-2.0: constant_time_eq
  - MIT OR Zlib OR Apache-2.0: miniz_oxide, zune-core, zune-jpeg
  - BSD-3-Clause: alloc-no-stdlib, tiny-skia, tiny-skia-path
  - BSD-3-Clause OR MIT: brotli-decompressor
- SQLite (public domain) is compiled in through libsqlite3-sys. ring carries code from BoringSSL (Apache-2.0 and ISC, its `LICENSE` files).
- The painter of gora-core (Linux only) links Skia (BSD-3-Clause, Copyright (c) 2011 Google Inc., https://skia.org/license), prebuilt by the skia-bindings crate, and the system's FreeType and Fontconfig at run time.
- `Math.log`, `Math.sin` and `Math.cos` as V8 computes them are ports of fdlibm (`crates/graph/src/fdlibm.rs`, `crates/canvas/src/jsmath.rs`): Copyright (C) 1993, 2004 by Sun Microsystems, Inc. Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.
- Fonts embedded for design pictures: PT Sans (above) and Geist (Copyright The Geist Project Authors, https://github.com/vercel/geist-font), both SIL Open Font License 1.1, texts in `crates/media/assets/fonts/`.
