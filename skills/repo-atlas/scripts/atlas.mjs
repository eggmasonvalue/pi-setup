#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCHEMA_VERSION = 1;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const GRAPHQL_BATCH_SIZE = 15;
const SUMMARY_MAX_LEN = 145;

// ---------------------------------------------------------------------------
// Cache path & persistence
// ---------------------------------------------------------------------------

function cacheFilePath() {
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? process.env.LOCALAPPDATA
      : path.join(os.homedir(), ".cache"));
  return path.join(base, "repo-atlas", "state.json");
}

function loadCache() {
  const file = cacheFilePath();
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === SCHEMA_VERSION && parsed.repos) {
      return parsed;
    }
  } catch {
    // Missing or unreadable cache — clean rebuild.
  }
  return null;
}

function saveCache(state) {
  const file = cacheFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// GitHub CLI wrappers (direct argv, UTF-8, zero shell interpolation)
// ---------------------------------------------------------------------------

function gh(args, input = undefined) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      input,
      maxBuffer: 50 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = (err.stderr || "").toString().trim();
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${stderr || err.message}`);
  }
}

function ghJson(args, input = undefined) {
  const out = gh(args, input).trim();
  return out ? JSON.parse(out) : null;
}

function ghGraphql(query, variables = {}) {
  const payload = JSON.stringify({ query, variables });
  const res = ghJson(["api", "graphql", "--input", "-"], payload);
  if (res?.errors?.length && !res?.data) {
    throw new Error(`GraphQL error: ${res.errors.map((e) => e.message).join("; ")}`);
  }
  return res.data;
}

function fetchRestInventory() {
  // Single paginated REST pass (~1s for ~84 repos). Outputs NDJSON (one object per line).
  const out = gh([
    "api",
    "--paginate",
    "user/repos?visibility=all&affiliation=owner&per_page=100",
    "--jq",
    ".[] | {name, full_name, description, topics, archived, fork, private: .private, html_url, language, created_at, pushed_at, default_branch, is_template, size}",
  ]);
  const repos = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) repos.push(JSON.parse(trimmed));
  }
  return repos;
}

function fetchViewerLogin(repos) {
  if (repos.length > 0 && repos[0].full_name) {
    return repos[0].full_name.split("/")[0];
  }
  return gh(["api", "user", "--jq", ".login"]).trim();
}

// ---------------------------------------------------------------------------
// Fork classification (exact branch-OID fast path + paginated refs + compare)
// ---------------------------------------------------------------------------

function fetchForkBranchesBatch(owner, repoNames) {
  // Fetch parent + first 50 branches for up to 15 forks in one GraphQL call.
  const results = new Map();
  for (let i = 0; i < repoNames.length; i += GRAPHQL_BATCH_SIZE) {
    const chunk = repoNames.slice(i, i + GRAPHQL_BATCH_SIZE);
    const blocks = chunk.map(
      (name, idx) => `
      f${idx}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        parent {
          nameWithOwner
          defaultBranchRef { name target { ... on Commit { oid } } }
        }
        refs(refPrefix: "refs/heads/", first: 50) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name
            target {
              ... on Commit {
                oid
                committedDate
                author { user { login } }
              }
            }
          }
        }
      }`
    );
    const data = ghGraphql(`query { ${blocks.join("\n")} }`);
    chunk.forEach((name, idx) => {
      const r = data?.[`f${idx}`];
      const branches = (r?.refs?.nodes || []).map((n) => ({
        name: n.name,
        oid: n.target?.oid || null,
        committedDate: n.target?.committedDate || null,
        authorLogin: n.target?.author?.user?.login || null,
      }));
      let cursor = r?.refs?.pageInfo?.hasNextPage ? r.refs.pageInfo.endCursor : null;
      while (cursor) {
        const extra = fetchRepoBranchesPage(owner, name, cursor);
        branches.push(...extra.branches);
        cursor = extra.nextCursor;
      }
      results.set(name, { parent: r?.parent || null, branches });
    });
  }
  return results;
}

function fetchRepoBranchesPage(owner, repo, cursor) {
  const query = `
    query($owner: String!, $repo: String!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        refs(refPrefix: "refs/heads/", first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name
            target {
              ... on Commit {
                oid
                committedDate
                author { user { login } }
              }
            }
          }
        }
      }
    }`;
  const data = ghGraphql(query, { owner, repo, cursor });
  const refs = data?.repository?.refs;
  return {
    branches: (refs?.nodes || []).map((n) => ({
      name: n.name,
      oid: n.target?.oid || null,
      committedDate: n.target?.committedDate || null,
      authorLogin: n.target?.author?.user?.login || null,
    })),
    nextCursor: refs?.pageInfo?.hasNextPage ? refs.pageInfo.endCursor : null,
  };
}

function fetchParentBranchOids(parentFullName) {
  const [owner, repo] = parentFullName.split("/");
  const oids = new Set();
  const byName = new Map();
  let cursor = null;
  const query = `
    query($owner: String!, $repo: String!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        defaultBranchRef { name target { ... on Commit { oid } } }
        refs(refPrefix: "refs/heads/", first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name
            target { ... on Commit { oid } }
          }
        }
      }
    }`;
  let defaultBranch = null;
  while (true) {
    const data = ghGraphql(query, { owner, repo, cursor });
    const r = data?.repository;
    if (!r) break;
    if (!defaultBranch && r.defaultBranchRef) {
      defaultBranch = r.defaultBranchRef.name;
      if (r.defaultBranchRef.target?.oid) oids.add(r.defaultBranchRef.target.oid);
    }
    for (const n of r.refs?.nodes || []) {
      if (n.target?.oid) {
        oids.add(n.target.oid);
        byName.set(n.name, n.target.oid);
      }
    }
    if (!r.refs?.pageInfo?.hasNextPage) break;
    cursor = r.refs.pageInfo.endCursor;
  }
  return { defaultBranch, oids, byName };
}

function classifyFork(owner, repoMeta, prefetched, prevCached) {
  const { parent, branches } = prefetched;
  const branchMap = Object.fromEntries(branches.map((b) => [b.name, b.oid]));

  // If branch OIDs are identical to our previous check, reuse fork analysis directly.
  if (
    prevCached?.fork_info &&
    prevCached.fork_info.branch_oids &&
    JSON.stringify(prevCached.fork_info.branch_oids) === JSON.stringify(branchMap)
  ) {
    return prevCached.fork_info;
  }

  // Detached fork (parent deleted or inaccessible) -> fail open as active modified.
  if (!parent?.nameWithOwner) {
    return {
      status: "detached",
      parent: null,
      branch_oids: branchMap,
      custom_branches: [],
    };
  }

  const parentDefaultOid = parent.defaultBranchRef?.target?.oid || null;
  const parentDefaultName = parent.defaultBranchRef?.name || repoMeta.default_branch;

  // Fast path 1: single-branch fork whose tip OID matches parent default branch exactly.
  if (branches.length === 1 && branches[0].oid && branches[0].oid === parentDefaultOid) {
    return {
      status: "backup",
      parent: parent.nameWithOwner,
      parent_default: parentDefaultName,
      branch_oids: branchMap,
      custom_branches: [],
    };
  }

  const forkCreatedMs = Date.parse(repoMeta.created_at || 0);
  const ownerLower = owner.toLowerCase();

  // Pre-filter before touching parent refs: skip branches matching parentDefaultOid or older than fork without owner tip.
  const preCandidates = branches.filter((b) => {
    if (!b.oid || b.oid === parentDefaultOid) return false;
    const tipByOwner = b.authorLogin && b.authorLogin.toLowerCase() === ownerLower;
    const tipAfterFork = b.committedDate ? Date.parse(b.committedDate) >= forkCreatedMs : false;
    return tipByOwner || tipAfterFork;
  });

  if (!preCandidates.length) {
    return {
      status: "backup",
      parent: parent.nameWithOwner,
      parent_default: parentDefaultName,
      branch_oids: branchMap,
      custom_branches: [],
    };
  }

  // Fetch parent branch OIDs only when candidate branches exist.
  let parentRefs = { defaultBranch: parentDefaultName, oids: new Set(), byName: new Map() };
  try {
    parentRefs = fetchParentBranchOids(parent.nameWithOwner);
  } catch {
    if (parentDefaultOid) parentRefs.oids.add(parentDefaultOid);
  }

  const customBranches = [];

  for (const b of preCandidates) {
    if (parentRefs.oids.has(b.oid)) continue;

    const tipByOwner = b.authorLogin && b.authorLogin.toLowerCase() === ownerLower;
    const base = parentRefs.byName.has(b.name) ? b.name : parentRefs.defaultBranch || parentDefaultName;
    try {
      const cmp = ghJson([
        "api",
        `repos/${parent.nameWithOwner}/compare/${encodeURIComponent(base)}...${owner}:${encodeURIComponent(b.name)}`,
      ]);
      if (!cmp || !cmp.ahead_by || cmp.ahead_by <= 0) continue;

      const commits = cmp.commits || [];
      const hasOwnerWork = commits.some((c) => {
        const aLogin = c.author?.login?.toLowerCase();
        const cLogin = c.committer?.login?.toLowerCase();
        if (aLogin === ownerLower || cLogin === ownerLower) return true;
        const cDate = Date.parse(c.commit?.committer?.date || c.commit?.author?.date || 0);
        return cDate >= forkCreatedMs;
      });
      if (!hasOwnerWork) continue;

      const headlines = commits
        .slice(-5)
        .reverse()
        .map((c) => (c.commit?.message || "").split(/\r?\n/)[0].trim())
        .filter(Boolean);
      const files = (cmp.files || []).slice(0, 12).map((f) => f.filename);

      customBranches.push({
        name: b.name,
        ahead: cmp.ahead_by,
        last_commit: b.committedDate,
        headlines,
        files,
      });
    } catch {
      // If compare fails (e.g. unrelated histories), keep branch if tip is by owner.
      if (tipByOwner) {
        customBranches.push({
          name: b.name,
          ahead: null,
          last_commit: b.committedDate,
          headlines: [],
          files: [],
        });
      }
    }
  }

  return {
    status: customBranches.length > 0 ? "modified" : "backup",
    parent: parent.nameWithOwner,
    parent_default: parentDefaultName,
    branch_oids: branchMap,
    custom_branches: customBranches,
  };
}

// ---------------------------------------------------------------------------
// Batched GraphQL manifest & tree extraction (only for changed active repos)
// ---------------------------------------------------------------------------

function buildManifestBatchQuery(owner, items) {
  // items: [{ alias, name, ref }]
  const blocks = items.map(({ alias, name, ref }) => {
    const r = JSON.stringify(ref);
    const rColon = (p) => JSON.stringify(`${ref}:${p}`);
    return `
      ${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        head: object(expression: ${r}) { ... on Commit { oid } }
        root: object(expression: ${rColon("")}) { ... on Tree { entries { name type } } }
        src: object(expression: ${rColon("src")}) { ... on Tree { entries { name type } } }
        workflows: object(expression: ${rColon(".github/workflows")}) { ... on Tree { entries { name } } }
        readme: object(expression: ${rColon("README.md")}) { ... on Blob { text } }
        readmeLower: object(expression: ${rColon("readme.md")}) { ... on Blob { text } }
        pyproject: object(expression: ${rColon("pyproject.toml")}) { ... on Blob { text } }
        pkgjson: object(expression: ${rColon("package.json")}) { ... on Blob { text } }
        cargo: object(expression: ${rColon("Cargo.toml")}) { ... on Blob { text } }
        gomod: object(expression: ${rColon("go.mod")}) { ... on Blob { text } }
        skillmd: object(expression: ${rColon("SKILL.md")}) { ... on Blob { text } }
        extManifest: object(expression: ${rColon("manifest.json")}) { ... on Blob { text } }
      }`;
  });
  return `query { ${blocks.join("\n")} }`;
}

// ---------------------------------------------------------------------------
// Lightweight, defensive manifest parsers (zero external dependencies)
// ---------------------------------------------------------------------------

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function parseTomlSections(text) {
  const sections = { "": [] };
  let current = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const m = line.match(/^\[([^\]]+)\]$/);
    if (m) {
      current = m[1].trim();
      if (!sections[current]) sections[current] = [];
    } else {
      sections[current].push(line);
    }
  }
  return sections;
}

function extractTomlString(lines, key) {
  const re = new RegExp(`^${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  for (const line of lines) {
    const m = line.match(re);
    if (m) return m[1] ?? m[2] ?? null;
  }
  return null;
}

