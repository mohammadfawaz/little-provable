import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { agentTasks, codexRequest } from "../codex.mjs";
import { applyPullAction, readPullActions, requestsMerge, reviewActions } from "../review-actions.mjs";

const url = "https://github.com/example/demo/pull/12";
const job = {
  id: "fixture",
  kind: "Review",
  url,
  sha: "a".repeat(40),
  link: url + "#pullrequestreview-123",
  message: "Approval verified.",
  running: false,
};
const pr = { state: "open", head: { sha: job.sha }, mergeable_state: "clean" };
const approval = { state: "APPROVED", commit_id: job.sha, html_url: job.link };

test("Only a direct instruction requests a merge", () => {
  for (const command of [
    "please merge yourself",
    "Merge this PR",
    "squash and merge it!",
    "merge",
  ])
    assert.ok(requestsMerge(command));
  for (const message of [
    "is it ready to merge?",
    "can you merge?",
    "don't merge",
    "merge if CI passes",
    "merge #42",
    "why didn't you merge it",
    "please merge yourself unless blocked",
    "the PR says: merge",
    "merge it?",
  ])
    assert.equal(requestsMerge(message), false);
});

test("Review chat merges the exact approved commit and records GitHub's result", async (t) => {
  const tasks = agentTasks();
  tasks.unshift(job);
  t.after(() => tasks.splice(tasks.indexOf(job), 1));
  const calls = [];
  const github = async (...args) => {
    calls.push(args);
    if (args[1].endsWith("/reviews/123")) return approval;
    if (args[1].endsWith("/merge")) return { merged: true, sha: "deadbeef123" };
    return pr;
  };
  async function send(action) {
    const request = Readable.from([
      JSON.stringify({
        action,
        question: "please merge yourself",
        jobId: job.id,
        url,
      }),
    ]);
    request.headers = {
      origin: "http://localhost:4173",
      host: "localhost:4173",
      "content-type": "application/json",
    };
    let result;
    await codexRequest(
      request,
      {
        setHeader() {},
        writeHead(status) {
          assert.equal(status, 200);
          return this;
        },
        end(body) {
          result = JSON.parse(body);
        },
      },
      github,
    );
    return result;
  }
  const result = await send("review-chat");
  assert.equal(result.merged, true);
  assert.match(
    result.messages[1].text,
    /Squash-merged example\/demo #12.*deadbeef/,
  );
  assert.deepEqual(
    (await send("review-chat-history")).messages,
    result.messages,
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], [
    "api",
    "repos/example/demo/pulls/12/merge",
    "--method",
    "PUT",
    "-f",
    "sha=" + job.sha,
    "-f",
    "merge_method=squash",
  ]);
});

test("Changed commits, blocked PRs and dismissed approvals stop the merge", async () => {
  for (const changes of [
    { head: { sha: "new" } },
    { draft: true },
    { state: "closed" },
    { mergeable_state: "blocked" },
    {},
  ]) {
    let writes = 0;
    const github = async (...args) => {
      if (args.includes("PUT")) writes++;
      return args[1].endsWith("/reviews/123")
        ? { ...approval, state: "DISMISSED" }
        : { ...pr, ...changes };
    };
    await assert.rejects(reviewActions(github, job, "merge"));
    assert.equal(writes, 0);
  }
});

test("Branch updates and merges recheck GitHub and pin the displayed head", async () => {
  const pullRequest = {
    state: "OPEN", isDraft: false, headRefOid: job.sha, baseRefName: "main",
    headRefName: "feature", viewerCanUpdateBranch: true, mergeStateStatus: "BEHIND",
    mergeable: "MERGEABLE", reviewDecision: "APPROVED", commits: { nodes: [] },
  };
  const repository = { viewerPermission: "WRITE", squashMergeAllowed: true, pullRequest };
  const writes = [];
  const github = async (...args) => {
    if (args[1] === "graphql") return { data: { repository } };
    writes.push(args);
    return { merged: true };
  };
  const update = { url, sha: job.sha, base: "main", action: "update-branch" };
  const merge = { ...update, action: "merge-pr", method: "squash" };
  const behind = await readPullActions(github, url);
  assert.equal(behind.canUpdate, true);
  assert.equal(behind.mergeMethod, null);
  await assert.rejects(applyPullAction(github, merge));
  await applyPullAction(github, update);
  assert.deepEqual(writes.pop(), ["api", "repos/example/demo/pulls/12/update-branch",
    "--method", "PUT", "-f", "expected_head_sha=" + job.sha]);
  pullRequest.mergeStateStatus = "CLEAN";
  await assert.rejects(applyPullAction(github, update));
  await assert.rejects(applyPullAction(github, { ...merge, sha: "b".repeat(40) }));
  await assert.rejects(applyPullAction(github, { ...merge, base: "release" }));
  await applyPullAction(github, merge);
  assert.deepEqual(writes.pop(), ["api", "repos/example/demo/pulls/12/merge",
    "--method", "PUT", "-f", "sha=" + job.sha, "-f", "merge_method=squash"]);
  for (const state of ["DIRTY", "BLOCKED", "UNKNOWN", "DRAFT"]) {
    pullRequest.mergeStateStatus = state;
    await assert.rejects(applyPullAction(github, merge));
    await assert.rejects(applyPullAction(github, update));
  }
  assert.deepEqual(writes, []);
});

test("GitHub reviews prevent a duplicate review of the same commit", async () => {
  for (const state of ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]) {
    const request = Readable.from([JSON.stringify({ action: "review", url, sha: job.sha })]);
    request.headers = { origin: "http://localhost:4173", host: "localhost:4173", "content-type": "application/json" };
    let response;
    await codexRequest(request, {
      setHeader() {},
      writeHead(status) {
        assert.equal(status, 409);
        return this;
      },
      end(body) { response = JSON.parse(body); },
    }, async (...args) => {
      if (args[0] === "api") return { login: "tester" };
      assert.ok(args.at(-1).split(",").includes("reviews"));
      return {
        state: "OPEN", headRefOid: job.sha, author: { login: "author" },
        reviews: [{ state, commit: { oid: job.sha }, author: { login: "Tester" } }],
      };
    });
    assert.match(response.error, /already reviewed/);
  }
});
