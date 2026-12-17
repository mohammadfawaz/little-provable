import { readProjectNotes } from "./project-notes.mjs";
import { connectionStatus, parseRepositories, publicWorkspace, readWorkspace, saveWorkspace } from "./workspace.mjs";
import { readCache } from "./read-cache.mjs";
import { reviewStatus } from "./review-status.mjs";
import { githubIssueRequest } from "./github-issue.mjs";
import { diffCommentRequest, readPullActions } from "./review-actions.mjs";
import { liveAgents } from "./live-agents.mjs";
import { readProtocol, refreshProtocol } from "./linear.mjs";
import { findMeeting, saveMeeting } from "./meetings.mjs";
import {
  agentTasks,
  codexRequest,
  summarizeMeeting,
  importSource,
} from "./codex.mjs";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const port = Number(process.env.LITTLE_WORKSPACE_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Set LITTLE_WORKSPACE_PORT to a TCP port from 1 through 65535.");
const authorities = port === 80 ? ["127.0.0.1", "localhost"] : [];
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...authorities]);
const files = new Set([
  "/index.html",
  "/style.css",
  "/app.js",
  "/assets/workspace-mark.svg",
  "/assets/village-widescreen.webp",
  "/assets/calendar-hall.png",
  "/assets/review-post-office.png",
]);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

