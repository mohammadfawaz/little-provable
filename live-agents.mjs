import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { readWorkspace } from "./workspace.mjs";

const exec = promisify(execFile);
let socketPath;
let snapshot;

async function withDaemon(use) {
  if (!socketPath) {
    const { stdout } = await exec(
      "codex",
      ["app-server", "daemon", "version"],
      { timeout: 3000 },
    );
    const daemon = JSON.parse(stdout);
    if (daemon.status !== "running" || !daemon.socketPath)
      throw new Error("Daemon unavailable");
    socketPath = daemon.socketPath;
  }
  const socket = new WebSocket("ws+unix://" + socketPath + ":/", {
    handshakeTimeout: 2000,
  });
  const pending = new Map();
  let sequence = 0;
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  const disconnected = new Promise((_, reject) => {
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("Disconnected")));
  });
  socket.on("message", (raw) => {
    const reply = JSON.parse(raw.toString());
    const call = pending.get(reply.id);
    if (!call) return;
    pending.delete(reply.id);
    if (reply.error) call.reject(new Error("Codex request failed"));
    else call.resolve(reply.result);
  });
  async function collect() {
    await new Promise((resolve) => socket.once("open", resolve));
    await request("initialize", {
      clientInfo: {
        name: "little_provable",
        title: "Little Provable",
        version: "1.0",
      },
    });
    socket.send(JSON.stringify({ method: "initialized", params: {} }));
    return use(request);
  }
  const timer = setTimeout(() => socket.terminate(), 4000);
  try {
    return await Promise.race([collect(), disconnected]);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

function readActive() {
  return withDaemon(async (request) => {
    const loaded = await request("thread/loaded/list", {});
    const results = await Promise.allSettled(
      loaded.data.map((threadId) =>
        request("thread/read", { threadId, includeTurns: false }),
      ),
    );
    return results.flatMap((result) => {
      if (result.status !== "fulfilled") return [];
      const t = result.value.thread;
      if (t.status.type !== "active" || t.status.activeFlags.length) return [];
      return [
        {
          id: t.id,
          kind: "Codex",
          title: t.name || t.agentNickname || t.agentRole || "Codex agent",
          workspace: basename(t.cwd),
          running: true,
          message: "Running in Codex",
        },
      ];
    });
  });
}

export async function interruptLiveAgent(id) {
  if (!(await readWorkspace()).liveAgents) throw new Error("Live Codex monitoring is disabled.");
  await withDaemon(async (request) => {
    const loaded = await request("thread/loaded/list", {});
    if (!loaded.data.includes(id)) throw new Error("Chat is no longer active.");
    const { thread } = await request("thread/read", { threadId: id, includeTurns: true });
    const turn = thread.turns?.findLast((candidate) => candidate.status === "inProgress");
    if (thread.status.type !== "active" || !turn) throw new Error("Chat is no longer active.");
    await request("turn/interrupt", { threadId: id, turnId: turn.id });
  });
  snapshot = undefined;
}

export async function liveAgents() {
  if (!(await readWorkspace()).liveAgents) return null;
  if (!snapshot || snapshot.until < Date.now()) {
    const result = readActive().catch(() => {
      socketPath = undefined;
      return null;
    });
    snapshot = { until: Date.now() + 1500, result };
  }
  return snapshot.result;
}
