import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Chat history survives interrupted replies, retries and concurrent sends", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-chat-"));
  process.env.LITTLE_WORKSPACE_DATA_DIR = directory;
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { workspaceChat } = await import("../workspace-chat.mjs");
  async function request(input, answer) {
    let result;
    await workspaceChat(input, (data, status = 200) => {
      result = { data, status };
    }, answer);
    return result;
  }
  const source = { url: "https://github.com/team/demo/issues/7", title: "GitHub fix" };
  const first = { action: "chat-send", version: 0, question: "Remember tulip.", source };
  const failed = await request(first, async () => { throw new Error("Interrupted"); });
  const { id } = failed.data;
  const history = await request({ action: "chat-history" });
  assert.equal(history.data[0].id, id);
  assert.deepEqual(history.data[0].source, source);
  const retry = { ...first, id, version: 1 };
  const reply = await request(retry, async () => {
    const busy = await request(retry);
    assert.equal(busy.status, 409);
    return "OK";
  });
  assert.equal(reply.data.messages.length, 2);
  const stale = await request(retry);
  assert.equal(stale.status, 409);
  const next = { action: "chat-send", id, version: 2, question: "Which word?" };
  await request(next, async (prompt) => {
    assert.match(prompt, /Remember tulip/);
    assert.ok(prompt.includes(source.url));
    return "tulip";
  });
  const saved = await request({ action: "chat-read", id });
  assert.equal(saved.data.pending, false);
  assert.deepEqual(saved.data.messages.map((item) => item.text), ["Remember tulip.", "OK", "Which word?", "tulip"]);
});