function extractTomlArrayStrings(lines, key) {
  const joined = lines.join("\n");
  const re = new RegExp(`(?:^|\\n)${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`);
  const m = joined.match(re);
  if (!m) return [];
  const items = [];
  const strRe = /"([^"]+)"|'([^']+)'/g;
  let sm;
  while ((sm = strRe.exec(m[1])) !== null) {
    items.push(sm[1] ?? sm[2]);
  }
  return items;
}

function normalizePkgName(name) {
  return (name || "")
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[-_.]+/g, "-");
}

function parsePythonDepSpec(spec) {
  const trimmed = spec.trim();
  const gitMatch = trimmed.match(/github\.com[:/]([^/\s]+)\/([^/\s@#.]+?)(?:\.git)?(?:[@#\s]|$)/i);
  const nameMatch = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return {
    name: nameMatch ? nameMatch[1] : null,
    gitRepo: gitMatch ? `${gitMatch[1]}/${gitMatch[2]}` : null,
    spec: trimmed,
  };
}

function parsePyproject(text, rootEntries, srcEntries) {
  const sections = parseTomlSections(text);
  const proj = sections["project"] || sections["tool.poetry"] || [];
  const name = extractTomlString(proj, "name");
  const description = extractTomlString(proj, "description");
  const hasBuildSystem = Boolean(sections["build-system"]?.length);
  const hasScripts = Boolean(sections["project.scripts"]?.length || sections["tool.poetry.scripts"]?.length);

  const deps = [];
  for (const spec of extractTomlArrayStrings(proj, "dependencies")) {
    deps.push({ manifest: "pyproject.toml", ...parsePythonDepSpec(spec) });
  }
  // Optional dependencies
  for (const [secName, secLines] of Object.entries(sections)) {
    if (secName === "project.optional-dependencies") {
      const joined = secLines.join("\n");
      const strRe = /"([^"]+)"|'([^']+)'/g;
      let sm;
      while ((sm = strRe.exec(joined)) !== null) {
        const val = sm[1] ?? sm[2];
        if (val) deps.push({ manifest: "pyproject.toml", ...parsePythonDepSpec(val) });
      }
    }
    if (secName === "tool.uv.sources") {
      for (const line of secLines) {
        const km = line.match(/^([A-Za-z0-9._-]+)\s*=\s*(.+)$/);
        if (km) {
          const gitMatch = km[2].match(/github\.com[:/]([^/\s"']+)\/([^/\s"'.]+?)(?:\.git)?(?:["'\s}]|$)/i);
          const existing = deps.find((d) => normalizePkgName(d.name) === normalizePkgName(km[1]));
          if (existing) {
            if (gitMatch) existing.gitRepo = `${gitMatch[1]}/${gitMatch[2]}`;
            existing.spec = `${existing.spec} (${km[2].trim()})`;
          } else {
            deps.push({
              manifest: "pyproject.toml",
              name: km[1],
              gitRepo: gitMatch ? `${gitMatch[1]}/${gitMatch[2]}` : null,
              spec: `${km[1]} = ${km[2].trim()}`,
            });
          }
        }
      }
    }
  }

  // Infer Python import package names from src/ layout (avoids false positives on root output/references dirs).
  const ignoreDirs = new Set(["tests", "test", "docs", "scripts", "examples", "data", "assets", "__pycache__"]);
  const imports = [];
  for (const e of srcEntries) {
    if (e.type === "tree" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(e.name) && !ignoreDirs.has(e.name.toLowerCase())) {
      imports.push(e.name);
    }
  }

  return {
    distName: name,
    imports: imports.slice(0, 4),
    description,
    isLibraryCandidate: hasBuildSystem && !hasScripts,
    deps,
  };
}

