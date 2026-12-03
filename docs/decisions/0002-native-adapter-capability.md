# 0002. Native planning is an optional adapter capability

Status: accepted

## Context

Hosts differ in whether they have a native package or plugin format. The adapter SDK contract (token `0.3`, `ADAPTER_API_VERSION`) describes read-only planning of loose assets and MCP servers. First-party OpenCode has no native capability, and installed adapters in the wild are loose-only.

## Decision

- `Adapter.plugins` is optional. Absent means loose-only.
- When present it provides `readManifest(files)`, which returns validated identity and version, and `planRegistration(request)`, which receives explicit `desiredPlugins` and `previousPlugins` (each a native name plus a package-root-relative path), `projectRoot`, `scope`, the project-generated `marketplaceName` and `marketplaceRoot`, and an optional `previousMarketplaceRoot`, and returns an exact `FileMutationAction` whose mutations all lie inside `projectRoot`, or a structured `NativePlanFailure`.
- Previous state comes from the engine's local receipt or verified recovery, never the catalog or lock alone. A previous name absent from desired is a removal, reconciled even when desired is empty. A key in neither list is foreign and gives no authority.
- `previousMarketplaceRoot` is a comparison value during validated relocation only; it is never a mutation target.
- Planning may read but never writes, never spawns the host, and never touches anything outside the project.

## Compatibility

The SDK token stays `0.3`: the change is additive and optional, so every existing adapter, `defineAdapter` caller and installed-adapter loader continues to accept loose-only adapters unchanged. Adapters are not required to declare `plugins: undefined`. A present but incomplete `plugins` object is rejected at definition time.

## Execution authority

The adapter plans; the caller executes. The CLI applies the returned action, journals both endpoints, and owns rollback and any host invocation. An adapter never applies its own plan. Mutable marketplace text and filtering policy are host-specific and live inside the adapter's plan, not in shared code.
