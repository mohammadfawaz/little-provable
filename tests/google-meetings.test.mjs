import test from "node:test";
import assert from "node:assert/strict";
import {
  calendarEvent,
  calendarRange,
  readMeetingSource,
  extractMeeting,
} from "../google-meetings.mjs";

const event = {
  id: "instance",
  summary: "Team",
  display_url: "https://www.google.com/calendar/event?eid=123",
  attachments: [
    { file_id: "abc", title: "Notes by Gemini" },
    { file_id: "agenda", title: "Team agenda" },
  ],
};
const tab = (tabId, ...lines) => lines.map((text) => ({ tabId, text }));
const notes = tab("notes", "Team", "Summary", "We agreed to launch.");
test("Prefer the transcript tab inside a Notes by Gemini attachment", async () => {
  const card = calendarEvent(event);
  assert.equal(card.link, event.display_url);
  assert.ok(card.hasNotes);
  const source = await readMeetingSource(event, async (id) => {
    assert.equal(id, "abc");
    return {
      documentId: id,
      paragraphs: [
        ...notes,
        ...tab("transcript", "Team - Transcript", "00:00:00", "Alex: Hello"),
      ],
    };
  });
  assert.equal(source.sourceKind, "transcript");
  assert.equal(source.transcript, "Team - Transcript\n00:00:00\nAlex: Hello");
  assert.match(source.sourceUrl, /document\/d\/abc/);
});
test("Notes-only meetings use the full notes and ignore placeholder text", async () => {
  const source = extractMeeting(
    { paragraphs: [...tab("quick", "Quick notes"), ...notes] },
    "Notes by Gemini",
  );
  assert.equal(source.sourceKind, "notes");
  assert.match(source.transcript, /agreed/);
  assert.equal(
    extractMeeting(
      {
        paragraphs: tab("notes", "A summary wasn't produced for this meeting."),
      },
      "Notes by Gemini",
    ),
    undefined,
  );
  await assert.rejects(
    readMeetingSource({ attachments: [] }, () => assert.fail()),
    /No transcript/,
  );
  await assert.rejects(
    readMeetingSource(event, async () => ({
      documentId: "wrong",
      paragraphs: notes,
    })),
    /Drive access/,
  );
});

test("Toronto day excludes yesterday's work location and keeps multi-day events", () => {
  const location = { summary: "Home", event_type: "workingLocation" };
  const events = calendarRange(
    [
      {
        ...location,
        id: "a",
        start_date: "2026-12-15",
        end_date: "2026-12-16",
      },
      {
        ...location,
        id: "b",
        start_date: "2026-12-16",
        end_date: "2026-12-17",
      },
      {
        id: "c",
        summary: "Offsite",
        start_date: "2026-12-14",
        end_date: "2026-12-19",
      },
      {
        id: "d",
        summary: "Home",
        start: "2026-12-16T19:00:00Z",
        end: "2026-12-16T20:00:00Z",
      },
    ],
    Date.parse("2026-12-16T05:00:00Z"),
    Date.parse("2026-12-17T05:00:00Z"),
    "America/Toronto",
  );
  assert.deepEqual(
    events.map((e) => e.title),
    ["Work location · Home", "Offsite", "Home"],
  );
});