function parsePackageJson(text) {
  try {
    const pkg = JSON.parse(text);
    const deps = [];
    for (const group of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const [depName, ver] of Object.entries(pkg[group] || {})) {
        const verStr = String(ver);
        const gitMatch = verStr.match(/github(?:\.com)?[:/]([^/\s#]+)\/([^/\s#.]+?)(?:\.git)?(?:[#\s]|$)/i);
        deps.push({
          manifest: "package.json",
          name: depName,
          gitRepo: gitMatch ? `${gitMatch[1]}/${gitMatch[2]}` : null,
          spec: `${depName}: ${verStr}`,
        });
      }
    }
    const isLibraryCandidate = Boolean((pkg.exports || pkg.main || pkg.module) && !pkg.private);
    const isPiPackage = Boolean(pkg.pi || (pkg.keywords || []).includes("pi-package"));
    return {
      distName: pkg.name || null,
      description: pkg.description || null,
      isLibraryCandidate,
      isPiPackage,
      deps,
    };
  } catch {
    return null;
  }
}

function parseCargoToml(text) {
  const sections = parseTomlSections(text);
  const pkg = sections["package"] || [];
  const name = extractTomlString(pkg, "name");
  const description = extractTomlString(pkg, "description");
  const deps = [];
  for (const line of sections["dependencies"] || []) {
    const km = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (km) {
      const gitMatch = km[2].match(/github\.com[:/]([^/\s"']+)\/([^/\s"'.]+?)(?:\.git)?(?:["'\s}]|$)/i);
      deps.push({
        manifest: "Cargo.toml",
        name: km[1],
        gitRepo: gitMatch ? `${gitMatch[1]}/${gitMatch[2]}` : null,
        spec: `${km[1]} = ${km[2].trim()}`,
      });
    }
  }
  return { distName: name, description, deps };
}

function parseGoMod(text) {
  const modMatch = text.match(/^module\s+(\S+)/m);
  const deps = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:require\s+)?(github\.com\/([^/\s]+)\/([^/\s]+))\s+(\S+)/);
    if (m) {
      deps.push({
        manifest: "go.mod",
        name: m[3],
        gitRepo: `${m[2]}/${m[3]}`,
        spec: `${m[1]} ${m[4]}`,
      });
    }
  }
  return { distName: modMatch ? modMatch[1].split("/").pop() : null, deps };
}

function extractReadmeSummary(text) {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  let inCode = false;
  const paragraph = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (!line) {
      if (paragraph.length) break;
      continue;
    }
    if (
      line.startsWith("#") ||
      line.startsWith("![") ||
      line.startsWith("[![") ||
      line.startsWith("<") ||
      line.startsWith("---") ||
      line.startsWith("===") ||
      line.startsWith(">")
    ) {
      continue;
    }
    paragraph.push(line);
    if (paragraph.join(" ").length >= 220) break;
  }
  if (!paragraph.length) return null;
  const clean = paragraph
    .join(" ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, 260);
}

