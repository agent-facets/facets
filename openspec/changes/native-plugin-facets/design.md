## Context

Hosts such as Claude Code and Codex discover plugins from a marketplace plus project settings. Their payloads are opaque to Facets: manifests in host formats, scripts, and sometimes executables. The facet is the versioned, integrity-protected unit; the host plugin is a separately activated registration of one verified variant of it.

## Goals / Non-Goals

**Goals:** ship native payloads through the existing archive trust chain; activate them only with explicit approval; make every write reversible and every deletion provable; keep the adapter SDK source- and API-compatible.

**Non-Goals:** executing payloads, user-scope plugins, claiming five-host parity, claiming stock public Brigade works.

## Decisions

### D1. The versioned facet and the host activation are separate

A facet version is the unit that is published and verified. Activation is a different act: the CLI writes a content-addressed package under `.facets/native-plugins/<adapter>/packages/<package>/<digest-prefix>/`, a generated marketplace catalog beside it, and registers that catalog in the project's local host settings. A facet can therefore be installed for loose assets while a native variant stays pending, and a plugin's native version (read from the host manifest by the adapter) is recorded next to the facet version in the receipt and compared against it.

### D2. Archive 0.3 only when `plugins` is declared

Plugin-free facets keep emitting `0.2`, so nothing changes for them. `0.3` adds `native.digest`, computed by `computeNativeDigest` over sorted adapters, sorted files, declared modes (`755` or `644`) and verified per-file hashes. It is not in the set a pre-native consumer supports, so an old reader fails closed instead of dropping the payload. A `0.2` archive or legacy manifest that declares `plugins` is rejected.

### D3. Modes are declared facts

Executability is a descriptor fact (`plugins.<adapter>.executables`), validated as an exact subset of `files`, not a path or stat fact. Registry slots and warm caches carry no mode guarantee, so the engine reads only declared paths, hashes bytes against authenticated hashes, and assigns `0o755` or `0o644` from the declaration. Facets never executes a payload.

### D4. Optional adapter capability

`Adapter.plugins?: NativeCapability` is optional; the SDK root export and API version `0.3` are unchanged. Helpers live on the `@agent-facets/adapter/plugin-registration` subpath. Planning is read-only and project-scope only, and returns an exact `FileMutationAction`. The engine, not the adapter, runs it and owns rollback.

Current hosts:

| Adapter | Capability | Registration |
| --- | --- | --- |
| `claude-code` | yes | catalog `.claude-plugin/marketplace.json`; `.claude/settings.local.json` keys `extraKnownMarketplaces`, `enabledPlugins` |
| `codex` | yes | catalog `.agents/plugins/marketplace.json`; `.codex/config.toml` tables `marketplaces`, `plugins` |
| `opencode` | no | loose assets only; native variants are pending |

### D5. Approval, pending and recovery

`--accept-native-plugins` approves claims new to this machine and nothing else; it is separate from `--accept-mcp`. A variant whose adapter is unavailable is pending (`adapter-not-selected` or `adapter-missing-plugin-support`) and is never claimed; an existing claim for an unavailable adapter is retained exactly and blocks its own update or retirement. With no usable receipt and files present, planning fails `recovery-required`; recovery needs an explicit scope naming every involved host, exact bytes and modes on disk, and settings already in place.

### D6. Receipt authority is transactional

See `docs/decisions/0004-native-plugin-ownership.md`. The receipt is a separate versioned file written in the same batch as the native files, with the exact loaded state as precondition, so a persisted claim and its files never diverge. Unknown versions deny.

## Proof boundaries

These are different kinds of evidence and are reported separately.

- **Real host discovery.** Studio 0.6.1 is packaged as a native facet and discovered by installed Claude Code (probe scripts under `scripts/plugin-facets`), with an MCP Apps panel and a text fallback. A Codex probe asks the installed Codex app-server for its plugin list for the project.
- **Direct protocol or runtime proof.** The loopback protocol demonstrators exercise the AG-UI, A2UI and AXI libraries directly through the plugin's runtime, not through a host UI.
- **Workflow state, scripted fixture.** The pinned local upstream Brigade candidate (a descendant of v0.56.2, declared version 0.56.2) is packaged from its immutable Git objects and its shared workflow state is tested by a reproducible scripted worker over real Git refs. This covers signed seeded resume and an independent authenticated host checkpoint. It is a fixture, not a live cook or inspector record, and it is the only part a reviewer can rerun from the repository.
- **Workflow state, authenticated smoke.** Separately from the fixture, an independently confirmed authenticated Claude-to-Codex run passed with real signed Cook, Inspector and Steward handoff, contiguous Beta events, lease release and live Busser scoped cleanup. Its record is private and not reproducible from the repository, so it supplements the fixture and never replaces it. Stock public Brigade is not covered: v0.56.2 has no Busser `--items-only` support, so the packer refuses it and only a caller-named reviewed candidate revision is packaged. The authenticated record is not tied to the packed candidate; the planner runs the ordinary resume against it separately.
- **Prototype.** The Shinar prototype is a design exercise, not release evidence.

## Rollout order and release prerequisite

1. Land this change set on the delivery branch (reader, planner, receipt, CLI, docs).
2. Publish `@agent-facets/protocol` `0.33.0` to npm so the public reader understands `0.3`.
3. Release the registry that accepts and serves native-bearing archives. A packed protocol Registry preview passed publish, read and corruption tests locally; that is a local result only.
4. Release the native CLI.

The explicit prerequisite is step 2 before step 4: the CLI MUST NOT ship while the public reader cannot verify `0.3`. Other non-native packages remain usable alongside this capability throughout.

## Release boundary and final-head review procedure

- **Versions are separate facts.** Archive format `0.3` is a data format; `@agent-facets/protocol` `0.33.0` is the package that reads it. The adapter API token stays `0.3` and is independent of SDK/adapter package versions, which move only in the deferred second stage.
- **Requirements.** Legacy clients keep working with non-native packages; they reject `0.3` archives. The registry must accept and serve `0.3` before the public CLI ships.
- **Order.** Protocol `0.33.0` active now; deploy the compatible registry; then release the deferred SDK/adapters and CLI (`scripts/release/deferred/`), aligning the publish workflow CLI pin when the CLI is released.
- **Ownership.** One feature PR per affected repository: this repository (Facets) and the separately planned facet-registry repository. The delivery lead owns the registry PR: pin published protocol `0.33.0`, prove real `0.3` publish, review, read and download plus legacy controls against that exact candidate (or record the proof as gated if not yet runnable), and deploy before the public CLI.
- **Final-head procedure (run by the orchestrator after this lands; not performed by the worker).**
  1. Record `git rev-parse HEAD`, the base ref and the `base...HEAD` range of the final head.
  2. Run the independent Mode 4 acceptance inspector against that head; attach its verdict.
  3. Run two separate Brigade red-team passes on that same head.
  4. Validate each PR body against the head, base and range, and attach the checked body with the evidence.
  5. Any new commit changes the head and invalidates all prior review; repeat from step 1.
  No package is published, deployed, pushed or opened as a PR by the worker.

## Risks

- A host changes its settings format: planning refuses an unrecognized entry instead of rewriting it.
- A receipt is lost: nothing is deleted, and recovery is explicit and exact.
- A reader older than `0.3` meets a native release: it fails closed with the unsupported version.
