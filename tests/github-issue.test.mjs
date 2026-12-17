import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { githubIssueRequest } from "../github-issue.mjs";

const url = "https://github.com/team/project/issues/42";
const path = "repos/team/project/issues/42";
const item = { html_url: url, title: "Fix the view", state: "open", body: null,
  created_at: "2026-01-01T00:00:00Z", user: { login: "writer" }, comments: 31 };
const reply = { html_url: url + "#issuecomment-123", body: "@file.txt\n**test**",
  user: { login: "reader" }, created_at: "2026-01-02T00:00:00Z" };
const expected = { author: "reader", body: reply.body, url: reply.html_url, createdAt: reply.created_at };

async function send({ input, target = url, page = 1, headers, issue = item, result = reply } = {}) {
  const request = Readable.from(input ? [JSON.stringify(input)] : []);
  request.method = input ? "POST" : "GET";
  request.url = "/api/github-issue?url=" + encodeURIComponent(target) + "&page=" + page;
  request.headers = { host: "localhost:4173", "content-type": "application/json",
    ...(input && { origin: "http://localhost:4173" }), ...headers };
  const calls = [];
  const response = {
    status: 200,
    setHeader() {},
    writeHead(status) { this.status = status; return this; },
    end(json) { return { status: this.status, data: JSON.parse(json), calls }; },
  };
  return githubIssueRequest(request, response, async (...args) => {
    calls.push(args);
    if (calls.length === 1) return issue;
    if (result instanceof Error) throw result;
    return input ? result : [result];
  });
}

test("Issue details include paginated comments, even when the description is empty", async () => {
  const first = await send();
  assert.deepEqual(first.data, { title: item.title, body: "", state: "open",
    author: "writer", createdAt: item.created_at, comments: [expected], hasMore: true });
  const last = await send({ page: 2 });
  assert.deepEqual(last.calls, [["api", path], ["api", path + "/comments?per_page=30&page=2"]]);
  assert.equal(last.data.hasMore, false);
  const empty = await send({ issue: { ...item, comments: 0 } });
  assert.equal(empty.calls.length, 1);
  assert.deepEqual(empty.data.comments, []);
});

test("Issue comments send literal Markdown to the selected issue", async () => {
  const input = { url, body: reply.body };
  const posted = await send({ input });
  assert.deepEqual(posted.calls, [["api", path], ["api", path + "/comments", "--method", "POST", "-f", "body=" + reply.body]]);
  assert.deepEqual(posted.data, expected);
  const failed = await send({ input, result: new Error("sensitive command arguments") });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(failed.data.error, /sensitive/);
  assert.equal(failed.calls.length, 2);
});

test("Issue requests reject invalid input and prevent comments on pull requests and moved issues", async () => {
  const input = { url, body: "Hello" };
  for (const options of [
    { page: 0 }, { page: "NaN" }, { target: "https://github.com/team/../issues/3" },
    { input: { url: url + "/comments", body: "Hello" } }, { input: { url, body: "  " } },
    { input: { url, body: ["hello"] } }, { input: { url, body: "a".repeat(65537) } },
    { input, headers: { origin: "https://other.example" } }, { input, headers: { origin: undefined } },
    { input, headers: { "content-type": "text/plain" } },
  ]) {
    const result = await send(options);
    assert.ok(result.status >= 400);
    assert.equal(result.calls.length, 0);
  }
  for (const issue of [{ ...item, pull_request: {} }, { ...item, html_url: url + "0" }]) {
    const result = await send({ input, issue });
    assert.equal(result.status, 409);
    assert.equal(result.calls.length, 1);
  }
});
