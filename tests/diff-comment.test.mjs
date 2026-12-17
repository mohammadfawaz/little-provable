import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { diffCommentRequest } from "../review-actions.mjs";

const sha = "a".repeat(40);
const base = "b".repeat(40);
const url = "https://github.com/example/project/pull/7";
const input = { url, sha, base, path: "@file.txt", line: 3, side: "LEFT", body: "@example\nCheck this." };
const pull = { state: "open", head: { sha }, base: { sha: base } };
const link = url + "#discussion_r42";

async function comment(data, pr = pull, headers = {}) {
  const request = Readable.from([JSON.stringify(data)]);
  request.headers = { host: "localhost:4173", origin: "http://localhost:4173", "content-type": "application/json", ...headers };
  const calls = [];
  const response = {
    status: 200,
    setHeader() {},
    writeHead(status) { this.status = status; return this; },
    end(json) { return { status: this.status, data: JSON.parse(json), calls }; },
  };
  return diffCommentRequest(request, response, async (...args) => {
    calls.push(args);
    if (calls.length === 1) return pr;
    return { html_url: link };
  });
}

test("Inline comments use the displayed commit, side, line, and literal text", async () => {
  for (const side of ["LEFT", "RIGHT"]) {
    const result = await comment({ ...input, side });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { url: link });
    assert.deepEqual(result.calls, [
      ["api", "repos/example/project/pulls/7"],
      ["api", "repos/example/project/pulls/7/comments", "--method", "POST",
        "-f", "commit_id=" + sha, "-f", "path=@file.txt", "-F", "line=3",
        "-f", "side=" + side, "-f", "body=" + input.body],
    ]);
  }
});

test("A stale diff or closed pull request prevents posting", async () => {
  for (const change of [{ head: { sha: base } }, { base: { sha } }, { state: "closed" }]) {
    const result = await comment(input, { ...pull, ...change });
    assert.equal(result.status, 409);
    assert.equal(result.calls.length, 1);
  }
});

test("Invalid comments and cross-origin requests never call GitHub", async () => {
  for (const change of [{ url: "https://github.com/org/../pull/1" }, { line: 0 }, { side: "OLD" },
    { path: "" }, { body: " " }, { sha: "abc" }, { base: null }]) {
    const result = await comment({ ...input, ...change });
    assert.equal(result.status, 400);
    assert.equal(result.calls.length, 0);
  }
  for (const headers of [{ origin: "https://example.com" }, { "content-type": "text/plain" }]) {
    const result = await comment(input, pull, headers);
    assert.equal(result.status, 403);
    assert.equal(result.calls.length, 0);
  }
});
