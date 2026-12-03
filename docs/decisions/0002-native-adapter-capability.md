# 0002. Native planning is an optional adapter capability

Status: accepted

## Context

Hosts differ in whether they have a native package or plugin format. The adapter SDK contract (token `0.3`, `ADAPTER_API_VERSION`) describes read-only planning of loose assets and MCP servers. First-party OpenCode has no native capability, and installed adapters in the wild are loose-only.

## Decision

- `Adapter.plugins` is optional. Absent means loose-only.
- When present it provides `readManifest(files)`, which returns validated identity and version, and `planRegistration(request)`, which receives the planned package names and returns an exact `FileMutationAction` whose mutations all lie inside `projectRoot`, or a structured `NativePlanFailure`.
- Planning may read but never writes, never spawns the host, and never touches anything outside the project.

## Compatibility

The SDK token stays `0.3`: the change is additive and optional, so every existing adapter, `defineAdapter` caller and installed-adapter loader continues to accept loose-only adapters unchanged. Adapters are not required to declare `plugins: undefined`. A present but incomplete `plugins` object is rejected at definition time.

## Execution authority

The adapter plans; the caller executes. The CLI applies the returned action, journals both endpoints, and owns rollback and any host invocation. An adapter never applies its own plan. Mutable marketplace text and filtering policy are host-specific and live inside the adapter's plan, not in shared code.
