## Why

A facet can carry skills, commands, agents and MCP servers, but not a plugin a host application discovers on its own. Some hosts (Claude Code, Codex) load native plugins from a marketplace. Their files include adapter-specific opaque files, and some are executable. Facets had no way to ship them with an integrity chain, install them into a project, or later prove which of them this machine owns.

## What Changes

- A facet manifest MAY declare `plugins`, keyed by adapter. Each entry lists exact files under the implicit `plugins/<adapter>/` archive directory and the subset of those files that are executable. A facet that declares `plugins` is released as archive format `0.3` with a `native.digest`. Every facet without `plugins` is still released as `0.2`, byte for byte as before.
- Archive verification recomputes the native digest from the embedded manifest and the verified file hashes. Declared modes are `755` for an executable and `644` for every other file. File mode bits in extracted storage are never consulted.
- The adapter SDK gains one optional capability, `plugins`, with `readManifest` and `planRegistration`. The SDK root export and API version `0.3` are unchanged. An adapter without it (first-party OpenCode) is loose-only; that is not an error.
- Installation approves new native registrations with `--accept-native-plugins` on `facet add`, `install`, `update` and `remove`. The flag is separate from `--accept-mcp`.
- A native variant whose adapter is not selected, or has no `plugins` capability, is reported as pending and never written for. A claim already held for an unavailable adapter is retained exactly, and a change to it is refused until the adapter returns.
- A machine-local, versioned native receipt is the only authority to delete native files. It is written in the same file transaction as the files it claims.
- `facet info` summarizes native targets read-only and offers `--json`. `facet cat` can print a declared plugin file as text without executing anything.
- Documentation and a decision record describe the contracts, the operating and recovery paths, and what each proof does and does not show.

## Non-goals

- No five-host parity claim. Claude Code and Codex have the capability; OpenCode does not.
- No claim about stock public Brigade. The packaged Brigade is a pinned local upstream candidate (a signed descendant of v0.56.2 that carries the reviewed Busser cleanup), not the official stock release; stock v0.56.2 has no `--items-only` support and the packer refuses it.
- No user-scope native plugins. Planning refuses any scope except `project`.
- No execution of plugin payloads by Facets, ever, at install, info or cat time.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `adapter__sdk`: optional native capability, unchanged API version and root export.
- `distribution`: archive `0.3`, native digest, reader and registry publication gates.
- `installation`: activation approval, verified modes, pending outcomes, receipt authority, recovery.

## Impact

- `packages/protocol`: manifest `plugins`, archive plan, `0.3` build manifest, native digest, legacy-reader rejection.
- `packages/adapter`: `NativeCapability` types and the `plugin-registration` subpath helpers.
- `packages/adapters/claude-code`, `packages/adapters/codex`: `plugins` capability.
- `packages/engine`: verified native variants, planner, receipt, install transaction wiring.
- `packages/cli`: `--accept-native-plugins`, install outcome output, `info --json`.
- Docs: specification pages, adapter SDK reference, `info`, `cat`, `install`, README. Decision record `docs/decisions/0004-native-plugin-ownership.md`.
