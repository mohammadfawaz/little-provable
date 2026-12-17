import assert from "node:assert/strict";
import test from "node:test";
import { issueRepository, prepareDraft } from "../issue-draft.mjs";

test("GitHub issues stay in their source repository and Linear issues use the selected repository", () => {
  assert.deepEqual(
    issueRepository("https://github.com/org/demo/issues/7", "other/repo"),
    { repo: "org/demo", linear: false },
  );
  assert.deepEqual(
    issueRepository("https://linear.app/example/issue/ENG-78", "org/demo"),
    { repo: "org/demo", linear: true },
  );
  assert.throws(() =>
    issueRepository("https://linear.app/example/issue/ENG-78", "org/.."),
  );
  assert.throws(() =>
    issueRepository("https://github.com/org/demo/pull/7", "org/demo"),
  );
});

test("A pushed branch can retry publication without another agent run", async () => {
  const task = {
    url: "https://github.com/org/demo/issues/7",
    branch: "little-provable/issue-example",
    commit: "abc",
    base: "main",
  };
  const draft = "https://github.com/org/demo/pull/9";
  let attempt = 0;
  const options = {
    repo: "org/demo",
    issue: { title: "Fix the issue" },
    implement: assert.fail,
    github: async (...args) => {
      if (args[0] === "repo")
        return {
          defaultBranchRef: { name: "main" },
          viewerPermission: "WRITE",
        };
      if (args[1] === "list") return [];
      assert.deepEqual(args, [
        "pr",
        "create",
        "--repo",
        "org/demo",
        "--head",
        task.branch,
        "--base",
        "main",
        "--draft",
        "--title",
        "Fix the issue",
        "--body",
        "Tracks " + task.url,
      ]);
      if (!attempt++) throw new Error("Publication unavailable");
      return draft;
    },
  };
  await assert.rejects(
    prepareDraft(task, options),
    /Retry to publish the existing branch/,
  );
  assert.equal(await prepareDraft(task, options), draft);
});