function extractRepoDetails(restRepo, gqlNode, forkInfo) {
  const rootEntries = gqlNode?.root?.entries || [];
  const srcEntries = gqlNode?.src?.entries || [];
  const rootNames = new Set(rootEntries.map((e) => e.name));
  const hasWorkflows = Boolean(gqlNode?.workflows?.entries?.length);

  const aliases = new Set();
  const deps = [];
  let manifestDesc = null;
  const types = new Set();

  if (gqlNode?.pyproject?.text) {
    const py = parsePyproject(gqlNode.pyproject.text, rootEntries, srcEntries);
    if (py.distName) aliases.add(py.distName);
    for (const imp of py.imports) aliases.add(imp);
    if (py.description && !manifestDesc) manifestDesc = py.description;
    if (py.isLibraryCandidate) types.add("lib");
    deps.push(...py.deps);
  }
  if (gqlNode?.pkgjson?.text) {
    const js = parsePackageJson(gqlNode.pkgjson.text);
    if (js) {
      if (js.distName) aliases.add(js.distName);
      if (js.description && !manifestDesc) manifestDesc = js.description;
      if (js.isLibraryCandidate) types.add("lib");
      if (js.isPiPackage) types.add("skill");
      deps.push(...js.deps);
    }
  }
  if (gqlNode?.cargo?.text) {
    const cg = parseCargoToml(gqlNode.cargo.text);
    if (cg.distName) aliases.add(cg.distName);
    if (cg.description && !manifestDesc) manifestDesc = cg.description;
    deps.push(...cg.deps);
  }
  if (gqlNode?.gomod?.text) {
    const gm = parseGoMod(gqlNode.gomod.text);
    if (gm.distName) aliases.add(gm.distName);
    deps.push(...gm.deps);
  }
  if (gqlNode?.skillmd?.text || rootNames.has("skills") || (restRepo.topics || []).includes("agent-skill")) {
    types.add("skill");
  }
  if (gqlNode?.extManifest?.text && /"manifest_version"\s*:/.test(gqlNode.extManifest.text)) {
    types.add("ext");
  }
  if ((restRepo.topics || []).includes("shared-library")) types.add("lib");
  if ((restRepo.topics || []).includes("data-repository")) types.add("data");
  if ((restRepo.topics || []).includes("chrome-extension")) types.add("ext");
  const hasAppDir = rootEntries.some((e) => /\.html$/i.test(e.name) || /^(web|site|app|src|content)$/i.test(e.name));
  if (
    !gqlNode?.pyproject?.text &&
    !gqlNode?.pkgjson?.text &&
    !gqlNode?.cargo?.text &&
    !gqlNode?.gomod?.text &&
    !hasAppDir &&
    rootEntries.some((e) => /\.(parquet|csv|db|sqlite|jsonl)$/i.test(e.name) || e.name === "data")
  ) {
    types.add("data");
  }

  const readmeText = gqlNode?.readme?.text || gqlNode?.readmeLower?.text || "";
  const readmeSummary = extractReadmeSummary(readmeText);

  let forkFallbackSummary = null;
  if (forkInfo?.custom_branches?.length) {
    const parts = forkInfo.custom_branches
      .map((b) => `${b.name}${b.headlines.length ? `: ${b.headlines[0]}` : ""}`)
      .join("; ");
    forkFallbackSummary = `Custom work on ${parts}`;
  }

  return {
    head_oid: gqlNode?.head?.oid || null,
    has_workflows: hasWorkflows,
    root_entries: rootEntries.map((e) => e.name).slice(0, 30),
    aliases: [...aliases],
    types: [...types],
    manifest_description: manifestDesc,
    readme_summary: readmeSummary,
    fork_fallback_summary: forkFallbackSummary,
    deps,
  };
}

// ---------------------------------------------------------------------------
// Incremental sync engine
// ---------------------------------------------------------------------------

