import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getObsidianVault } from "./workspace.mjs";

function location(
  { date, title, sourceKind = "transcript", sourceUrl },
  vault,
) {
  if (
    typeof date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw new Error("Choose a valid meeting date.");
  if (typeof title !== "string") throw new Error("Enter a meeting title.");
  const name = title
    .normalize("NFC")
    .replace(/[\x00-\x1f\\/:*?"<>|#^[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || /^\.+$/.test(name)) throw new Error("Enter a meeting title.");
  if (Buffer.byteLength(name) > 210)
    throw new Error("Shorten the meeting title.");
  if (sourceKind !== "notes" && sourceKind !== "transcript")
    throw new Error("Choose meeting notes or a transcript.");
  if (
    sourceUrl != null &&
    (typeof sourceUrl !== "string" ||
      !/^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/[\w-]+(?:[/?#][^\s<>]*)?$/.test(
        sourceUrl,
      ))
  )
    throw new Error("Choose a Google Docs meeting source.");
  const sourceLabel = sourceKind === "notes" ? "Notes" : "Transcript";
  const month = date.slice(0, 7);
  const folder = "Meetings/" + month;
  const note = folder + "/" + date + " " + name;
  return {
    vault: resolve(vault),
    date,
    name,
    month,
    folder,
    note,
    sourceKind,
    sourceLabel,
    sourceUrl,
    source:
      folder + "/Sources/" + date + " " + name + " " + sourceLabel + ".txt",
    path: note + ".md",
    uri:
      "obsidian://open?vault=" +
      encodeURIComponent(basename(vault)) +
      "&file=" +
      encodeURIComponent(note + ".md"),
  };
}

async function inspect(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink())
      throw new Error("Choose a vault location without symbolic links.");
    return info;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function prepare({ vault, folder }, create) {
  if (!(await inspect(vault))?.isDirectory())
    throw new Error("The Obsidian vault is unavailable.");
  for (const dir of ["Meetings", folder, folder + "/Sources"]) {
    const path = join(vault, dir);
    const info = await inspect(path);
    if (info && !info.isDirectory())
      throw new Error("Check the meeting folders in Obsidian.");
    if (!info && create) await mkdir(path, { mode: 0o700 });
  }
}

async function status({ vault, path, uri }) {
  const file = await inspect(join(vault, path));
  if (file && !file.isFile()) throw new Error("Choose another meeting title.");
  return { saved: Boolean(file), path, uri };
}

export async function findMeeting(event, vault) {
  const record = location(event, vault ?? await getObsidianVault());
  await prepare(record, false);
  return status(record);
}

async function read(path) {
  const info = await inspect(path);
  if (!info) return;
  if (!info.isFile()) throw new Error("Check the meeting files in Obsidian.");
  return readFile(path, "utf8");
}

// Publish complete files only. A new note or transcript must never replace an existing file.
async function publish(path, text, original) {
  const temp = join(dirname(path), ".meeting-" + randomUUID());
  try {
    await writeFile(temp, text, { flag: "wx", mode: 0o600 });
    if (original === undefined) await link(temp, path);
    else {
      if ((await read(path)) !== original)
        throw new Error("The meeting index changed. Save again.");
      await rename(temp, path);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function index(path, heading, target, row, key) {
  const original = await read(path);
  const text = original ?? heading;
  if (
    text.includes("[[" + target + "]]") ||
    text.includes("[[" + target + "\\|")
  )
    return;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(newline);
  const header = lines.findIndex(
    (line) => /^\|[ |:-]+\|\s*$/.test(line) && line.includes("---"),
  );
  if (header < 0)
    throw new Error("Check the meeting index table in Obsidian and try again.");
  let position = header + 1;
  while (
    lines[position]?.startsWith("|") &&
    lines[position].match(/\d{4}-\d{2}(?:-\d{2})?/)?.[0] >= key
  )
    position++;
  lines.splice(position, 0, row);
  await publish(path, lines.join(newline), original);
}

function markdown(record, fields, confidential) {
  const {
    date,
    name,
    source,
    folder,
    month,
    sourceKind,
    sourceLabel,
    sourceUrl,
  } = record;
  for (const key of [
    "area",
    "summary",
    "decisions",
    "discussion",
    "followUp",
    "openQuestions",
    "verification",
  ]) {
    if (typeof fields?.[key] !== "string")
      throw new Error("Codex returned incomplete meeting notes. Try again.");
  }
  if (!fields.summary.trim())
    throw new Error("Codex returned an empty summary. Try again.");
  return `---
date: ${date}
meeting: ${JSON.stringify(name)}
area: ${JSON.stringify(fields.area)}
confidential: ${confidential === true}
source: Meeting ${sourceKind}
source_file: ${JSON.stringify(source)}${sourceUrl ? "\nsource_url: " + JSON.stringify(sourceUrl) : ""}
verification: ${JSON.stringify(fields.verification)}
---

# ${date} ${name}

## Summary

${fields.summary.trim()}

## Decisions

${fields.decisions.trim() || "No decisions were recorded."}

## Discussion

${fields.discussion.trim()}

## Follow-up

${fields.followUp.trim() || "No follow-up actions were recorded."}

## Open questions

${fields.openQuestions.trim() || "No open questions were recorded."}

## Related notes

[[${source}|${sourceLabel}]]${sourceUrl ? ` · [Google Docs](<${sourceUrl}>)` : ""} · [[${folder}/${month} Meetings|All meetings this month]]
`;
}

let pending = Promise.resolve();
export function saveMeeting(event, summarize, vault) {
  const save = pending.then(async () => {
    const record = location(event, vault ?? await getObsidianVault());
    const { date, title, transcript, confidential } = event;
    if (typeof transcript !== "string" || !transcript.trim())
      throw new Error(`Provide the meeting ${record.sourceKind}.`);
    await prepare(record, false);
    const current = await status(record);
    if (current.saved) return { ...current, existing: true };
    const { folder, source, month, note, name } = record;
    const sourcePath = join(record.vault, source);
    const original = await read(sourcePath);
    if (original !== undefined && original !== transcript)
      throw new Error(
        "A different source already exists. Choose another meeting title.",
      );
    const fields = await summarize({
      date,
      title,
      transcript,
      sourceKind: record.sourceKind,
    });
    const text = markdown(record, fields, confidential);
    await prepare(record, true);
    if (original === undefined) await publish(sourcePath, transcript);
    const monthNote = folder + "/" + month + " Meetings";
    await index(
      join(record.vault, monthNote + ".md"),
      `# ${month} Meetings\n\n[[Meetings/Meetings|All meetings]] · [[Home]]\n\n| Date | Meeting |\n| --- | --- |\n`,
      note,
      `| ${date} | [[${note}\\|${name}]] |`,
      date,
    );
    await index(
      join(record.vault, "Meetings/Meetings.md"),
      "# Meetings\n\n[[Home]]\n\n| Note |\n| --- |\n",
      monthNote,
      `| [[${monthNote}]] |`,
      month,
    );
    // The note marks completion. A retry can reuse the source and either index.
    await publish(join(record.vault, record.path), text);
    return { ...current, saved: true };
  });
  pending = save.catch(() => {});
  return save;
}
