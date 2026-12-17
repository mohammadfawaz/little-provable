import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repositoryName = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;

export function issueRepository(url, selected) {
  const github =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/[1-9]\d*$/.exec(url);
  const linear = /^https:\/\/linear\.app\/[a-z0-9-]+\/issue\/[A-Z][A-Z0-9]*-[1-9]\d*$/.test(
    url,
  );
  const repo = github?.[1] ?? (linear ? selected : undefined);
  if (
    typeof repo !== "string" ||
    !repositoryName.test(repo) ||
    /\/\.{1,2}$/.test(repo)
  )
    throw new Error("Choose a GitHub repository for this issue.");
  return { repo, linear };
}

export async function prepareDraft(task, { repo, issue, implement, github, signal }) {
  const metadata = await github(
    "repo",
    "view",
    repo,
    "--json",
    "nameWithOwner,defaultBranchRef,viewerPermission",
  );
  signal?.throwIfAborted();
  const base = metadata.defaultBranchRef?.name;
  if (
    !base ||
    !["WRITE", "MAINTAIN", "ADMIN"].includes(metadata.viewerPermission)
  )
    throw new Error("GitHub write access and a default branch are required.");

  const branch = task.branch;
  const head = "https://github.com/" + metadata.nameWithOwner;
  const findDraft = async () => {
    const result = await github(
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "url,isDraft,headRefOid",
    );
    return result.find((pr) => pr.isDraft && pr.headRefOid === task.commit)
      ?.url;
  };

  if (!task.commit) {
    const cwd = await mkdtemp(tmpdir() + "/little-provable-issue-");
    const git = async (...args) =>
      (
        await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd,
          timeout: 180000,
        })
      ).stdout.trim();
    try {
      task.message = "Checking out " + repo + "…";
      await git(
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        base,
        "--",
        head + ".git",
        ".",
      );
      const original = await git("rev-parse", "HEAD");
      signal?.throwIfAborted();
      task.message = "Codex is working on the issue…";
      const report = await implement(cwd, issue);
      if ((await git("rev-parse", "HEAD")) !== original)
        throw new Error(
          "The agent changed the checkout history. Draft creation stopped.",
        );
      await git("add", "-A");
      if (!(await git("diff", "--cached", "--name-only")))
        throw new Error("Codex produced no changes. " + report.slice(0, 500));
      await git(
        "commit",
        "-m",
        ("Address " + issue.title).replace(/\s+/g, " ").slice(0, 120),
      );
      const commit = await git("rev-parse", "HEAD");
      signal?.throwIfAborted();
      task.message = "Pushing the draft branch…";
      await git(
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "push",
        "--",
        head + ".git",
        commit + ":refs/heads/" + branch,
      );
      task.commit = commit;
      task.base = base;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  signal?.throwIfAborted();
  task.message = "Opening the draft pull request…";
  const existing = await findDraft();
  if (existing) return existing;
  signal?.throwIfAborted();
  try {
    const result = await github(
      "pr",
      "create",
      "--repo",
      repo,
      "--head",
      branch,
      "--base",
      task.base,
      "--draft",
      "--title",
      issue.title.replace(/\s+/g, " ").slice(0, 200),
      "--body",
      "Tracks " + task.url,
    );
    const match =
      /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/[1-9]\d*$/.exec(
        result,
      );
    if (match?.[1].toLowerCase() !== repo.toLowerCase())
      throw new Error("Unexpected draft PR URL.");
    return result;
  } catch {
    const existing = await findDraft().catch(() => undefined);
    if (existing) return existing;
    throw new Error(
      "GitHub did not confirm a draft PR. Retry to publish the existing branch " +
        branch +
        ".",
    );
  }
}