function syncInventory({ force = false, rebuild = false } = {}) {
  const existing = rebuild ? null : loadCache();
  const now = Date.now();
  if (existing && !force && now - existing.synced_at < DEFAULT_TTL_MS) {
    return { state: existing, fresh: false, warning: null };
  }

  try {
    const restRepos = fetchRestInventory();
    const login = fetchViewerLogin(restRepos);
    const prevRepos = existing?.repos || {};
    const nextRepos = {};

    const changedForks = [];
    const needManifests = [];

    for (const r of restRepos) {
      const prev = prevRepos[r.name];
      const pushedUnchanged = Boolean(prev && prev.pushed_at === r.pushed_at);

      let forkInfo = null;
      if (r.fork && !r.archived) {
        if (pushedUnchanged && prev.fork_info) {
          forkInfo = prev.fork_info;
        } else {
          changedForks.push(r);
        }
      }

      nextRepos[r.name] = {
        name: r.name,
        full_name: r.full_name,
        url: r.html_url,
        description: r.description || "",
        topics: r.topics || [],
        archived: Boolean(r.archived),
        fork: Boolean(r.fork),
        private: Boolean(r.private),
        language: r.language || null,
        created_at: r.created_at,
        pushed_at: r.pushed_at,
        default_branch: r.default_branch,
        is_profile: r.name.toLowerCase() === login.toLowerCase(),
        fork_info: forkInfo,
        details: pushedUnchanged ? prev.details || null : null,
      };
    }

    // Classify only forks whose pushed_at changed (or weren't cached), fetching branch maps in batches.
    if (changedForks.length) {
      const prefetched = fetchForkBranchesBatch(
        login,
        changedForks.map((r) => r.name)
      );
      for (const r of changedForks) {
        const prev = prevRepos[r.name];
        nextRepos[r.name].fork_info = classifyFork(
          login,
          r,
          prefetched.get(r.name) || { parent: null, branches: [] },
          prev
        );
      }
    }

    // Decide which active repos need manifest/README extraction.
    for (const repo of Object.values(nextRepos)) {
      if (repo.archived || repo.is_profile) continue;
      if (repo.fork && repo.fork_info?.status === "backup") continue;
      if (!repo.details) {
        // For modified forks whose default branch is untouched, inspect their most recent custom branch!
        let inspectRef = repo.default_branch || "HEAD";
        if (repo.fork && repo.fork_info?.custom_branches?.length) {
          const sorted = [...repo.fork_info.custom_branches].sort((a, b) =>
            (b.last_commit || "").localeCompare(a.last_commit || "")
          );
          inspectRef = sorted[0].name;
        }
        needManifests.push({ repo, ref: inspectRef });
      }
    }

    // Batch-fetch manifests & trees via GraphQL.
    for (let i = 0; i < needManifests.length; i += GRAPHQL_BATCH_SIZE) {
      const chunk = needManifests.slice(i, i + GRAPHQL_BATCH_SIZE);
      const queryItems = chunk.map((item, idx) => ({
        alias: `r${idx}`,
        name: item.repo.name,
        ref: item.ref,
      }));
      const data = ghGraphql(buildManifestBatchQuery(login, queryItems));
      chunk.forEach((item, idx) => {
        const node = data?.[`r${idx}`];
        item.repo.details = extractRepoDetails(item.repo, node, item.repo.fork_info);
      });
    }

    // Promote any owned repo that is depended on by another active owned repo to `lib`.
    const ownedAliasToRepo = buildAliasLookup(nextRepos);
    for (const repo of Object.values(nextRepos)) {
      if (repo.archived || (repo.fork && repo.fork_info?.status === "backup")) continue;
      for (const dep of repo.details?.deps || []) {
        const target = matchOwnedTarget(dep, login, ownedAliasToRepo);
        if (target && target !== repo.name) {
          const tRepo = nextRepos[target];
          if (tRepo?.details && !tRepo.details.types.includes("lib")) {
            tRepo.details.types.push("lib");
          }
        }
      }
    }

    const state = {
      version: SCHEMA_VERSION,
      owner: login,
      synced_at: now,
      repos: nextRepos,
    };
    saveCache(state);
    return {
      state,
      fresh: true,
      updatedForks: changedForks.length,
      updatedManifests: needManifests.length,
      warning: null,
    };
  } catch (err) {
    if (existing) {
      const ageMin = Math.round((now - existing.synced_at) / 60000);
      return {
        state: existing,
        fresh: false,
        warning: `[repo-atlas] live sync failed (${err.message}); using stale cache (${ageMin}m old)`,
      };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Alias & dependency resolution
// ---------------------------------------------------------------------------

function buildAliasLookup(reposMap) {
  const lookup = new Map(); // normalized key -> Set(repoName)
  const add = (key, repoName) => {
    const norm = normalizePkgName(key);
    if (!norm) return;
    if (!lookup.has(norm)) lookup.set(norm, new Set());
    lookup.get(norm).add(repoName);
  };
  for (const repo of Object.values(reposMap)) {
    if (repo.archived) continue;
    add(repo.name, repo.name);
    for (const a of repo.details?.aliases || []) add(a, repo.name);
  }
  return lookup;
}

function matchOwnedTarget(dep, owner, aliasLookup) {
  const ownerLower = owner.toLowerCase();
  if (dep.gitRepo) {
    const [gOwner, gRepo] = dep.gitRepo.split("/");
    if (gOwner.toLowerCase() === ownerLower) {
      const hits = aliasLookup.get(normalizePkgName(gRepo));
      if (hits?.size === 1) return [...hits][0];
    }
  }
  if (dep.name) {
    const hits = aliasLookup.get(normalizePkgName(dep.name));
    if (hits?.size === 1) return [...hits][0];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Formatting & filtering
// ---------------------------------------------------------------------------

function repoSummary(repo) {
  return (
    repo.description ||
    repo.details?.manifest_description ||
    repo.details?.readme_summary ||
    repo.details?.fork_fallback_summary ||
    "(no description)"
  );
}

function truncate(text, maxLen = SUMMARY_MAX_LEN) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).trimEnd() + "…";
}

function filterRepos(state, opts) {
  const all = Object.values(state.repos);
  let archivedHidden = 0;
  let backupsHidden = 0;
  let profileHidden = 0;
  const kept = [];

  let totalUnfiltered = 0;

  for (const r of all) {
    if (r.archived) {
      if (!opts.includeArchived) {
        archivedHidden++;
        continue;
      }
    }
    if (r.is_profile && !opts.includeProfile) {
      profileHidden++;
      continue;
    }
    if (r.fork && !r.archived && r.fork_info?.status === "backup") {
      if (!opts.includeBackups) {
        backupsHidden++;
        continue;
      }
    }
    totalUnfiltered++;
    if (opts.type) {
      const t = opts.type.toLowerCase();
      if (t === "fork") {
        if (!r.fork) continue;
      } else if (t === "app") {
        if ((r.details?.types || []).length > 0) continue;
      } else {
        if (!(r.details?.types || []).includes(t)) continue;
      }
    }
    kept.push(r);
  }

  kept.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { kept, archivedHidden, backupsHidden, profileHidden, totalActive: totalUnfiltered };
}

function formatLine(repo) {
  const badges = [];
  if (repo.archived) badges.push("ARCHIVED");
  if (repo.fork) {
    const fi = repo.fork_info;
    if (fi?.status === "modified") {
      const sorted = [...(fi.custom_branches || [])].sort((a, b) =>
        (b.last_commit || "").localeCompare(a.last_commit || "")
      );
      const shown = sorted
        .slice(0, 2)
        .map((b) => `${b.name}${b.ahead != null ? ` +${b.ahead}` : ""}`);
      if (sorted.length > 2) shown.push(`+${sorted.length - 2} more`);
      badges.push(`FORK of ${fi.parent} | ${shown.join(", ")}`);
    } else if (fi?.status === "backup") {
      badges.push(`BACKUP FORK of ${fi.parent}`);
    } else if (fi?.status === "detached") {
      badges.push("DETACHED FORK");
    }
  }

  const types = repo.details?.types || [];
  const repoNorm = normalizePkgName(repo.name);
  const distinctAliases = (repo.details?.aliases || []).filter(
    (a) => normalizePkgName(a) !== repoNorm
  );
  if (types.includes("lib")) {
    const aliasText = distinctAliases.length ? `: ${distinctAliases.join(", ")}` : "";
    badges.push(`lib${aliasText}`);
  }
  for (const t of types) {
    if (t !== "lib") badges.push(t);
  }

  const badgeStr = badges.length ? ` [${badges.join(" | ")}]` : "";
  return `${repo.name}${badgeStr} — ${truncate(repoSummary(repo))}`;
}

function formatAge(ts) {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  return `${hr}h ago`;
}

function headerLine(label, state, hidden) {
  const parts = [];
  if (hidden.archivedHidden) parts.push(`${hidden.archivedHidden} archived`);
  if (hidden.backupsHidden) parts.push(`${hidden.backupsHidden} backup forks`);
  if (hidden.profileHidden) parts.push(`${hidden.profileHidden} profile`);
  const hiddenText = parts.length ? `; ${parts.join(", ")} hidden` : "";
  return `# ${label} (synced ${formatAge(state.synced_at)}${hiddenText})`;
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function cmdMap(opts) {
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);
  const res = filterRepos(state, opts);
  if (opts.json) {
    console.log(JSON.stringify(res.kept, null, 2));
    return;
  }
  console.log(headerLine(`${res.kept.length} active repos`, state, res));
  for (const r of res.kept) console.log(formatLine(r));
}

function scoreRepo(repo, rawQuery) {
  const q = rawQuery.toLowerCase().trim();
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;

  const name = repo.name.toLowerCase();
  const aliases = (repo.details?.aliases || []).map((a) => a.toLowerCase());
  const topics = (repo.topics || []).map((t) => t.toLowerCase());
  const types = (repo.details?.types || []).map((t) => t.toLowerCase());
  const desc = (repo.description || "").toLowerCase();
  const manifestDesc = (repo.details?.manifest_description || "").toLowerCase();
  const readme = (repo.details?.readme_summary || "").toLowerCase();
  const lang = (repo.language || "").toLowerCase();
  const forkText = (repo.fork_info?.custom_branches || [])
    .flatMap((b) => [b.name, ...(b.headlines || []), ...(b.files || [])])
    .join(" ")
    .toLowerCase();
  const fullBlob = [name, ...aliases, ...topics, ...types, desc, manifestDesc, readme, lang, forkText].join(" ");

  let score = 0;
  if (name === q || aliases.includes(q)) score += 100;
  else if (name.includes(q) || aliases.some((a) => a.includes(q))) score += 45;
  if (topics.includes(q)) score += 40;
  if (desc.includes(q)) score += 25;

  let matchedTokens = 0;
  for (const tok of tokens) {
    let tokScore = 0;
    if (name.includes(tok)) tokScore += 18;
    if (aliases.some((a) => a.includes(tok))) tokScore += 16;
    if (topics.some((t) => t.includes(tok))) tokScore += 15;
    if (types.includes(tok)) tokScore += 12;
    if (desc.includes(tok)) tokScore += 10;
    if (manifestDesc.includes(tok)) tokScore += 7;
    if (readme.includes(tok)) tokScore += 6;
    if (forkText.includes(tok)) tokScore += 8;
    if (lang === tok) tokScore += 8;
    if (tokScore > 0) {
      matchedTokens++;
      score += tokScore;
    } else if (fullBlob.includes(tok.replace(/s$/, "")) && tok.length > 3) {
      matchedTokens++;
      score += 4;
    }
  }

  // Strongly prefer repos matching ALL query tokens.
  if (tokens.length > 1 && matchedTokens === tokens.length) score += 25;
  if (matchedTokens === 0) return 0;
  return score;
}

function cmdFind(queryTerms, opts) {
  const query = queryTerms.join(" ").trim();
  if (!query && !opts.type) {
    console.error("Usage: atlas.mjs find <query> [--type lib|data|skill|ext|fork|app] [--limit N]");
    process.exit(2);
  }
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);
  const res = filterRepos(state, opts);

  let ranked;
  if (!query) {
    ranked = res.kept.map((r) => ({ repo: r, score: 1 }));
  } else {
    ranked = res.kept
      .map((r) => ({ repo: r, score: scoreRepo(r, query) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.repo.name.localeCompare(b.repo.name));
  }

  const limit = opts.limit || 20;
  const shown = ranked.slice(0, limit);
  if (opts.json) {
    console.log(JSON.stringify(shown.map((x) => x.repo), null, 2));
    return;
  }
  const typeNote = opts.type ? ` (type: ${opts.type})` : "";
  console.log(
    headerLine(
      `${shown.length}${ranked.length > limit ? ` of ${ranked.length}` : ""} matches${typeNote} / ${res.totalActive} active`,
      state,
      res
    )
  );
  if (!shown.length) {
    console.log("(no matches — try broader terms or run `map` for the full active list)");
    return;
  }
  for (const { repo } of shown) console.log(formatLine(repo));
}

function cmdInspect(repoArg, opts) {
  if (!repoArg) {
    console.error("Usage: atlas.mjs inspect <repo>");
    process.exit(2);
  }
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);

  const key = Object.keys(state.repos).find((k) => k.toLowerCase() === repoArg.toLowerCase());
  const cached = key ? state.repos[key] : null;
  const repoName = cached ? cached.name : repoArg.includes("/") ? repoArg.split("/")[1] : repoArg;
  const owner = repoArg.includes("/") ? repoArg.split("/")[0] : state.owner;

  let ref = cached?.default_branch || "HEAD";
  if (cached?.fork && cached.fork_info?.custom_branches?.length) {
    const sorted = [...cached.fork_info.custom_branches].sort((a, b) =>
      (b.last_commit || "").localeCompare(a.last_commit || "")
    );
    ref = sorted[0].name;
  }

  const query = `
    query($owner: String!, $repo: String!, $ref: String!, $rootExpr: String!, $readmeExpr: String!, $readmeLowerExpr: String!) {
      repository(owner: $owner, name: $repo) {
        nameWithOwner
        url
        description
        isPrivate
        isArchived
        isFork
        pushedAt
        primaryLanguage { name }
        defaultBranchRef { name }
        repositoryTopics(first: 10) { nodes { topic { name } } }
        root: object(expression: $rootExpr) { ... on Tree { entries { name type } } }
        readme: object(expression: $readmeExpr) { ... on Blob { text } }
        readmeLower: object(expression: $readmeLowerExpr) { ... on Blob { text } }
        refObj: object(expression: $ref) {
          ... on Commit {
            history(first: 5) {
              nodes { oid committedDate messageHeadline author { user { login } name } }
            }
          }
        }
        pullRequests(states: OPEN, first: 5, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes { number title headRefName updatedAt }
        }
      }
    }`;

  const data = ghGraphql(query, {
    owner,
    repo: repoName,
    ref,
    rootExpr: `${ref}:`,
    readmeExpr: `${ref}:README.md`,
    readmeLowerExpr: `${ref}:readme.md`,
  });
  const r = data?.repository;
  if (!r) {
    console.error(`Repository not found: ${owner}/${repoName}`);
    process.exit(1);
  }

  const topics = (r.repositoryTopics?.nodes || []).map((n) => n.topic.name);
  console.log(`# ${r.nameWithOwner} (${r.isPrivate ? "private" : "public"}${r.isArchived ? ", archived" : ""})`);
  console.log(`URL: ${r.url}`);
  console.log(`Description: ${r.description || "(none)"}`);
  console.log(
    `Default branch: ${r.defaultBranchRef?.name || "-"} | Inspected ref: ${ref} | Language: ${r.primaryLanguage?.name || "-"} | Pushed: ${r.pushedAt}`
  );
  if (topics.length) console.log(`Topics: ${topics.join(", ")}`);

  if (cached?.fork_info) {
    const fi = cached.fork_info;
    console.log(`Fork: ${fi.status} (parent: ${fi.parent || "none"})`);
    for (const b of fi.custom_branches || []) {
      console.log(`  - branch ${b.name} (+${b.ahead ?? "?"} commits, last ${b.last_commit || "?"})`);
      if (b.headlines?.length) console.log(`    commits: ${b.headlines.slice(0, 3).join(" | ")}`);
      if (b.files?.length) console.log(`    files: ${b.files.slice(0, 8).join(", ")}`);
    }
  }

  if (cached?.details?.aliases?.length) {
    console.log(`Package/import aliases: ${cached.details.aliases.join(", ")}`);
  }
  if (cached?.details?.types?.length) {
    console.log(`Archetypes: ${cached.details.types.join(", ")}`);
  }

  const entries = (r.root?.entries || []).map((e) => (e.type === "tree" ? `${e.name}/` : e.name));
  if (entries.length) console.log(`Root (${ref}): ${entries.join(", ")}`);

  if (cached?.details?.deps?.length) {
    const ownedLookup = buildAliasLookup(state.repos);
    const ownedDeps = cached.details.deps.filter((d) => matchOwnedTarget(d, state.owner, ownedLookup));
    console.log(
      `Dependencies: ${cached.details.deps.length} declared${ownedDeps.length ? ` (${ownedDeps.length} owned: ${ownedDeps.map((d) => d.name || d.gitRepo).join(", ")})` : ""}`
    );
  }

  const commits = r.refObj?.history?.nodes || [];
  if (commits.length) {
    console.log(`Recent commits (${ref}):`);
    for (const c of commits) {
      const who = c.author?.user?.login || c.author?.name || "?";
      console.log(`  - ${c.oid.slice(0, 7)} ${(c.committedDate || "").slice(0, 10)} (${who}) ${c.messageHeadline}`);
    }
  }

  const prs = r.pullRequests?.nodes || [];
  if (prs.length) {
    console.log("Open PRs:");
    for (const p of prs) console.log(`  - #${p.number} [${p.headRefName}] ${p.title}`);
  }

  const readme = (r.readme?.text || r.readmeLower?.text || "").trim();
  if (readme) {
    console.log("\n--- README (excerpt) ---");
    console.log(readme.slice(0, 1200) + (readme.length > 1200 ? "\n…(truncated)" : ""));
  }
}

function cmdConsumers(targetArg, opts) {
  if (!targetArg) {
    console.error("Usage: atlas.mjs consumers <repo-or-package> [--deep]");
    process.exit(2);
  }
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);

  const aliasLookup = buildAliasLookup(state.repos);
  const normQuery = normalizePkgName(targetArg);

  // Resolve target repo if it matches an owned repo/alias.
  const matchedRepos = aliasLookup.get(normQuery);
  const targetRepoName = matchedRepos?.size === 1 ? [...matchedRepos][0] : null;
  const targetRepo = targetRepoName ? state.repos[targetRepoName] : null;

  const targetAliases = new Set([normQuery]);
  const displayAliases = new Set([targetArg]);
  if (targetRepo) {
    targetAliases.add(normalizePkgName(targetRepo.name));
    displayAliases.add(targetRepo.name);
    for (const a of targetRepo.details?.aliases || []) {
      targetAliases.add(normalizePkgName(a));
      displayAliases.add(a);
    }
  }

  const hits = [];
  const active = filterRepos(state, { includeArchived: false, includeBackups: false }).kept;
  for (const r of active) {
    if (targetRepo && r.name === targetRepo.name) continue;
    for (const dep of r.details?.deps || []) {
      const depNorm = normalizePkgName(dep.name);
      const gitRepoName = dep.gitRepo ? normalizePkgName(dep.gitRepo.split("/")[1]) : null;
      if (targetAliases.has(depNorm) || (gitRepoName && targetAliases.has(gitRepoName))) {
        hits.push({ repo: r.name, fork: r.fork, manifest: dep.manifest, spec: dep.spec });
      }
    }
  }

  console.log(
    `# Consumers of ${targetRepo ? targetRepo.name : targetArg} (aliases: ${[...displayAliases].join(", ")})`
  );
  if (!hits.length) {
    console.log("(no manifest-declared consumers across active originals & modified forks)");
  } else {
    for (const h of hits) {
      console.log(`${h.repo}${h.fork ? " [FORK]" : ""} | ${h.manifest} | ${h.spec}`);
    }
  }

  if (opts.deep) {
    console.log("\n# Deep code search (live, default branch of original repos only — GitHub excludes forks)");
    const activeSet = new Set(active.map((r) => r.name.toLowerCase()));
    const seen = new Set();
    for (const term of [...displayAliases].slice(0, 3)) {
      try {
        const results = ghJson([
          "search",
          "code",
          term,
          "--owner",
          state.owner,
          "--limit",
          "30",
          "--json",
          "repository,path",
        ]);
        for (const item of results || []) {
          const rName = item.repository?.name;
          if (!rName || !activeSet.has(rName.toLowerCase())) continue;
          if (targetRepo && rName === targetRepo.name) continue;
          const key = `${rName}:${item.path}`;
          if (seen.has(key)) continue;
          seen.add(key);
          console.log(`${rName} | ${item.path}`);
        }
      } catch (err) {
        console.error(`[deep search skipped for "${term}": ${err.message}]`);
      }
    }
    if (!seen.size) console.log("(no additional active code-search hits)");
  }
}

function cmdCi(repoArgs, opts) {
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);

  const active = filterRepos(state, { includeArchived: false, includeBackups: false }).kept;
  let targets;
  if (repoArgs.length) {
    targets = repoArgs.map((arg) => {
      const k = Object.keys(state.repos).find((n) => n.toLowerCase() === arg.toLowerCase());
      return k ? state.repos[k] : { name: arg, default_branch: "HEAD", details: { has_workflows: true } };
    });
  } else {
    // Only query repos with workflows or modified forks (keeps CI query super fast).
    targets = active.filter((r) => r.details?.has_workflows || r.fork);
    if (!targets.length) targets = active;
  }

  const rows = [];
  for (let i = 0; i < targets.length; i += GRAPHQL_BATCH_SIZE) {
    const chunk = targets.slice(i, i + GRAPHQL_BATCH_SIZE);
    const blocks = chunk.map((r, idx) => {
      let ref = r.default_branch || "HEAD";
      if (r.fork && r.fork_info?.custom_branches?.length) {
        ref = r.fork_info.custom_branches[0].name;
      }
      return `
        r${idx}: repository(owner: ${JSON.stringify(state.owner)}, name: ${JSON.stringify(r.name)}) {
          name
          obj: object(expression: ${JSON.stringify(ref)}) {
            ... on Commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 10) {
                  nodes {
                    ... on CheckRun { name status conclusion completedAt }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }`;
    });
    const data = ghGraphql(`query { ${blocks.join("\n")} }`);
    chunk.forEach((r, idx) => {
      const node = data?.[`r${idx}`];
      const rollup = node?.obj?.statusCheckRollup;
      const checkState = rollup?.state || "NONE";
      const contexts = (rollup?.contexts?.nodes || []).map((c) =>
        c.name ? `${c.name}:${c.conclusion || c.status}` : `${c.context}:${c.state}`
      );
      rows.push({
        name: r.name,
        ref: r.fork && r.fork_info?.custom_branches?.length ? r.fork_info.custom_branches[0].name : r.default_branch,
        state: checkState,
        contexts,
      });
    });
  }

  const filtered = opts.failing
    ? rows.filter((r) => ["FAILURE", "ERROR", "TIMED_OUT"].includes(r.state))
    : rows.filter((r) => r.state !== "NONE" || repoArgs.length > 0);

  console.log(`# Live CI rollup (${filtered.length} shown / ${targets.length} checked)`);
  if (!filtered.length) {
    console.log(opts.failing ? "(no failing checks)" : "(no check runs found)");
  }
  for (const row of filtered) {
    const detail = row.contexts.length ? ` — ${row.contexts.slice(0, 4).join(", ")}` : "";
    console.log(`${row.name} (${row.ref}) | ${row.state}${detail}`);
  }

  // If a single repo was requested, also list its last 5 Actions runs with URLs.
  if (repoArgs.length === 1) {
    try {
      const runs = ghJson(["api", `repos/${state.owner}/${targets[0].name}/actions/runs?per_page=5`]);
      const list = runs?.workflow_runs || [];
      if (list.length) {
        console.log("\nRecent Actions runs:");
        for (const run of list) {
          console.log(
            `  - ${run.name} | ${run.conclusion || run.status} | ${run.head_branch} | ${run.created_at} | ${run.html_url}`
          );
        }
      }
    } catch {
      // Repo may not use GitHub Actions.
    }
  }
}

function cmdDoctor(opts) {
  const { state, warning } = syncInventory({ force: opts.fresh });
  if (warning) console.error(warning);

  const res = filterRepos(state, { includeArchived: false, includeBackups: false });
  const missingBoth = [];
  const missingDescOnly = [];
  const staleForkBranches = [];
  const staleCutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;

  for (const r of res.kept) {
    const hasDesc = Boolean(r.description);
    const hasFallback = Boolean(r.details?.manifest_description || r.details?.readme_summary);
    if (!hasDesc && !hasFallback) missingBoth.push(r.name);
    else if (!hasDesc) missingDescOnly.push(r.name);

    if (r.fork && r.fork_info?.status === "modified") {
      for (const b of r.fork_info.custom_branches || []) {
        if (b.last_commit && Date.parse(b.last_commit) < staleCutoff) {
          staleForkBranches.push(`${r.name}:${b.name} (last commit ${b.last_commit.slice(0, 10)})`);
        }
      }
    }
  }

  console.log(`# Repo Atlas Doctor — ${state.owner}`);
  console.log(`Cache: ${cacheFilePath()} (synced ${formatAge(state.synced_at)})`);
  console.log(
    `Counts: ${res.kept.length} active (${res.kept.filter((r) => r.fork).length} modified forks), ${res.backupsHidden} backup forks, ${res.archivedHidden} archived`
  );
  console.log(`Missing description AND README summary (${missingBoth.length}): ${missingBoth.join(", ") || "none"}`);
  console.log(`Blank GitHub description using fallback (${missingDescOnly.length}): ${missingDescOnly.join(", ") || "none"}`);
  console.log(`Stale custom fork branches >180d (${staleForkBranches.length}): ${staleForkBranches.join(", ") || "none"}`);
}

function cmdSync(opts) {
  const res = syncInventory({ force: true, rebuild: opts.rebuild });
  const filtered = filterRepos(res.state, { includeArchived: false, includeBackups: false });
  console.log(
    `Synced ${res.state.owner}: ${filtered.kept.length} active, ${filtered.backupsHidden} backup forks, ${filtered.archivedHidden} archived (refreshed ${res.updatedForks ?? 0} forks, ${res.updatedManifests ?? 0} manifests).`
  );
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    fresh: false,
    rebuild: false,
    includeBackups: false,
    includeArchived: false,
    includeProfile: false,
    deep: false,
    failing: false,
    json: false,
    type: null,
    limit: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fresh") opts.fresh = true;
    else if (a === "--rebuild") opts.rebuild = true;
    else if (a === "--include-backups") opts.includeBackups = true;
    else if (a === "--include-archived") opts.includeArchived = true;
    else if (a === "--include-profile") opts.includeProfile = true;
    else if (a === "--deep") opts.deep = true;
    else if (a === "--failing") opts.failing = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--type" && argv[i + 1]) opts.type = argv[++i];
    else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
    else if (a === "-h" || a === "--help") opts.help = true;
    else positional.push(a);
  }
  return { cmd: positional[0], args: positional.slice(1), opts };
}

