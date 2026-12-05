# Changelog

## [v0.1.1]

Unpublished maintenance update to the release candidate.

### Changed

- Restore the documented `Ctrl+Shift+F5` hotkey fallback and cover clearing/blank hotkey preferences with harness tests.
- Refresh `userChrome.css`, `userContent.css`, and Sine-managed styles when a new `about:` document opens, so newly opened pages pick up generated color changes without a manual reload.
- Harden watcher state handoff, file-change batches, directory-stat bounds, and `@import` escape parsing; expand regression coverage.
- Update GitHub Actions to current major versions and require versioned Sine manifests.
- Set `theme.json` version to `0.1.1` and advance `updatedAt`.

### Known limitations

- Runtime compatibility and manual Zen/Sine QA remain unverified; issue #58 stays open.
- No public release has been published or tagged for this version.

## [v0.1.0]

Initial release candidate.

### Included

- Sine mod for watching local CSS files and reloading `userChrome.css` and `userContent.css`.
- Multi-window watcher ownership and cleanup.
- Configurable watch roots, nested directories, exclusions, polling, and debounce.
- Optional Sine-managed style rebuilds.
- Manual reload from the Zen app menu and keyboard shortcut.
- Local diagnostics and automated regression tests.

### Known limitations before publication

- Supported Zen versions and OS combinations must be recorded in the compatibility matrix (issue #58); do not claim compatibility until tested.
- File monitoring is polling-based; a supported cross-platform native watcher API has not been established (issue #13).
- Changed imported CSS is refreshed through its owning stylesheet entrypoint to preserve cascade behavior (issue #14).
- Final app-menu, native file-picker, real filesystem, and Sine runtime smoke tests are required before publishing.
