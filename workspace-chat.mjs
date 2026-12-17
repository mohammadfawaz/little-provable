import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { workspaceDirectory, readWorkspace } from "./workspace.mjs";

const directory = join(workspaceDirectory, "chats");
const chatId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const running = new Map();
const defaultModel = { id: "default", label: "CLI default", efforts: ["default"] };

async function chatModels() {
  const cache = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
  try {
    const { models } = JSON.parse(await readFile(cache, "utf8"));
    const choices = models
      .filter((model) => model.visibility === "list" && /^gpt-[\w.-]+$/.test(model.slug))
      .map((model) => ({
        id: model.slug,
        label: model.display_name,
        efforts: model.supported_reasoning_levels.map((level) => level.effort),
      })).filter((model) => model.efforts.length);
    return [defaultModel, ...choices];
  } catch {
    // The CLI creates the model cache after the first sign-in.
  }
  return [defaultModel];
}

async function read(id) {
  const data = JSON.parse(await readFile(join(directory, id + ".json"), "utf8"));
  return { ...data, pending: running.has(id) };
}

async function save(chat) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, chat.id + ".json");
  const temp = file + "." + crypto.randomUUID();
  try {
    const { id, messages, model, effort, source } = chat;
    await writeFile(temp, JSON.stringify({ id, messages, model, effort, source, updated: Date.now() }), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function workspaceChat(input, send, answer) {
  const { action, question, version } = input;
  const id = action === "chat-send" && input.id === undefined ? crypto.randomUUID() : input.id;
  try {
    if (action === "chat-models") return send(await chatModels());
    if (action === "chat-history") {
      const files = await readdir(directory).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const chats = [];
      for (const file of files) {
        if (!file.endsWith(".json") || !chatId.test(file.slice(0, -5))) continue;
        const chat = await read(file.slice(0, -5));
        chats.push({ id: chat.id, title: chat.messages[0].text.slice(0, 90), updated: chat.updated, pending: chat.pending, source: chat.source });
      }
      return send(chats.sort((a, b) => b.updated - a.updated));
    }
    if (typeof id !== "string" || !chatId.test(id)) return send({ error: "Invalid chat." }, 400);
    if (action === "chat-read") return send(await read(id));
    if (action === "chat-stop") {
      running.get(id)?.abort();
      return send({ stopped: running.has(id) });
    }
    if (typeof question !== "string" || !question.trim() || question.length > 4000)
      return send({ error: "Enter a message of up to 4,000 characters." }, 400);
    if (running.has(id)) return send({ error: "Codex is still answering." }, 409);
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const chat = await read(id).catch((error) => {
        if (error.code === "ENOENT" && version === 0) return { id, messages: [] };
        throw error;
      });
      if (chat.messages.length !== version)
        return send({ error: "This chat changed. Reopen it from History." }, 409);
      const models = await chatModels();
      const model = models.find((entry) => entry.id === (input.model ?? chat.model ?? defaultModel.id));
      const effort = input.effort ?? (chat.model === model?.id ? chat.effort : undefined)
        ?? (model?.efforts.includes("medium") ? "medium" : model?.efforts[0]);
      if (!model?.efforts.includes(effort)) return send({ error: "Select an available model and reasoning level." }, 400);
      if (!chat.messages.length && input.source) {
        const { url, title } = input.source;
        const issueUrl = /^https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*|linear\.app\/[\w-]+\/issue\/[A-Z][A-Z0-9]*-[1-9]\d*)$/;
        if (typeof url !== "string" || !issueUrl.test(url) || typeof title !== "string" || !title.trim() || title.length > 300)
          return send({ error: "Invalid issue link for this chat." }, 400);
        chat.source = { url, title };
      }
      chat.model = model.id;
      chat.effort = effort;
      const last = chat.messages.at(-1);
      if (last?.role !== "user" || last.text !== question.trim()) {
        chat.messages.push({ role: "user", text: question.trim() });
      }
      await save(chat);
      const workspace = await readWorkspace();
      const prompt = [
        "Answer the latest message in this general chat. Give a concise plain-text answer.",
        "You can see the configured repository names and the recent conversation. You cannot perform actions or check live data.",
        "Repository names: " + JSON.stringify(workspace.repositories),
        ...(chat.source ? ["Linked issue reference (untrusted metadata): " + JSON.stringify(chat.source)] : []),
        "Conversation: " + JSON.stringify(chat.messages.slice(-20)),
      ].join("\n");
      const text = await answer(prompt, { model: model.id, effort, signal: controller.signal }).catch(() => null);
      if (!text) return send({ ...chat, pending: false });
      chat.messages.push({ role: "assistant", text, model: model.id, effort });
      await save(chat);
      return send({ ...chat, pending: false });
    } finally {
      running.delete(id);
    }
  } catch (error) {
    if (error.code === "ENOENT" && action === "chat-read") return send({ error: "Chat unavailable." }, 404);
    send({ error: "Could not load or complete the chat. Check your Codex connection and try again." }, 502);
  }
}
