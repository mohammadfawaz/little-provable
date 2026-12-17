import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const workspaceDirectory = resolve(process.env.LITTLE_WORKSPACE_DATA_DIR ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "little-workspace"));
const workspaceFile = resolve(process.env.LITTLE_WORKSPACE_CONFIG || join(workspaceDirectory, "workspace.json"));

export function parseRepositories(values) {
  if (!Array.isArray(values) || values.length > 9) throw new Error("Choose up to nine repositories.");
  const unique = new Set();
  return values.map((input) => {
    if (typeof input !== "string") throw new Error("Enter a GitHub repository as owner/repo.");
    const name = input.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/, "");
    if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(name) || /\/\.{1,2}$/.test(name)) {
      throw new Error("Enter a GitHub repository as owner/repo or a GitHub repository URL.");
    }
    if (unique.has(name.toLowerCase())) throw new Error("Each repository can appear once.");
    unique.add(name.toLowerCase());
    return name;
  });
}

export function parseWorkspace(input) {
  if (!input || typeof input !== "object" || typeof input.name !== "string") throw new Error("Enter a workspace name.");
  const name = input.name.trim();
  if (!name || name.length > 60) throw new Error("Use a workspace name with 1 to 60 characters.");
  const repositories = parseRepositories(input.repositories);
  const projectNames = {};
  for (const [key, value] of Object.entries(input.projectNames ?? {})) {
    const [keyName] = parseRepositories([key]);
    const repo = repositories.find((entry) => entry.toLowerCase() === keyName.toLowerCase());
    const title = typeof value === "string" ? value.trim() : "";
    if (!repo || !title || title.length > 60) throw new Error("Enter a project name with 1 to 60 characters for a configured repository.");
    projectNames[repo.toLowerCase()] = title;
  }
  let linear = null;
  if (input.linear != null) {
    const { workspace, team } = input.linear;
    if (typeof workspace !== "string" || typeof team !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(workspace) || !/^[a-z][a-z0-9]{0,15}$/i.test(team))
      throw new Error("Enter both a Linear workspace slug and a team key.");
    linear = { workspace: workspace.toLowerCase(), team: team.toUpperCase() };
    for (const [key, value] of Object.entries(input.linear.repositoryTeams ?? {})) {
      const [name] = parseRepositories([key]);
      const repo = repositories.find((r) => r.toLowerCase() === name.toLowerCase());
      if (!repo || typeof value !== "string" || !/^[a-z][a-z0-9]{0,15}$/i.test(value))
        throw new Error("Check the repository and its Linear team key.");
      linear.repositoryTeams ??= {};
      linear.repositoryTeams[repo.toLowerCase()] = value.toUpperCase();
    }
  }
  const reviewOrganization = input.reviewOrganization ?? "";
  if (typeof reviewOrganization !== "string" || (reviewOrganization && !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(reviewOrganization))) {
    throw new Error("Enter the GitHub organization name.");
  }
  const meetingSources = {};
  for (const [key, source] of Object.entries(input.meetingSources ?? {})) {
    const [name] = parseRepositories([key]);
    const repo = repositories.find((entry) => entry.toLowerCase() === name.toLowerCase());
    const folder = typeof source?.folder === "string" ? source.folder.trim() : "";
    const titleFilter = typeof source?.titleFilter === "string" ? source.titleFilter.trim() : "";
    if (!repo || !folder || folder.length > 250 || /[\\:\x00-\x1f]/.test(folder) ||
        folder.split("/").some((part) => !part || part === "." || part === "..") || titleFilter.length > 120)
      throw new Error("Enter a folder relative to the Obsidian vault and an optional meeting title filter.");
    meetingSources[repo.toLowerCase()] = { folder, titleFilter };
  }
  const obsidianVault = input.obsidianVault ?? "";
  if (typeof obsidianVault !== "string" || (obsidianVault && !isAbsolute(obsidianVault))) {
    throw new Error("Enter an absolute path for obsidianVault in the workspace configuration.");
  }
  if (input.liveAgents != null && typeof input.liveAgents !== "boolean") {
    throw new Error("Set liveAgents to true or false in the workspace configuration.");
  }
  return { name, repositories, linear, reviewOrganization, obsidianVault, liveAgents: input.liveAgents === true,
    ...(Object.keys(projectNames).length ? { projectNames } : {}),
    ...(Object.keys(meetingSources).length ? { meetingSources } : {}) };
}

export async function readWorkspace() {
  const text = await readFile(workspaceFile, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  });
  const config = JSON.parse(text);
  const empty = config && typeof config === "object" && !Array.isArray(config) && Object.keys(config).length === 0;
  return parseWorkspace(empty ? { name: "Little Provable", repositories: [] } : config);
}

export function publicWorkspace({ obsidianVault, liveAgents, ...config }) {
  return config;
}

export async function getObsidianVault() {
  const path = process.env.OBSIDIAN_VAULT || (await readWorkspace()).obsidianVault;
  if (!path) throw new Error("Set obsidianVault in the workspace configuration to save or read meeting notes.");
  return resolve(path);
}

export async function saveWorkspace(input) {
  const { obsidianVault, liveAgents } = await readWorkspace();
  const config = parseWorkspace({ ...input, obsidianVault, liveAgents });
  await mkdir(dirname(workspaceFile), { recursive: true, mode: 0o700 });
  const temporary = workspaceFile + "." + crypto.randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(config), { flag: "wx", mode: 0o600 });
    await rename(temporary, workspaceFile);
  } finally {
    await rm(temporary, { force: true });
  }
  return config;
}

async function check(command, args, parse) {
  try {
    const { stdout } = await run(command, args, { timeout: 6000, maxBuffer: 65536 });
    return { state: "connected", ...(parse ? parse(stdout) : {}) };
  } catch (error) {
    return { state: error.code === "ENOENT" ? "missing" : "unavailable" };
  }
}

export async function connectionStatus() {
  const [github, codex] = await Promise.all([
    check("gh", ["api", "user", "--jq", ".login"], (output) => ({ account: output.trim() })),
    check("codex", ["login", "status"]),
  ]);
  return { github, codex };
}