async function github(...args) {
  const { stdout } = await run("gh", args, {
    timeout: 18000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (args[0] === "pr" && args[1] === "create") return stdout.trim();
  return stdout.trim() ? JSON.parse(stdout) : null;
}

const fields = "number title url updatedAt author { login }";
const page = "pageInfo { hasNextPage endCursor }";
const reviewFields = `
  headRefOid reviewDecision
  myReviews: reviews(author:$login, last:1, states:[APPROVED,COMMENTED,CHANGES_REQUESTED,DISMISSED]) {
    nodes { state url commit { oid } }
  }
  latestOpinionatedReviews(first:100) { nodes { state commit { oid } } }
`;
const query = `query($login:String!, $owner:String!, $name:String!, $prCursor:String, $issueCursor:String,
                    $mergedCursor:String, $getMerged:Boolean!, $getPrs:Boolean!, $getIssues:Boolean!) {
  repository(owner:$owner, name:$name) {
    name nameWithOwner url
    latestRelease { tagName publishedAt url }
    releases(first:20, orderBy:{field:CREATED_AT,direction:DESC}) @include(if:$getMerged) {
      nodes { tagName name publishedAt url isDraft author { login } }
    }
    merged:pullRequests(first:100,after:$mergedCursor,states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC}) @include(if:$getMerged) {
      ${page}
      nodes { number title mergedAt updatedAt url author { login } }
    }
    pullRequests(first:100, after:$prCursor, states:OPEN, orderBy:{field:UPDATED_AT,direction:DESC}) @include(if:$getPrs) {
      ${page}
      nodes {
        ${fields}
        isDraft mergeable ${reviewFields}
        commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
        reviewRequests(first:100) { nodes { requestedReviewer { ... on User { login } } } }
      }
    }
    issues(first:100, after:$issueCursor, states:OPEN, orderBy:{field:UPDATED_AT,direction:DESC}) @include(if:$getIssues) {
      ${page}
      nodes { ${fields} }
    }
  }
}`;

function item({ number, title, url, author, updatedAt }) {
  return { number, title, url, updatedAt, author: author?.login ?? "ghost" };
}

async function readRepo(fullName, user) {
  const [owner, name] = fullName.split("/");
  const prs = [];
  const issues = [];
  const merged = new Map();
  // Fetch past the earliest local midnight. A merge also updates the PR.
  const cutoff = Date.now() - 8 * 86400000;
  // An undefined cursor requests the first page. A null cursor skips a finished list.
  let prCursor, issueCursor, mergedCursor, repo;
  let releases = [];
  do {
    const args = [
      "api",
      "graphql",
      "-f",
      "query=" + query,
      "-f",
      "login=" + user,
      "-f",
      "owner=" + owner,
      "-f",
      "name=" + name,
      "-F",
      "getPrs=" + (prCursor !== null),
      "-F",
      "getIssues=" + (issueCursor !== null),
      "-F",
      "getMerged=" + (mergedCursor !== null),
    ];
    if (prCursor) args.push("-f", "prCursor=" + prCursor);
    if (issueCursor) args.push("-f", "issueCursor=" + issueCursor);
    if (mergedCursor) args.push("-f", "mergedCursor=" + mergedCursor);
    const { data } = await github(...args);
    repo = data.repository;
    if (repo.releases) releases = repo.releases.nodes.filter((release) => !release.isDraft && release.publishedAt);
    for (const pr of repo.pullRequests?.nodes ?? []) {
      const reviewRequested = pr.reviewRequests.nodes.some(
        (r) => r.requestedReviewer?.login === user,
      );
      prs.push({
        ...item(pr),
        ...reviewStatus(pr),
        draft: pr.isDraft,
        reviewRequested,
        checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
        conflict: pr.mergeable === "CONFLICTING",
      });
    }
    issues.push(...(repo.issues?.nodes ?? []).map(item));
    for (const { number, title, mergedAt, url, author } of repo.merged?.nodes ?? [])
      merged.set(number, { number, title, mergedAt, url, author: author?.login });
    mergedCursor = repo.merged?.pageInfo.hasNextPage &&
      Date.parse(repo.merged.nodes.at(-1).updatedAt) >= cutoff
      ? repo.merged.pageInfo.endCursor : null;
    const prPage = repo.pullRequests?.pageInfo;
    const issuePage = repo.issues?.pageInfo;
    prCursor = prPage?.hasNextPage ? prPage.endCursor : null;
    issueCursor = issuePage?.hasNextPage ? issuePage.endCursor : null;
  } while (prCursor || issueCursor || mergedCursor);
  return {
    user,
    repo: {
      name: repo.name,
      fullName: repo.nameWithOwner,
      merged: [...merged.values()],
      release: repo.latestRelease,
      releases,
      url: repo.url,
      prs,
      issues,
    },
  };
}

async function orgReviews(user, organization) {
  const searchQuery = `query($login:String!, $cursor:String, $search:String!) {
    search(query:$search, type:ISSUE, first:100, after:$cursor) {
      ${page}
      nodes { ... on PullRequest { ${fields} isDraft ${reviewFields} } }
    }
  }`;
  const reviews = [];
  let cursor;
  do {
    const args = [
      "api",
      "graphql",
      "-f",
      "query=" + searchQuery,
      "-f",
      "login=" + user,
      "-f",
      "search=is:pr is:open org:" + organization + " review-requested:@me",
    ];
    if (cursor) args.push("-f", "cursor=" + cursor);
    const { data } = await github(...args);
    for (const pr of data.search.nodes)
      reviews.push({
        ...item(pr),
        ...reviewStatus(pr),
        draft: pr.isDraft,
        reviewRequested: true,
      });
    cursor = data.search.pageInfo.hasNextPage && data.search.pageInfo.endCursor;
  } while (cursor);
  return reviews;
}

async function loadTown(names, workspace) {
  const user = names.length || workspace.reviewOrganization
    ? (await github("api", "user").catch(() => null))?.login ?? ""
    : "";
  const [results, requested] = await Promise.all([
    user ? Promise.allSettled(names.map((name) => readRepo(name, user))) : [],
    user && workspace.reviewOrganization ? orgReviews(user, workspace.reviewOrganization).catch(() => []) : [],
  ]);
  const repos = results.flatMap((result) => result.status === "fulfilled" ? [result.value.repo] : []);
  const unavailable = names.filter((_, index) => results[index]?.status !== "fulfilled");
  return {
    user, workspace: publicWorkspace(workspace), repos, unavailable,
    reviews: requested,
  };
}

let cached;
async function town(params, response) {
  let workspace;
  try {
    workspace = await readWorkspace();
  } catch {
    return response.writeHead(500).end(JSON.stringify({
      error: "Could not read the workspace settings. Check the local JSON file.",
    }));
  }
  const selection = params.get("repos");
  let names;
  try {
    names = selection == null ? workspace.repositories : parseRepositories(selection ? selection.split(",") : []);
  } catch (error) {
    response.writeHead(400).end(JSON.stringify({ error: error.message }));
    return;
  }
  const key = JSON.stringify([workspace, names]);
  if (
    cached?.key !== key ||
    cached.until < Date.now() ||
    params.get("refresh") === "1"
  ) {
    cached = { key, until: Date.now() + 30000, result: loadTown(names, workspace) };
  }
  const request = cached;
  try {
    response.end(JSON.stringify(await request.result));
  } catch {
    if (cached === request) cached = undefined;
    response.writeHead(502).end(
      JSON.stringify({
        error:
          "Could not read GitHub. Check the repository names and gh auth status.",
      }),
    );
  }
}

const meetingSources = readCache(5 * 60000, 24);
async function meetingRequest(request, response) {
  response.setHeader("Content-Type", "application/json");
  const fail = (status, error) =>
    response.writeHead(status).end(JSON.stringify({ error }));
  if (
    request.method !== "POST" ||
    request.headers.origin !== "http://" + request.headers.host ||
    request.headers["content-type"] !== "application/json"
  )
    return fail(403, "Open Calendar in the local app and try again.");
  let input;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8192) return fail(413, "Meeting details are too large.");
      chunks.push(chunk);
    }
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail(400, "Could not read the meeting details.");
  }
  if (!["find", "import"].includes(input?.action))
    return fail(400, "Unknown meeting action.");
  try {
    const { date, title, id, start } = input;
    const current = await findMeeting({ date, title });
    if (current.saved || (input.action === "find" && !id))
      return response.end(JSON.stringify(current));
    const source = await meetingSources.get(JSON.stringify([id, start]), () =>
      importSource(id, start),
    );
    if (input.action === "find")
      return response.end(
        JSON.stringify({ ...current, sourceKind: source.sourceKind }),
      );
    const result = await saveMeeting(
      { date, title, ...source, confidential: true },
      async (meeting) => {
        try {
          return await summarizeMeeting(meeting);
        } catch {
          throw new Error("Codex could not prepare the note. Try again.");
        }
      },
    );
    result.sourceKind = source.sourceKind;
    response.end(JSON.stringify(result));
  } catch (error) {
    return fail(
      400,
      error.code
        ? "Could not write to the Obsidian vault. Check the folder permissions."
        : error.message,
    );
  }
}

createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (
    !hosts.has(request.headers.host) ||
    request.headers["sec-fetch-site"] === "cross-site"
  ) {
    return response.writeHead(403).end();
  }
  if (request.url === "/api/meeting") return meetingRequest(request, response);
  if (request.url === "/api/connections" && request.method === "GET") {
    response.setHeader("Content-Type", "application/json");
    return response.end(JSON.stringify(await connectionStatus()));
  }
  if (request.url === "/api/workspace" && request.method === "POST") {
    response.setHeader("Content-Type", "application/json");
    if (request.headers.origin !== "http://" + request.headers.host || request.headers["content-type"] !== "application/json")
      return response.writeHead(403).end();
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 8192) return response.writeHead(413).end();
      }
      const config = await saveWorkspace(JSON.parse(body));
      cached = undefined;
      return response.end(JSON.stringify(publicWorkspace(config)));
    } catch (error) {
      return response.writeHead(error.code ? 500 : 400).end(JSON.stringify({
        error: error.code ? "Could not save the workspace on this computer." : error.message,
      }));
    }
  }
  if (request.url === "/api/protocol" || request.url.startsWith("/api/protocol?")) {
    response.setHeader("Content-Type", "application/json");
    const refresh =
      request.method === "POST" &&
      request.headers.origin === "http://" + request.headers.host &&
      request.headers["content-type"] === "application/json";
    if (request.method !== "GET" && !refresh)
      return response.writeHead(403).end();
    try {
      const team = new URL(request.url, "http://localhost").searchParams.get("team");
      const result = await (refresh ? refreshProtocol(team) : readProtocol());
      response.end(JSON.stringify(result));
    } catch {
      response.writeHead(502).end(
        JSON.stringify({
          error:
            "Linear sync failed. Check your Codex Linear connection and try again.",
        }),
      );
    }
    return;
  }
  if (request.url === "/api/github-issue" || request.url.startsWith("/api/github-issue?"))
    return githubIssueRequest(request, response, github);
  if (request.method === "POST" && request.url === "/api/diff-comment")
    return diffCommentRequest(request, response, github);
  if (request.method === "POST" && request.url === "/api/codex")
    return codexRequest(request, response, github);
  if (request.method !== "GET") return response.writeHead(405).end();
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (url.pathname === "/api/project-notes") {
      response.setHeader("Content-Type", "application/json");
      const repo = url.searchParams.get("repo")?.toLowerCase();
      const workspace = await readWorkspace();
      const source = workspace.repositories.some((name) => name.toLowerCase() === repo)
        ? workspace.meetingSources?.[repo] : undefined;
      if (!source) return response.writeHead(404).end(JSON.stringify({ error: "Enable meeting notes for this project in Workspace settings." }));
      try {
        return response.end(JSON.stringify(await readProjectNotes(source)));
      } catch {
        return response.writeHead(400).end(JSON.stringify({ error: "Could not read the configured folder. Check that it is inside your Obsidian vault." }));
      }
    }
    if (url.pathname === "/api/pr-ci") {
      response.setHeader("Content-Type", "application/json");
      try {
        return response.end(JSON.stringify(await readPullActions(github, url.searchParams.get("url") ?? "")));
      } catch {
        return response.writeHead(502).end(JSON.stringify({ ci: "UNKNOWN" }));
      }
    }
    if (url.pathname === "/api/diff") {
      response.setHeader("Content-Type", "application/json");
      const match =
        /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(
          url.searchParams.get("url") ?? "",
        );
      if (!match || /\/\.{1,2}$/.test(match[1]))
        return response.writeHead(400).end();
      const path = "repos/" + match[1] + "/pulls/" + match[2];
      const pr = await github("api", path);
      const page = Number(url.searchParams.get("page") ?? 1);
      if (!Number.isInteger(page) || page < 1 || page > 30)
        return response.writeHead(400).end();
      const changes = await github(
        "api",
        path + "/files?per_page=100&page=" + page,
      );
      const after = await github("api", path);
      if (pr.head.sha !== after.head.sha || pr.base.sha !== after.base.sha)
        return response.writeHead(409).end();
      return response.end(
        JSON.stringify({
          sha: pr.head.sha,
          base: pr.base.sha,
          total: pr.changed_files,
          changes,
        }),
      );
    }
    if (url.pathname === "/api/live-agents") {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify(await liveAgents()));
    }
    if (url.pathname === "/api/agents") {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify(agentTasks()));
    }
    if (url.pathname === "/api/town") {
      response.setHeader("Content-Type", "application/json");
      return await town(url.searchParams, response);
    }
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    if (!files.has(path))
      return response.writeHead(404).end();
    const body = await readFile(new URL("." + path, import.meta.url));
    response
      .writeHead(200, {
        "Content-Type": types[extname(path)] ?? "application/octet-stream",
      })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () =>
  console.log(`Little Provable running on http://127.0.0.1:${port}`),
);
