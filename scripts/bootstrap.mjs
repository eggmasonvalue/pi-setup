#!/usr/bin/env node
/**
 * Install the Pi setup and its independently managed packages.
 * This script deliberately changes settings.packages,
 * settings.shellCommandPrefix, seeds missing extension settings defaults,
 * and configures allowScripts for agent-browser
 * in Pi's npm root, then reconciles packages via `pi update --extensions`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
const settingsPath = join(agentDir, "settings.json");
const npmDir = join(agentDir, "npm");
const npmPackageJsonPath = join(npmDir, "package.json");
const npmBin = join(npmDir, "node_modules", ".bin");
const managedFiles = ["AGENTS.md", "APPEND_SYSTEM.md"];
const openCodeConfigDir = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

// Sources previously managed by this setup. They are removed during the
// settings merge but are not installed again during migration.
const legacySources = [
  "git:github.com/monotykamary/pi-toggle-skills",
  "git:github.com/eggmasonvalue/pi-system-prompt-viewer",
];

const desiredPackages = [
  "git:github.com/eggmasonvalue/pi-setup",
  "git:github.com/eggmasonvalue/pi-subagent",
  "git:github.com/eggmasonvalue/pi-context-inspector",
  "git:github.com/trefeon/pi-freeflow",
  "npm:agent-browser",
  {
    source: "git:github.com/vercel-labs/skills",
    extensions: [],
    skills: ["skills/find-skills"],
    prompts: [],
    themes: [],
  },
  {
    source: "git:github.com/anthropics/skills",
    extensions: [],
    skills: ["skills/skill-creator"],
    prompts: [],
    themes: [],
  },
  {
    source: "git:github.com/mattpocock/skills",
    extensions: [],
    skills: ["skills/productivity/writing-for-agents", "skills/productivity/teach"],
    prompts: [],
    themes: [],
  },
];

const managedSources = desiredPackages.map(sourceOf);

// Defaults for settings read by this repo's extensions. Written only when
// absent so they are discoverable/editable, never overwriting user choices.
const extensionSettingDefaults = {
  vibeSpinner: { mode: "mixed" },
  sessionContext: { enabled: true },
  shake: { thinking: false },
};

function sourceOf(entry) {
  return typeof entry === "string" ? entry : entry?.source;
}

function runPi(args, env = {}) {
  console.log(`\n> pi ${args.join(" ")}`);
  const opts = {
    stdio: "inherit",
    env: { ...process.env, ...env },
  };
  if (process.platform === "win32") {
    const launcher = join(agentDir, "bin", "pi-launcher.js");
    if (existsSync(launcher)) {
      execFileSync(process.execPath, [launcher, ...args], opts);
      return;
    }
    execFileSync("cmd.exe", ["/d", "/s", "/c", "pi", ...args], opts);
    return;
  }
  execFileSync("pi", args, opts);
}

function mergeSettings() {
  mkdirSync(agentDir, { recursive: true });
  let settings = {};
  if (existsSync(settingsPath)) {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  }

  const existing = Array.isArray(settings.packages) ? settings.packages : [];
  const managed = new Set([...managedSources, ...legacySources]);
  settings.packages = [
    ...existing.filter((entry) => !managed.has(sourceOf(entry))),
    ...desiredPackages,
  ];

  // shellCommandPrefix is interpreted by Pi's bash shell. Use $HOME rather
  // than a Windows drive-letter path, which bash would treat literally.
  const pathCommand = 'export PATH="$HOME/.pi/agent/npm/node_modules/.bin:$PATH"';
  const prefix = typeof settings.shellCommandPrefix === "string" ? settings.shellCommandPrefix : "";
  if (!prefix.includes(".pi/agent/npm/node_modules/.bin")) {
    settings.shellCommandPrefix = prefix ? `${prefix}\n${pathCommand}` : pathCommand;
  }

  for (const [key, defaults] of Object.entries(extensionSettingDefaults)) {
    const current = settings[key] && typeof settings[key] === "object" ? settings[key] : {};
    settings[key] = { ...defaults, ...current };
  }

  const temp = join(agentDir, `.settings.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(temp, settingsPath);
}

function removeOldResourceLink(name) {
  const path = join(agentDir, name);
  if (!existsSync(path)) return;
  try {
    if (lstatSync(path).isSymbolicLink()) {
      rmSync(path, { recursive: true, force: true });
      console.log(`Removed old resource link: ${path}`);
    } else {
      console.warn(`Not removing non-link directory: ${path}`);
    }
  } catch (error) {
    console.warn(`Could not inspect ${path}: ${error.message}`);
  }
}

function linkManagedFile(name) {
  const installed = join(agentDir, "git", "github.com", "eggmasonvalue", "pi-setup", name);
  if (!existsSync(installed)) {
    console.warn(`${name} target not found yet: ${installed}`);
    return;
  }

  const target = join(agentDir, name);
  let existing;
  try { existing = lstatSync(target); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    rmSync(target, { force: true });
  }
  try {
    symlinkSync(installed, target, "file");
    console.log(`Linked ${target} -> ${installed}`);
  } catch (error) {
    throw new Error(`Could not create the ${name} symlink. Enable Windows Developer Mode or run with symlink privileges, then rerun bootstrap. Original error: ${error.message}`);
  }
}

function linkOpenCodeTodoPlugin() {
  const source = join(
    agentDir,
    "git",
    "github.com",
    "eggmasonvalue",
    "pi-setup",
    ".opencode",
    "plugins",
    "todos",
  );
  if (!existsSync(openCodeConfigDir)) {
    console.log(`OpenCode not configured (${openCodeConfigDir}); skipping OpenCode todo plugin link.`);
    return;
  }
  if (!existsSync(source)) {
    console.warn(`OpenCode todo plugin source not found yet: ${source}`);
    return;
  }

  const target = join(openCodeConfigDir, "plugins", "todos");
  mkdirSync(join(openCodeConfigDir, "plugins"), { recursive: true });
  let existing;
  try {
    existing = lstatSync(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isSymbolicLink()) {
      console.warn(`Not replacing non-link OpenCode plugin: ${target}`);
      return;
    }
    rmSync(target, { recursive: true, force: true });
  }
  try {
    symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
    console.log(`Linked ${target} -> ${source}`);
  } catch (error) {
    throw new Error(`Could not create the OpenCode todo plugin symlink at ${target}. Original error: ${error.message}`);
  }
}

function ensureNpmAllowScripts() {
  mkdirSync(npmDir, { recursive: true });
  let pkg = { name: "pi-extensions", private: true };
  if (existsSync(npmPackageJsonPath)) {
    try {
      pkg = JSON.parse(readFileSync(npmPackageJsonPath, "utf8"));
    } catch {
      // Keep default
    }
  }
  const allowScripts = pkg.allowScripts && typeof pkg.allowScripts === "object" ? pkg.allowScripts : {};
  if (!allowScripts["agent-browser"]) {
    pkg.allowScripts = { ...allowScripts, "agent-browser": true };
    const temp = join(npmDir, `.package.${process.pid}.tmp`);
    writeFileSync(temp, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    renameSync(temp, npmPackageJsonPath);
  }
}

function main() {
  console.log(`Configuring Pi under ${agentDir}`);
  ensureNpmAllowScripts();
  mergeSettings();
  // Reconcile all configured packages in one pass (Pi installs missing git/npm
  // sources concurrently). Pass npm_config_ignore_scripts because
  // vercel-labs/skills defines a dev-only `prepare: husky` hook that fails on
  // npm < 12 when devDependencies are omitted; agent-browser 0.45+ ships its
  // native binary via platform optionalDependencies so it does not require
  // postinstall scripts to run.
  runPi(["update", "--extensions"], { npm_config_ignore_scripts: "true" });
  mkdirSync(npmBin, { recursive: true });
  for (const name of ["extensions", "skills", "prompts", "themes"]) removeOldResourceLink(name);
  for (const name of managedFiles) linkManagedFile(name);
  linkOpenCodeTodoPlugin();
  console.log("\nPi setup bootstrap complete.");
  console.log("One-time browser setup (if not already done): agent-browser install");
  console.log("Verify from Pi: agent-browser --version");
}

try {
  main();
} catch (error) {
  console.error(`\nBootstrap failed: ${error.message}`);
  process.exitCode = 1;
}
