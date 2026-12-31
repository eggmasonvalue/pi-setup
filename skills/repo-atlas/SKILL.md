---
name: repo-atlas
description: Locate repositories and ownership across the user's GitHub constellation, trace cross-repo library consumers or impact, check CI status across repos, or run constellation hygiene checks. Skip for routine work confined to the current checkout.
---

# Repo Atlas

Navigate the user's GitHub constellation through the bundled read-only CLI `scripts/atlas.mjs` (resolve relative to this skill's directory; requires Node.js and authenticated `gh`).

The CLI maintains a disposable local cache refreshed automatically via a live delta sync—excluding archived repos and untouched upstream backup forks, auto-detecting modified forks (including feature-branch-only work), and extracting package/import aliases and manifest dependencies.

## Progressive disclosure

Start at the narrowest command that answers the question and stop as soon as you have the answer:

1. **Targeted lookup (default, ~200–900 tokens):**
   ```bash
   node <skill-dir>/scripts/atlas.mjs find <keywords> [--type lib|data|skill|ext|fork|app] [--limit N]
   node <skill-dir>/scripts/atlas.mjs consumers <repo-or-package> [--deep]
   node <skill-dir>/scripts/atlas.mjs ci [repos...] [--failing]
   ```
   - `consumers` resolves repo, distribution, and import aliases across all active originals and modified forks from manifests; add `--deep` for live `gh search code` on original default branches (GitHub Code Search omits forks).
   - `ci` always queries GitHub live; pass a single repo to include recent Actions runs and URLs.

2. **Broad orientation (only when browsing widely or `find` misses):**
   ```bash
   node <skill-dir>/scripts/atlas.mjs map [--type ...] [--json]
   ```
   Add `--include-backups` or `--include-archived` only when the user specifically asks about backup forks or archived repos. Add `--fresh` to bypass the 5-minute sync TTL after recent pushes.

3. **Candidate inspection (1 call, no cloning):**
   ```bash
   node <skill-dir>/scripts/atlas.mjs inspect <repo>
   ```
   Returns full description, root tree, package aliases, recent commits (on the active custom branch for modified forks), open PRs, and a README excerpt.

4. **Deep code / runtime:** fetch targeted files via `gh api` or clone/inspect local checkouts only when the task requires source-level work.

## Optional hygiene check

```bash
node <skill-dir>/scripts/atlas.mjs doctor
```
Reports active repos missing descriptions/README summaries and modified forks with stale custom branches (>180 days).

## Guardrails

- **Read-only by default:** `atlas.mjs` never mutates GitHub state. Ask before modifying any repository or metadata, and present the full affected set and per-repo plan before coordinated multi-repo changes.
- **Grounded evidence:** cite repo names, branches, manifest specs, or run URLs; distinguish confirmed findings from unchecked repos.
- **Verify static lists:** treat hand-maintained repo lists (e.g., a `MAP.md`) as clues to verify against `atlas.mjs`, never as the inventory.
