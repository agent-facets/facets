---
'agent-facets': minor
---

Native plugin support in the CLI. DEFERRED: not an active changeset. Promote by copying to `.changeset/` only after the SDK/adapter stage is released AND the compatible registry is deployed. Align the publish workflow CLI pin when this releases.

Release boundary (draft handoff text):

- Archive format 0.3 is not the protocol package version; the protocol package moves to 0.33.0 in the active stage. The adapter API token stays 0.3 and is not the SDK/adapter package version.
- Legacy clients reject 0.3 archives; the registry must accept and serve them before the public CLI ships.
- Prerequisite (registry): the delivery lead owns the separately planned facet-registry PR. It pins published protocol 0.33.0, proves real 0.3 publish/review/read/download and legacy controls against that exact candidate (or records the proof as gated), and deploys before the public CLI.
- PR ownership: one feature PR in the Facets repository and one in the facet-registry repository.
