# Brigade native facet (pinned local upstream candidate)

Package one reviewed upstream Brigade candidate and test its shared workflow state with a disposable repository. This is a pinned local candidate, a signed descendant of upstream `v0.56.2` (declared version `0.56.2`) that carries the Busser `--items-only` cleanup. It is not the official stock release: stock `v0.56.2` has no support and the packer refuses it.

```sh
node scripts/plugin-facets/brigade/package.mjs --source <Brigade-checkout> --revision <full-40-hex-candidate-SHA> --out <new-facet-directory>
node scripts/plugin-facets/brigade/e2e.mjs <Brigade-checkout> --revision <full-40-hex-candidate-SHA> [--history <full-Brigade-checkout>]
bun scripts/plugin-facets/e2e.mjs --brigade <Brigade-checkout> --brigade-revision <full-40-hex-candidate-SHA> --studio <facet-studio> [--brigade-history <full-clone>]
```

Initial candidate: `7e82890e4b1c1b58ebc37b35dbcbdb9c1c482731` (or its final reviewed follow-up on the same branch).

The packer (`package.mjs`, with the selection rules in `source.mjs`) requires the caller-supplied full revision. It refuses unless the checkout is the top of its own Git repository, HEAD equals the revision, `refs/tags/v0.56.2` resolves to base commit `994e29458445392d38f85a6ecb8700bc3c40f548`, the revision is not that stock base, it descends from it, tracked files are clean, and the manifest and workflow keep the `0.56.2` version and `--items-only` support. An unpacked source (no Git metadata), a short revision, a moved or missing tag and a wrong HEAD are refused. Payload bytes and modes come from raw Git blobs (`ls-tree`, `cat-file`, replacement objects disabled) of that revision, never from the working files. Verifying the upstream signature is the planner's step; the packer needs no signers configuration.

Both host variants copy the blobs byte for byte, including `scripts/brigade-busser` and both `brigade-execute.js` files. The only changes are the Claude manifest without its experimental evals (some eval paths exceed the Facets archive limit) and, for Codex, an Agent Plugins manifest, explicit command skills and the workflow bridge. Both manifests declare the same version. `BRIGADE-PROVENANCE.json` records the full candidate and base revisions, the Git blob and SHA-256 of the Busser and execute scripts, and the SHA-256 of every native file the packer wrote or generated.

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

Explicit upstream agent IDs can also key `models`. The bridge resumes at a wave boundary from the canonical Plan, current Git refs, validated cook reports and verdicts, and event sequence. Reconcile in-flight work and branches before retrying. Workspace, worktree and plugin paths must currently be shell-safe because the upstream workflow embeds them in shell examples. Each Codex worker runs under a per-invocation named permission profile passed as `-c` argv (`default_permissions` plus `permissions.brigade_worker.filesystem` and `.network`), with `--ignore-user-config`, so your Codex settings stay untouched. It replaces the fixed `workspace-write` sandbox, which refuses `git worktree add` in a linked checkout because the Git common directory is outside the workspace; an `--add-dir` alone fixes refs but still blocks the signing agent socket. The base is one explicit read-only root (`"/"="read"`), so system libraries, the OpenSSL config, tools, the `codex` install and Git config are readable without per-platform or symlink discovery. Write access covers only the approved repo, its resolved Git common directory (`.git` may be a file in linked checkouts), the configured worktree root and the worker's private scratch directory (also its `TMPDIR`, and `TMPPREFIX` as `<scratch>/tmp/zsh-` for zsh here-document files, in both the shell environment policy and the worker process). The read-only root also reaches `$HOME`, so the Codex auth file (`$HOME/.codex/auth.json`, plus `auth.json` under a custom `CODEX_HOME`, resolved against the repo when relative, and the canonical alias of each) is set to `none`; the rest of `$HOME` and the temp area stays readable but is not writable outside the write set. When `SSH_AUTH_SOCK` is set it must be an existing local socket, and that exact socket is the only network grant (proxy mode, no domains); the same grant also passes `-c features.network_proxy=true`, which is load-bearing: without it the profile enables command networking but does not enforce the empty domain allowlist or the socket allowlist, so a worker could reach general TCP/HTTPS. The flag is per invocation, only with the signer grant, with no domains and no static ports (concurrent workers get distinct default proxy ports); it applies to the worker's commands (Codex sandbox processes), not Codex's own model traffic. With the socket unset, network stays off and the flag is absent. Denying all of `$HOME/.codex` breaks the Codex re-exec through its install symlink, which is why only the auth file is denied. Verified against Codex CLI 0.173.0; a CLI without profile support rejects the config and the worker fails rather than falling back to a weaker sandbox. Role tools still obey the approval mode.

The E2E runner executes both bundled JavaScript workflows over real Git refs, worktrees, validation, events and cleanup using a scripted worker for structured results. It lands two pre-existing signed commits, resumes from the first checkpoint, and compares the prior plan row and artifacts byte for byte. Use `--no-op` for an explicit shallow-source control. Pass both `--claude-plugin <installed-root>` and `--codex-plugin <installed-root>` to test bundles materialized by Facets; their files are compared with the candidate's Git objects. After the first wave no automatic cleanup has run, so a manual `--items-only` preview on the unfinished dish proposes the already landed Alpha item (the fixture adds a harmless landed Alpha remnant when the steward already removed it) and removes nothing. Only the final selected wave's Busser, applying exactly its saved preview, removes the landed items and writes the cleanup receipt; earlier artifacts stay byte-identical. Its results are deterministic scripted-worker evidence over real signed history; they are not a live Brigade cook or inspector record, and the output says so (`evidence`, `liveCookRecord`). The runner first proves the packer refuses a missing or moved tag, a wrong HEAD, a short revision, a modified tracked file, an unpacked source, the stock base and a non-descendant, and that the removed `--test-copy` option stays rejected. Neither runner verifies live model reasoning, native plugin installation itself, heterogeneous model policies, remote board connectors, or the PR handoff.
