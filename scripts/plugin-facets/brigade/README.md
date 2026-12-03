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

Explicit upstream agent IDs can also key `models`. The bridge resumes at a wave boundary from the canonical Plan, current Git refs, validated cook reports and verdicts, and event sequence. Reconcile in-flight work and branches before retrying. Workspace, worktree and plugin paths must currently be shell-safe because the upstream workflow embeds them in shell examples. Each Codex worker runs under a per-invocation named permission profile passed as `-c` argv (`default_permissions` plus `permissions.brigade_worker.filesystem` and `.network`), with `--ignore-user-config`, so your Codex settings stay untouched. It replaces the fixed `workspace-write` sandbox, which refuses `git worktree add` in a linked checkout because the Git common directory is outside the workspace; an `--add-dir` alone fixes refs but still blocks the signing agent socket. The base is one explicit read-only root (`"/"="read"`), so system libraries, the OpenSSL config, tools, the `codex` install and Git config are readable without per-platform or symlink discovery. Write access covers only the approved repo, its resolved Git common directory (`.git` may be a file in linked checkouts), the configured worktree root and the worker's private scratch directory (also its `TMPDIR`). The read-only root also reaches `$HOME`, so the Codex auth file (`$HOME/.codex/auth.json`, plus `auth.json` under a custom `CODEX_HOME`, resolved against the repo when relative, and the canonical alias of each) is set to `none`; the rest of `$HOME` and the temp area stays readable but is not writable outside the write set. When `SSH_AUTH_SOCK` is set it must be an existing local socket, and that exact socket is the only network grant (proxy mode, no domains); the same grant also passes `-c features.network_proxy=true`, which is load-bearing: without it the profile enables command networking but does not enforce the empty domain allowlist or the socket allowlist, so a worker could reach general TCP/HTTPS. The flag is per invocation, only with the signer grant, with no domains and no static ports (concurrent workers get distinct default proxy ports); it applies to the worker's commands (Codex sandbox processes), not Codex's own model traffic. With the socket unset, network stays off and the flag is absent. Denying all of `$HOME/.codex` breaks the Codex re-exec through its install symlink, which is why only the auth file is denied. Verified against Codex CLI 0.173.0; a CLI without profile support rejects the config and the worker fails rather than falling back to a weaker sandbox. Role tools still obey the approval mode.

The E2E runner executes both bundled JavaScript workflows over real Git refs, worktrees, validation, events and cleanup using a scripted worker for structured results. It lands two pre-existing signed commits, resumes from the first checkpoint, and compares the prior plan row and artifacts byte for byte. Use `--no-op` for an explicit shallow-source control. Pass both `--claude-plugin <installed-root>` and `--codex-plugin <installed-root>` to test bundles materialized by Facets. Its results are deterministic scripted-worker evidence over real signed history; they are not a live Brigade cook or inspector record, and the output says so (`evidence`, `liveCookRecord`). The runner first proves the packer refuses an untagged checkout, a modified tracked file, a different commit and a different release version. `BRIGADE-PROVENANCE.json` records the upstream and derived SHA-256 of every file the Busser and workflow adaptation touches, plus the digests of the transformation code, so the derivative can be reproduced from the tagged source. Neither runner verifies live model reasoning, native plugin installation itself, heterogeneous model policies, remote board connectors, or the PR handoff.
