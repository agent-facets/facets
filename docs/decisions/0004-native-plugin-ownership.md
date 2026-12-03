# 0004. Native ownership lives in a separate required receipt

Status: accepted

## Context

Native activation writes files that a later removal must be able to prove are
ours. The existing asset receipt is soft: `tri-write` tolerates a failed write
in frozen mode, and `remove/refine` trusts only recorded authority. The shared
lockfile cannot witness what this machine materialized.

## Decision

A native receipt is a separate, versioned (`version: 1`), machine-local file
per checkout under `$FACET_DIR/receipts/`. It records, per claim: adapter
identity, canonical owning facet, host package, native release version, release
digest, local marker, and file receipts (checkout-relative path, sha256, mode).
The release digest covers only this host variant's verified bytes and declared
modes, never sibling targets or unrelated manifest fields. Claims are unique per
adapter+facet and per adapter+package; a name that is one claim's facet and
another's package is ambiguous ownership and makes the receipt unusable, as do
invalid file paths and digests. Offline removal may name the facet, which can
differ from the host package. It is written as a mutation in the same
file-transaction batch as the native files, so a failed receipt write aborts
and rolls back every file. The loose-asset receipt and legacy receipts are
unchanged.

A missing, corrupt, wrong-checkout or unsupported-version receipt authorizes
neither cleanup nor partial recovery. The lockfile grants no deletion
authority. Later recovery of an active host needs exact bytes, native settings
and explicit approval; the receipt alone never supplies them.

Explicit adoption of unowned native files is a separate act, never implied by a
missing or failed receipt: it requires every previous host, exact bytes, modes
and settings, and consent.

The receipt write's precondition is the exact file state validated when the
receipt was loaded. A receipt changed after load fails the precondition, so the
transaction refuses and rolls back; re-reading an intervening file never
authorizes it.

When an adapter is unavailable, its existing claims are kept exactly, even if a
changed replacement is supplied, and their update or retirement is blocked until
the adapter returns.

## Consequences

- Native persistence failure is never tolerated, unlike the ordinary receipt.
- File paths in a receipt must be normalized, relative and inside the checkout.
- Bumping `version` requires a new decision; unknown versions deny.