function printHelp() {
  console.log(`Usage: node scripts/atlas.mjs <command> [args] [flags]

Commands (all read-only):
  find <query> [--type lib|data|skill|ext|fork|app] [--limit N]  Search active repos (default)
  map          [--type ...] [--json]                              Compact dossier of all active repos
  inspect <repo>                                                  Deep single-repo briefing (no clone)
  consumers <repo-or-pkg> [--deep]                                Reverse-dependency lookup
  ci [repos...] [--failing]                                       Live CI check rollup
  doctor                                                          Optional hygiene & cache report
  sync [--rebuild]                                                Force delta sync (or full rebuild)

Global flags:
  --fresh              Bypass 5m cache TTL and run live delta sync
  --include-backups    Include untouched upstream backup forks
  --include-archived   Include archived repositories`);
}

function main() {
  const { cmd, args, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !cmd) {
    printHelp();
    process.exit(cmd ? 0 : 2);
  }
  switch (cmd) {
    case "find":
      return cmdFind(args, opts);
    case "map":
      return cmdMap(opts);
    case "inspect":
      return cmdInspect(args[0], opts);
    case "consumers":
      return cmdConsumers(args[0], opts);
    case "ci":
      return cmdCi(args, opts);
    case "doctor":
      return cmdDoctor(opts);
    case "sync":
      return cmdSync(opts);
    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(2);
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
