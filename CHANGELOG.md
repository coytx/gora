# Changelog

All notable changes to Gora are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [Unreleased]

Nothing yet.

## [0.0.115] - 2026-12-08

### Fixed
- The Intel Mac build did not start ("incompatible architecture (have 'arm64', need 'x86_64')"): its native modules
  (better-sqlite3, node-pty) had been compiled for Apple Silicon. Each Mac architecture is now built on a runner of its
  own CPU, and the release job fails if any native file in a packaged app is for another CPU.
- The Windows installer now lets you choose its language (all 12 interface languages), instead of silently following
  the system language.

### Added
- The first-run wizard starts with a language picker; the default is the system language.
- The release workflow can sign the Windows installers (a certificate in `WIN_CSC_LINK`, Azure Artifact Signing, or
  SignPath) when the secrets exist. Builds stay unsigned otherwise.

## [0.0.114] - 2026-12-05

### Added
- First public release: the desktop app (macOS arm64 and Intel, Windows x64, Linux x64 AppImage and deb), the headless
  server (Docker image `ghcr.io/coytx/gora-server`), the web client, the plugin system, and 12 interface languages.
  The Android source is in `android/`; no Android build is published yet.
- Licensed under AGPL-3.0-only, with a commercial licence available ([COMMERCIAL.md](COMMERCIAL.md)).
- Release automation: a version tag builds the installers on GitHub Actions and attaches them, with SHA256SUMS, to the
  GitHub Release, and publishes the server image.

### Known limitations
- The installers are not signed with a paid certificate: macOS asks for "Open Anyway" (or `xattr -dr com.apple.quarantine`)
  and Windows SmartScreen asks for "More info, Run anyway". See the release notes for the steps.
- The in-app updater does not follow GitHub Releases; update by installing the newer release.
