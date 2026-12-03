## ADDED Requirements

### Requirement: Native activation needs explicit, separate approval

Registering a native plugin claim new to this machine SHALL require approval, given only by `--accept-native-plugins` on `facet add`, `facet install`, `facet update` or `facet remove`. The flag SHALL be separate from `--accept-mcp`: neither SHALL authorize the other. Without the flag, a run that would add a claim SHALL fail with `NATIVE_PLUGINS_REFUSED` listing each facet, adapter, package and version, before any file, project manifest or lockfile is written. A removal that carries remaining claims forward from the receipt SHALL NOT grant activation.

#### Scenario: Install without the flag

- **WHEN** `facet install` would register a new Claude Code plugin and `--accept-native-plugins` is absent
- **THEN** the process SHALL exit with code 1 and the output SHALL list the candidate plugins
- **AND** the project SHALL be byte-identical to before the run

#### Scenario: MCP approval does not approve plugins

- **WHEN** `facet install --accept-mcp` would also register a new native plugin
- **THEN** the run SHALL fail with `NATIVE_PLUGINS_REFUSED` and `approval-required`

### Requirement: Native files are written only from verified bytes and declared modes

Every native file written SHALL come from a variant read by exact declared path, hashed against the authenticated per-file hash, and recombined into the native digest. Directory entries SHALL be spelled exactly, ancestors SHALL be real directories and the leaf a regular file, and a symlink on the path SHALL be refused. Files not declared in the verified manifest SHALL never be read. Modes SHALL come only from the declaration (`0o755` or `0o644`), never from the stat bits of a cache or registry slot. Facets SHALL NOT execute any payload. A package SHALL be written to a content-addressed directory, so a changed release arrives as the same plugin name at a new path.

#### Scenario: Warm cache is edited

- **WHEN** a cached payload file's bytes differ from the authenticated hash
- **THEN** the run SHALL fail before any native file is written

#### Scenario: Extracted file lost its executable bit

- **WHEN** a declared executable's extracted mode bits are `644`
- **THEN** the written file SHALL have mode `755`

### Requirement: Pending outcomes are visible and never claimed

A variant for an adapter that is not selected, or has no `plugins` capability, SHALL be reported as pending with reason `adapter-not-selected` or `adapter-missing-plugin-support`. A pending variant SHALL cause no write for that host and SHALL NOT enter the receipt. The installation outcome SHALL list registered, retired and pending plugins only after the whole transaction committed. A claim already held for an unavailable adapter SHALL be kept byte for byte (`retained`); a release change or retirement for it SHALL fail the whole plan with `blocked-by-unavailable-adapter`.

#### Scenario: Different host sets give different outcomes

- **WHEN** a facet carries variants for `claude-code` and `codex` and only `claude-code` is selected
- **THEN** the outcome SHALL register the Claude Code plugin
- **AND** SHALL report the Codex variant as pending with reason `adapter-not-selected`

#### Scenario: Update for an unavailable host

- **WHEN** the receipt holds a Codex claim and a run without the Codex adapter would change that claim
- **THEN** the run SHALL fail with `blocked-by-unavailable-adapter` and write nothing

### Requirement: The native receipt is the only deletion authority and is transactional

A native receipt SHALL be a separate, versioned (`version: 1`) machine-local file per checkout under `$FACET_DIR/receipts/`. Each claim SHALL record adapter, canonical owning facet, host package, native release version, release digest, a local marker, and a checkout-relative path, sha256 and mode for each file. The install SHALL run as one rollback-capable file transaction in which package files may be staged before registration, and registration and the receipt SHALL be staged before the outer commit; a failure at any later stage SHALL roll back every native mutation, including a failed receipt write. The receipt write SHALL carry the exact file state of the initial receipt observation, retained for the whole install, as its precondition. Before registration, every desired selected package directory SHALL hold exactly its verified complete inventory (declared bytes and modes, nothing undeclared) and a divergence SHALL be refused, except that an ordinary install SHALL repair an existing receipt-owned file (bytes and mode) from the verified source, because the receipt proves ownership; the preactivation inventory SHALL be exact, and a file that is unowned, undeclared or changed concurrently after observation SHALL be refused, never overwritten; sibling versions, other packages, unavailable hosts and unrelated stores SHALL NOT be scanned or touched. An ambiguous name SHALL return a structured refusal before any native write. An ordinary corrupt receipt SHALL be preserved and SHALL NOT be cleaned up outside approved recovery. The lockfile SHALL grant no deletion authority. Registration mutations returned by an adapter SHALL be absolute, normalized strict descendants of the checkout and SHALL run with the checkout as their boundary. Retiring the final claim SHALL keep a valid empty receipt that owns nothing, so a later ordinary install is not mistaken for a lost receipt while unrelated sibling files remain; a project that never installed native assets SHALL stay without a receipt. A deletion SHALL be limited to exact receipt-owned paths whose bytes and mode still equal the receipt. A missing, corrupt, wrong-checkout or unsupported-version receipt SHALL authorize neither cleanup nor partial recovery.

#### Scenario: Receipt write fails

- **WHEN** the receipt mutation fails inside the install transaction
- **THEN** every native file and settings change in that transaction SHALL be rolled back

#### Scenario: Receipt is changed after load

- **WHEN** the receipt file changes between load and the transaction
- **THEN** the transaction SHALL refuse and roll back

#### Scenario: Lockfile alone cannot delete

- **WHEN** the receipt is missing and the lockfile lists a native facet
- **THEN** no native file SHALL be deleted

### Requirement: Recovery needs exact bytes, settings and explicit scope

When native files exist under `.facets/native-plugins` and no usable receipt exists, planning SHALL fail with `recovery-required`. A recovery approval SHALL name exactly the involved hosts and SHALL be accepted only when, for every host, the on-disk package files equal the verified variants (bytes, modes, nothing extra) and the adapter finds its registration already exactly in place; otherwise `recovery-refused`. Recovery SHALL NOT authorize activation of a claim it did not recover, and activation approval SHALL NOT authorize recovery. Adopting unowned native files SHALL be a separate explicit act and SHALL NOT be implied by a missing or failed receipt.

#### Scenario: Lost receipt with files present

- **WHEN** the receipt is missing and Claude Code package files exist
- **AND** no recovery approval is supplied
- **THEN** the run SHALL fail with `recovery-required` and write nothing

#### Scenario: Recovery with an extra file

- **WHEN** recovery is approved and an extra file exists beside the verified package files
- **THEN** the run SHALL fail with `recovery-refused`
