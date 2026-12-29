---
name: repo-atlas
description: Discover and query the user's constellation of GitHub repositories using live GitHub metadata (topics, descriptions, forks) as a progressive-disclosure registry. Use when locating which repo owns a capability, shared library, or dataset; tracing cross-repo dependencies or impact; checking CI/status across repos; or auditing and maintaining repo descriptions and topics. Do not use for routine work confined to the current local checkout.
---

# Repo Atlas

Your personal GitHub account is the live registry for your repository constellation. Use `gh` and GitHub metadata to narrow to the smallest relevant set of repositories, read only the cheapest layer that answers the question, and stop—never detour into unrelated repos or read every README.

## Live inventory (L0)

Fetch the compact inventory in a single pass (`gh repo list` does not expose topics reliably, so query the REST API directly):

```bash
gh api --paginate \
  'user/repos?visibility=all&affiliation=owner&per_page=100' \
  --jq '.[] | {name, description, topics, archived, fork, pushed_at, created_at, default_branch}'
```

Resolve candidates from L0 fields only:

- **Topics (strongest):** domain facets plus the closed role vocabulary (`shared-library`, `data-repository`, `chrome-extension`, `agent-skill`, `repository-template`).
- **Name and description:** secondary match and disambiguation.
- **Archived status:** archived repositories are retained for posterity; exclude them from normal discovery unless the user specifically asks about them.
- **Fork status:** filter pure forks as described below before reading anything deeper.

Compute topic and role-facet usage counts locally from the fetched inventory when doing a constellation overview, taxonomy check, or metadata audit; skip full-vocabulary aggregation for simple targeted lookups.

Treat hand-maintained repo lists (e.g. a hub `MAP.md`) as clues to verify against `gh api` and manifests, never as the inventory.

### Filtering forks

GitHub's `fork` boolean conflates untouched backup mirrors with actively maintained forks. Unless the task specifically asks about backups or upstream mirrors, **skip pure forks** and **keep modified or curated forks**:

- **Pure fork (skip):** `fork == true`, `topics == []`, and no owner-authored commits (`ahead_by == 0` on the default branch and no owner-authored extra branches). Fast proxy: `pushed_at <= created_at`. If `pushed_at > created_at` or extra branches exist, confirm against `parent` via `repos/{parent}/compare/{parent_default}...{owner}:{default}` or GraphQL before excluding.
- **Modified or curated fork (keep):** any fork with owner commits (on the default branch or custom branches) or intentional owner curation (custom topics or description, such as a `reference archive`).

## Progressive disclosure

After selecting candidates at L0, jump straight to the cheapest layer that can answer the question—there is no fixed layer-by-layer sequence—and stop as soon as you have the answer:

- **L0 — Metadata:** topics, name, description, archived/fork state.
- **L1 — Entrypoints:** `README.md` intro and package manifests (`pyproject.toml`, `package.json`, `Cargo.toml`, `go.mod`).
- **L2 — Docs:** `docs/` and architecture/context docs (e.g. `context/MAP.md`, `context/DECISIONS.md`) when deeper layout or tradeoff context is needed.
- **L3 — Code and runtime:** targeted source files, git history, GitHub Actions runs and logs.

Task shortcuts:

- **Group overview:** report matching repos from L0; read introductions only where descriptions leave ambiguity.
- **Consumers and impact:** pre-filter with `gh search code --owner <login>` (default branch only) or local checkouts, then verify dependency edges from each candidate's manifest (e.g. `dependencies` and `[tool.uv.sources]` in `pyproject.toml`, `package.json`, etc.). Map consumer → library via declared distribution and import names—never assume the distribution name matches the repository name.
- **GitHub Actions:** list runs for in-scope repos; inspect jobs and logs only for relevant failures.
- **Coordinated changes:** establish the full affected set and make a per-repo plan before editing.

## Hygiene and output

- **Flag metadata drift:** when inspecting a selected repo, if its README or manifest contradicts its GitHub description, flag the mismatch and offer to repair it.
- **Metadata maintenance:** when creating or repairing descriptions or topics, follow [references/metadata-maintenance.md](references/metadata-maintenance.md).
- **No silent mutations:** never mutate repositories or metadata unless explicitly asked; show the affected set and plan before broad changes.
- **Compact evidence:** ground findings with paths, run details, timestamps, and GitHub links. Distinguish confirmed matches, likely matches, and repositories not checked.
