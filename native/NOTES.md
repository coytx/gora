# gora-core and the window module: notes

- The crates are a port of the TypeScript of this repository: behaviour, files, ids, order and the texts agents read stay the same. The TypeScript stays as the path used while a feature's switch is off.
- Graph builders (filters, grouping, ER, map bundles) do not cross the process boundary: JSON costs more than the work. Only layouts gain, as WASM with its state inside the window.
- Keep the versions of `Cargo.lock`; serde_json's `float_roundtrip` is required.

## Switching to gora-core
- One switch per feature: `scan`, `canvas`, `design`, `files`, `jobs`, `events`, `transcripts`, `paint` = off | shadow | on, default off (`events` has no shadow). All writers of `.gora/design` (features `canvas` and `design`) go to `on` together.
- One database file has one writing process. The sidecar owns `events.db` and `transcripts.db`; `agents.db` stays Node's.
- Without the binary, on Windows, or after repeated failures everything stays on TypeScript, except a store that already moved: that one waits for the sidecar and says so, it never writes to the old place.

## Tests
- Parity tests compare with recordings made from the TypeScript (`/golden`, made by the `*.ts` scripts beside the tests) and with a sample design folder and code tree (`/data/sample-design`, `/data/sample-code`). Without them those cases are skipped.
