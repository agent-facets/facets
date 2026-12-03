# Brigade 0.56.2 native facet

Package the exact Brigade release and test its shared workflow state with a disposable repository.

```sh
node scripts/plugin-facets/brigade/package.mjs --source <Brigade-v0.56.2-checkout> --out <new-facet-directory>
node scripts/plugin-facets/brigade/e2e.mjs <Brigade-v0.56.2-checkout> --history <full-Brigade-checkout>
```

The packer checks both HEAD and the `v0.56.2` tag against commit `994e29458445392d38f85a6ecb8700bc3c40f548`. It copies the release's tracked runtime assets and verifies archive path lengths. `--test-copy` accepts an unpacked plugin, records that the source is unverified, and is for disposable tests. Both variants include `BRIGADE-PROVENANCE.json` and use the same Brigade 0.56.2 helpers and artifact schema. The Claude Code variant uses upstream's native manifest with its experimental evals entry removed because some eval paths exceed the Facets archive limit. The Codex variant adds an Agent Plugins manifest, explicit command skills, and a bridge that runs the bundled execute workflow through structured Codex subprocesses.

The Brigade 0.56.2 workflow requests `--items-only`, which the upstream Busser still rejects. The packer adds that mode for automatic handoff. It proposes only recorded, completed item worktrees and refs whose revisions are in the delivery history. Apply requires a saved dry run, intersects it with current candidates, and rechecks eligibility. The workflow delays automatic cleanup until every supplied item is complete. The release's merged delivery branch and worktree cleanup stays in the full Busser run.

For a Codex checkpoint, use the installed `brigade-resume` skill with this input:

```json
{
  "repoRoot": "/path/to/canonical/checkout",
  "dish": "local-ticket",
  "approved": true,
  "wave": ["remaining-item"],
  "busser": true,
  "models": {
    "steward-create": "<your Codex model>",
    "commit": "<your Codex model>",
    "cook": "<your Codex model>",
    "inspect": "<your Codex model>",
    "probe": "<your Codex model>",
    "steward-land": "<your Codex model>",
    "busser": "<your Codex model>",
    "events": "<your Codex model>"
  }
}
```

Explicit upstream agent IDs can also key `models`. The bridge resumes at a wave boundary from the canonical Plan, current Git refs, validated cook reports and verdicts, and event sequence. Reconcile in-flight work and branches before retrying. Workspace, worktree and plugin paths must currently be shell-safe because the upstream workflow embeds them in shell examples. Role tools still obey the installed Codex CLI sandbox and approval mode.

The E2E runner executes both bundled JavaScript workflows over real Git refs, worktrees, validation, events and cleanup using a scripted worker for structured results. It lands two pre-existing signed commits, resumes from the first checkpoint, and compares the prior plan row and artifacts byte for byte. Use `--no-op` for an explicit shallow-source control. Pass both `--claude-plugin <installed-root>` and `--codex-plugin <installed-root>` to test bundles materialized by Facets. Its results are deterministic scripted-worker evidence over real signed history; they are not a live Brigade cook or inspector record, and the output says so (`evidence`, `liveCookRecord`). The runner first proves the packer refuses an untagged checkout, a modified tracked file, a different commit and a different release version. `BRIGADE-PROVENANCE.json` records the upstream and derived SHA-256 of every file the Busser and workflow adaptation touches, plus the digests of the transformation code, so the derivative can be reproduced from the tagged source. Neither runner verifies live model reasoning, native plugin installation itself, heterogeneous model policies, remote board connectors, or the PR handoff.
