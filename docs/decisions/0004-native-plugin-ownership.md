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
identity, package identity, release digest, local marker, and file receipts
(checkout-relative path, sha256, mode). It is written as a mutation in the same
file-transaction batch as the native files, so a failed receipt write aborts
and rolls back every file. The loose-asset receipt and legacy receipts are
unchanged.

A missing, corrupt, wrong-checkout or unsupported-version receipt authorizes
neither cleanup nor partial recovery. The lockfile grants no deletion
authority. Later recovery of an active host needs exact bytes, native settings
and explicit approval; the receipt alone never supplies them.

When an adapter is unavailable, its existing claims are kept unchanged and
their retirement is blocked until the adapter returns.

## Consequences

- Native persistence failure is never tolerated, unlike the ordinary receipt.
- File paths in a receipt must be normalized, relative and inside the checkout.
- Bumping `version` requires a new decision; unknown versions deny.
