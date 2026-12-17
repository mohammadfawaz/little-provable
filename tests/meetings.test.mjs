import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findMeeting, saveMeeting } from "../meetings.mjs";

test("The meeting note, source and indexes survive retries without duplicates", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "lp-vault-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const event = {
    date: "2026-12-16",
    title: "Demo / sync",
    transcript: "Sam: Yes.\r\nAlex: OK.",
    confidential: true,
  };
  const read = (path) => readFile(join(vault, path), "utf8");
  let calls = 0;
  const summarize = async () => {
    calls++;
    return {
      area: "Demo",
      summary: "Agreed.",
      decisions: "Yes.",
      discussion: "Demo",
      followUp: "",
      openQuestions: "",
      verification: "Test",
    };
  };
  await assert.rejects(
    saveMeeting(
      event,
      async () => {
        throw Error("Offline");
      },
      vault,
    ),
    /Offline/,
  );
  assert.equal((await findMeeting(event, vault)).saved, false);
  const [one, two] = await Promise.all([
    saveMeeting(event, summarize, vault),
    saveMeeting({ ...event, transcript: "different" }, summarize, vault),
  ]);
  assert.equal(calls, 1);
  assert.equal(one.saved, true);
  assert.equal(two.existing, true);
  assert.equal(one.path, "Meetings/2026-12/2026-12-16 Demo sync.md");
  assert.equal(
    await read("Meetings/2026-12/Sources/2026-12-16 Demo sync Transcript.txt"),
    event.transcript,
  );
  assert.match(
    await read(one.path),
    /confidential: true[\s\S]*## Summary[\s\S]*## Follow-up/,
  );
  assert.equal(
    (await read("Meetings/2026-12/2026-12 Meetings.md")).match(
      /2026-12-16 Demo sync/g,
    ).length,
    1,
  );
  assert.match(await read("Meetings/Meetings.md"), /2026-12 Meetings/);
  await assert.rejects(
    findMeeting({ ...event, date: "2026-02-30" }, vault),
    /valid meeting date/,
  );
});

test("Google meeting notes keep their source and cannot be replaced by a transcript", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "lp-vault-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const event = {
    date: "2026-12-16",
    title: "Planning",
    transcript: "Notes by Gemini\r\nThe team agreed to proceed.\n",
    sourceKind: "notes",
    sourceUrl: "https://docs.google.com/document/d/example-123/edit?tab=t.0",
  };
  const summarize = async ({ sourceKind, transcript }) => {
    assert.equal(sourceKind, "notes");
    assert.equal(transcript, event.transcript);
    return {
      area: "Planning",
      summary: "The team agreed to proceed.",
      decisions: "Proceed.",
      discussion: "",
      followUp: "",
      openQuestions: "",
      verification: "Based on the supplied notes.",
    };
  };
  await assert.rejects(
    saveMeeting(
      { ...event, sourceUrl: "https://example.org/document/d/123" },
      summarize,
      vault,
    ),
    /Google Docs/,
  );
  const record = await saveMeeting(event, summarize, vault);
  const read = (path) => readFile(join(vault, path), "utf8");
  const note = await read(record.path);
  assert.match(note, /source: Meeting notes\n/);
  assert.ok(note.includes('source_url: "' + event.sourceUrl + '"'));
  assert.ok(note.includes("[Google Docs](<" + event.sourceUrl + ">)"));
  assert.ok(note.includes("Planning Notes.txt|Notes]]"));
  assert.doesNotMatch(note, /transcript/i);
  assert.equal(
    await read("Meetings/2026-12/Sources/2026-12-16 Planning Notes.txt"),
    event.transcript,
  );
  const retry = await saveMeeting(
    { ...event, sourceKind: "transcript", transcript: "Other source" },
    summarize,
    vault,
  );
  assert.equal(retry.existing, true);
  assert.equal(await read(record.path), note);
  await assert.rejects(
    read("Meetings/2026-12/Sources/2026-12-16 Planning Transcript.txt"),
    { code: "ENOENT" },
  );
});
