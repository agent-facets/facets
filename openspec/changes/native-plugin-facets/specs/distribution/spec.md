## ADDED Requirements

### Requirement: Native-bearing releases use archive format 0.3

A facet whose manifest declares `plugins` SHALL be built as archive format `0.3`. Its build manifest SHALL carry `native.digest` and SHALL NOT carry a legacy `assets` map. A facet without `plugins` SHALL still be built as `0.2` with no `native` member. The `0.3` format SHALL NOT be a member of the supported set a pre-native consumer reports, so an older consumer rejects it as unsupported rather than installing a facet with its native payload dropped. A `0.2` archive or a legacy manifest that declares `plugins` SHALL be rejected.

#### Scenario: Plugin facet emits 0.3

- **WHEN** a facet that declares `plugins.claude-code` is built
- **THEN** `build-manifest.json` SHALL have `facetVersion` `0.3` and a `native.digest`

#### Scenario: Plugin-free facet is unchanged

- **WHEN** a facet with no `plugins` is built
- **THEN** `build-manifest.json` SHALL have `facetVersion` `0.2` and no `native` member

#### Scenario: A 0.2 archive cannot claim plugins

- **WHEN** an archive of format `0.2` embeds a manifest that declares `plugins`
- **THEN** verification SHALL fail with an error at `facet.json.plugins`

### Requirement: The native digest binds descriptor, modes and bytes

The native digest SHALL be the SHA-256 of the canonical JSON of the plugin descriptor with adapters and files sorted, each file's declared mode, and each file's verified content hash, recorded as `sha256:<hex>`. Modes SHALL be `755` for a declared executable and `644` otherwise. A verifier SHALL recompute the digest from the embedded manifest and per-file hashes and SHALL reject an archive whose recorded digest differs. Each `executables` entry SHALL be an exact member of the same adapter's `files`, listed once. Plugin files SHALL be archive-only entries and SHALL NOT appear as loose assets. In a manifest that declares a nonempty `plugins`, top-level `files` SHALL NOT be `plugins` or resolve under `plugins/`; a manifest without plugins SHALL keep accepting such paths as archive-only entries, and an explicit empty `plugins` object SHALL be invalid.

#### Scenario: Tampered mode declaration

- **WHEN** an executable declaration is added to the embedded manifest after the build
- **THEN** the recomputed native digest SHALL differ and verification SHALL fail at `build-manifest.json.native.digest`

#### Scenario: Executable is not a declared file

- **WHEN** `executables` names a path absent from `files`
- **THEN** the archive plan SHALL fail with `plugin-executable-not-file`

### Requirement: Public release is gated on the reader and the registry

Native-bearing releases SHALL NOT be published to the public registry until the protocol package that reads `0.3` is published on npm (protocol `0.33.0`) and the registry accepts it. The native CLI release SHALL follow that publication. Documentation SHALL name these two gates and SHALL NOT claim a public release before they are met. The local registry preview that publishes, reads and rejects a corrupted native archive SHALL be described as a local test only.

#### Scenario: Rollout order is stated

- **WHEN** the change's tasks are read
- **THEN** they SHALL order the protocol npm release before the registry release before the CLI release
