# Repository metadata maintenance

Use this guide when creating or repairing GitHub descriptions and topics for repositories in the constellation. Metadata is a routing index for agents, not marketing copy.

## Policy

Use a **dense description and thin topics**:

- **Description:** one dense, coherent routing abstract up to GitHub's 350-character cap—dense enough to rule the repo in or out without opening the README. State what the repo is, its domain, its main purpose, and any boundary or distinction that separates it from adjacent repos.
- **Package/import aliases:** if a library's distribution or import name differs from the repo name, include it in the description so L0 discovery matches it directly.
- **Status cues:** mention status only when it changes routing (`abandoned`, `reference archive`, `data-only`, `personal miscellaneous dump`). Omit routine states (`active`, `in use`, `early development`, `experimental`) unless explicitly requested. GitHub's native `archived` flag is authoritative for archival state; never use `abandoned` as a topic.
- **Topics (1–3 max):** coarse retrieval facets that reuse existing vocabulary instead of inventing synonyms. Do not repeat the description mechanically.
  - **Allowed:** coarse domain facets and the closed role vocabulary in `SKILL.md` (singular canonical spelling only; plain apps need no role topic). A target platform/ecosystem topic (e.g. `pi`, `android`) is only warranted when it is a primary retrieval bucket spanning multiple repos—never as a default tag.
  - **Avoid:** language, framework, integration, library, or lifecycle topics (`python`, `kotlin`, `uv`, `wip`, `active`, etc.) added merely because they appear in the repo—with only 1–3 slots, those waste topic budget.

## Skip and fork scope

- **Pure backup forks:** do not add topics or rewrite descriptions for untouched upstream mirrors (`ahead_by == 0`, no owner-authored branches, no existing owner curation). Leaving `topics` empty keeps them out of the routing index.
- **Profile repos (`<owner>/<owner>`):** leave untagged unless intentionally cataloged.
- **Modified forks:** maintain metadata normally when the owner has commits on the default branch or custom branches; note the fork's custom focus over upstream.
- **Curated archive forks:** if an unmodified fork is intentionally kept as a reference, label it clearly (e.g. `reference archive`) with 1–3 topics.

## Workflow

1. **Fetch current state:** read the repo's description, topics, visibility, `fork`, and `archived` fields. If `fork` is true, confirm owner commits or intentional curation before editing.
2. **Check ground truth:** inspect only the cheapest evidence needed (`README.md` intro, top-level structure, manifest) and compare it against the current GitHub description to catch drift.
3. **Check existing vocabulary:** reuse the L0 inventory if already fetched in this session; otherwise aggregate current topic counts first:

   ```bash
   gh api --paginate \
     'user/repos?visibility=all&affiliation=owner&per_page=100' \
     --jq '.[].topics[]?' | sort | uniq -c | sort -nr
   ```

4. **Draft and confirm:** propose the before/after description (able to rule the repo in or out without opening the README) and 1–3 topics, plus confidence, and wait for explicit approval.
5. **Apply atomically and verify:** update the description and replace the full topic set (preferring `PUT /topics` over `gh repo edit --add-topic` so stale topics don't linger), then re-fetch to verify:

   ```bash
   gh repo edit OWNER/REPO --description "..."
   gh api -X PUT repos/OWNER/REPO/topics -f 'names[]=topic-a' -f 'names[]=topic-b'
   gh api repos/OWNER/REPO --jq '{description, topics}'
   ```
