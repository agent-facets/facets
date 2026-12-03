# 0003. Native file transition carries an explicit mode

Status: accepted

## Context

Native facets ship files that must be executable. The filesystem transaction
already compares and journals bytes and mode, but a `write` could not declare a
mode: it kept the replaced file's mode or took the process default.

## Decision

A `write` mutation may declare `mode` as exactly `0o644` or `0o755`. Omitting it
keeps the existing behavior. The transaction applies the declared mode to the
staged file before the atomic rename, journals the prior bytes and mode, and
rollback restores both. A write whose bytes and mode already match
`expected` is a no-op and never reaches the filesystem.

## Consequences

- Authorization to mark a file executable belongs to the caller. The transition
  only sets the permission bit and never executes the file.
- Existing writes, deletes and preconditions are unchanged.
- No other modes are expressible; widening the set requires a new decision.
