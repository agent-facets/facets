## ADDED Requirements

### Requirement: Native plugin capability is optional and additive

The adapter SDK SHALL define an optional `plugins` member on `Adapter` of type `NativeCapability`. The SDK root export and the adapter API version `0.3` SHALL remain unchanged, so an adapter built before this capability still verifies and installs. An adapter that omits `plugins` SHALL be treated as loose-only, and the omission SHALL NOT be an error. The helpers for building a plan SHALL be published on the `@agent-facets/adapter/plugin-registration` subpath, not the root.

#### Scenario: Existing adapter keeps working

- **WHEN** an adapter built against API `0.3` that declares no `plugins` is loaded
- **THEN** the adapter SHALL verify and install loose assets as before
- **AND** the adapter's API version SHALL still be `0.3`

#### Scenario: OpenCode is loose-only

- **WHEN** a facet declares a native variant for `opencode`
- **AND** `opencode` is selected
- **THEN** the variant SHALL be reported as pending with reason `adapter-missing-plugin-support`
- **AND** nothing SHALL be written for `opencode`

### Requirement: Native planning is read-only and project-bounded

`NativeCapability.readManifest` SHALL validate host manifest files and return an identity and a non-empty version. `NativeCapability.planRegistration` SHALL return an exact `FileMutationAction` in which every mutation targets a path inside the request's `projectRoot`, or a structured failure. Neither SHALL write, start the host, or mutate state. Planning SHALL refuse every scope except `project` with `unsupported-scope`. A settings entry that is neither desired nor matched by ownership evidence SHALL be foreign: planning SHALL refuse it and SHALL NOT rewrite or remove it.

#### Scenario: A foreign settings entry refuses the plan

- **WHEN** the host's local settings already hold a plugin entry this installation never registered
- **AND** a plan is requested for the same key
- **THEN** planning SHALL fail with `unsupported-object` naming the settings file
- **AND** no mutation SHALL be returned

#### Scenario: User scope is refused

- **WHEN** planning is requested with scope `user`
- **THEN** the result SHALL be a failure with code `unsupported-scope`

### Requirement: Each current host declares its own capability

Claude Code SHALL register native plugins through a project-local marketplace under `.facets/native-plugins/claude-code` and the project's `.claude/settings.local.json` (`extraKnownMarketplaces` and `enabledPlugins`). Codex SHALL register through a project-local marketplace under `.facets/native-plugins/codex`, its `.agents/plugins/marketplace.json` catalog, and the project's `.codex/config.toml`. The Codex manifest reader SHALL accept `plugin.json` or `.codex-plugin/plugin.json`, and when both are present SHALL require identical name and version.

#### Scenario: Codex manifests disagree

- **WHEN** a Codex payload contains both manifest files with different versions
- **THEN** `readManifest` SHALL fail and name the disagreeing field
