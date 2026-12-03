## 1. Protocol

- [x] 1.1 Manifest `plugins`, archive plan, `0.3` build manifest, native digest, legacy rejection
- [x] 1.2 Verified read of declared native files with declared modes

## 2. Adapter SDK and hosts

- [x] 2.1 Optional `NativeCapability` and the `plugin-registration` subpath
- [x] 2.2 Claude Code and Codex `plugins` capabilities

## 3. Engine and CLI

- [x] 3.1 Native receipt and ownership contract
- [x] 3.2 Planner with approval, pending, retention and recovery gates
- [x] 3.3 Install transaction wiring, `--accept-native-plugins`, install outcome output
- [x] 3.4 `facet info` native summary and `--json`

## 4. Documentation

- [x] 4.1 This OpenSpec change, specification pages, adapter SDK reference, CLI pages, README

## 5. Rollout (in this order)

- [ ] 5.1 Publish `@agent-facets/protocol` 0.33.0 to npm (the public reader for archive `0.3`)
- [ ] 5.2 Release the registry that accepts native-bearing archives
- [ ] 5.3 Release the native CLI, only after 5.1 and 5.2
