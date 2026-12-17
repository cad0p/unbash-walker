# Changelog

All notable changes to `@cad0p/unbash-walker` are documented in this file.

## [0.1.0] — 2026-08-10

### Added

- First public npm release (`@cad0p/unbash-walker@0.1.0`), published from the standalone repo (post-monorepo-split).

## [Unreleased]

Split out of the cad0p/pi-steering monorepo into its own repository (2026-08-10). Pre-publish package (0.0.0-poc.0).

### Added

- Wrapper registry entries for `timeout` / `gtimeout`, `stdbuf` / `gstdbuf`, and `command`, so `timeout 60 gh pr merge 1` now reveals `gh pr merge 1` instead of only the `timeout` ref. `command -v gh` deliberately reveals no inner `gh`: -v/-V name a lookup and never run it.
- `WrapperSpec`'s passthrough arm gains `leadingPositionals` — how many leading positional words are the wrapper's own values rather than the sub-command (`timeout`'s duration is one). The budget is spent inside the scan, so GNU getopt permutation (`timeout 60 -s KILL gh pr merge 1`) still resolves.

### Changed

- Wrapper lookup is by basename instead of the name as written. For existing users this cuts both ways, and both cut toward showing a guardrail MORE, never less: a path-qualified wrapper now unwraps (`/opt/homebrew/bin/timeout 60 gh …`, `/usr/bin/sudo gh …` — these expanded to nothing before), and a command whose basename matches a wrapper (`./timeout`, `~/bin/sudo`) now unwraps as that wrapper.
- `formatWrapperDisplay` takes its spec from the basename too, but keeps the written name in the display text (`/opt/homebrew/bin/timeout 60 ...`).
- Registry lookups no longer resolve `Object.prototype` members: a command named `toString` used to throw a `TypeError`.
