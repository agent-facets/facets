---
'@agent-facets/adapter': minor
'@agent-facets/adapter-claude-code': minor
'@agent-facets/adapter-codex': minor
'@agent-facets/adapter-opencode': minor
---

Native plugin support for the SDK and adapters. DEFERRED: not an active changeset. Promote by copying to `.changeset/` only after protocol 0.33.0 is published and the compatible registry is deployed. The adapter API token stays 0.3 (not changed by this release).

Release boundary (draft handoff text):

- Archive format 0.3 is not the protocol package version; the protocol package moves to 0.33.0 in the active stage. The adapter API token stays 0.3 and is not the SDK/adapter package version.
- Legacy clients reject 0.3 archives; the registry must accept and serve them before the public CLI ships.
- Prerequisite (registry): the delivery lead owns the separately planned facet-registry PR. It pins published protocol 0.33.0, proves real 0.3 publish/review/read/download and legacy controls against that exact candidate (or records the proof as gated), and deploys before the public CLI.
- PR ownership: one feature PR in the Facets repository and one in the facet-registry repository.
