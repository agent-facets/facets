# 0001. Native facet archive release (format 0.3)

Status: accepted

## Context

Facets ship loose text assets in archive formats 0.1 and 0.2. A facet can now
also ship a native plugin payload per adapter. The payload must be verified
with the same trust model as loose files, must never be materialized as a loose
asset, and must not be silently dropped by a consumer that does not understand it.

## Decisions

**Membership.** The embedded `facet.json` is the only membership trust root.
It declares `plugins[adapter] = { files: string[], executables?: string[] }`;
paths are relative to the implicit `plugins/<adapter>/`. `planArchiveEntries`
derives `plugins/<adapter>/<path>` as existing `archive-only` entries, so the
engine's asset plan keeps classifying them as archive-only and the loose-asset
materialization switch stays closed. `executables` must be an exact subset of
`files`; adapter names use the single-segment grammar. Only a native-bearing
manifest (nonempty `plugins`) reserves the root: there, a top-level `files`
entry may not be or resolve under `plugins/`. Loose 0.1/0.2 releases keep
accepting a declared file named `plugins` or `plugins/reference.txt` as
archive-only content, and `assets/plugins/...` is never reserved. An explicit
empty `plugins: {}` is invalid authoring. The build manifest never expands
membership.

**Version tag.** `facetVersion: 0.3` is used only for native-bearing archives
(embedded manifest declares plugins; build manifest carries
`native: { digest }`). Plugin-free releases stay 0.2; 0.1 and 0.2 branches keep
their exact behavior. `SUPPORTED_FACET_VERSIONS` stays `[0.1, 0.2]` (what a
pre-native consumer reports); 0.3 is exported separately as
`NATIVE_FACET_ARCHIVE_VERSION`. A `0.3` document without a `native` member is
reported as unsupported rather than reinterpreted.

**Mode and digest.** The inner tar uses fixed mode 644, so executability is a
descriptor fact. `computeNativeDigest` hashes the descriptor, the ordered
(sorted) path/mode facts (`755` for executables, else `644`) and each file's
content hash. The verifier recomputes it from the embedded manifest and the
per-file hashes; flipping an executable bit, path, or byte fails verification
even when the attacker recomputes the inner integrity.

**Lock.** The ordinary project lock schema is unchanged. Its selected release
integrity (the inner-tar hash, which covers `facet.json` and every file) covers
every variant; the digest is a cross-check derivable from covered data.

**Downgrade.** A consumer that predates 0.3 rejects the archive as
`unsupported-facet-version` (fail closed). A 0.2 archive whose `facet.json`
declares `plugins`, and a 0.1 manifest declaring `plugins`, fail verification
instead of installing with the native payload lost. A 0.3 archive with no
plugins fails too, so the tag cannot label a loose release.

## Consequences

The authoring build pipeline emits 0.3 with `native.digest` for a facet that
declares plugins, and 0.2 otherwise. Source readers treat a `plugins/` hash
prefix only as a cue to authenticate the exact `facet.json` bytes; a facet is
native only by its authenticated declaration or an independently proved native
digest, so a loaded loose manifest never overrides native trusted evidence.
