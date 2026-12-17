export function meetingDocs(event) {
  const docs = new Map();
  for (const attachment of event.attachments ?? []) {
    const id =
      attachment.file_id ||
      attachment.file_url?.match(
        /^https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/,
      )?.[1];
    if (
      !id ||
      !/^[\w-]+$/.test(id) ||
      !/\b(transcripts?|meeting notes|notes by gemini|gemini notes|notes)\b/i.test(
        attachment.title ?? "",
      )
    )
      continue;
    if (
      attachment.mime_type &&
      attachment.mime_type !== "application/vnd.google-apps.document"
    )
      continue;
    docs.set(id, attachment.title);
  }
  return [...docs].sort(
    (a, b) =>
      Number(/transcript/i.test(b[1])) - Number(/transcript/i.test(a[1])),
  );
}

export function extractMeeting(doc, attachmentTitle) {
  const tabs = new Map();
  for (const p of doc.paragraphs ?? []) {
    const id = p.tabId ?? "";
    if (!tabs.has(id)) tabs.set(id, []);
    tabs.get(id).push(p.text);
  }
  let notes;
  for (const paragraphs of tabs.values()) {
    const text = paragraphs.join("\n").trim();
    if (!text) continue;
    const heading = paragraphs.findIndex((line) =>
      /^(?:.*[-–—]\s*)?transcript\s*$/i.test(line.trim()),
    );
    if (
      heading >= 0 ||
      (tabs.size === 1 && /\btranscript\b/i.test(attachmentTitle))
    ) {
      const body = paragraphs
        .slice(heading + 1)
        .filter(
          (line) =>
            line.trim() &&
            !/^(\d+:\d+:\d+|Transcription ended|This editable transcript)/i.test(
              line.trim(),
            ),
        );
      if (body.length)
        return {
          sourceKind: "transcript",
          transcript: paragraphs.slice(Math.max(0, heading)).join("\n").trim(),
        };
      continue;
    }
    if (
      /summary (?:wasn't|wasn’t|was not) produced|details (?:weren't|weren’t|were not) produced/i.test(
        text,
      )
    )
      continue;
    if (
      text.startsWith("Please rate the new Quick notes tab") &&
      paragraphs.length < 3
    )
      continue;
    if (!notes || /^Summary\s*$/im.test(text))
      notes = { sourceKind: "notes", transcript: text };
  }
  return notes;
}

export async function readMeetingSource(event, readDoc) {
  const docs = meetingDocs(event);
  if (!docs.length)
    throw new Error(
      "No transcript or meeting notes attached yet. Check again later.",
    );
  let notes;
  for (const [id, title] of docs) {
    const doc = await readDoc(id);
    if (doc?.documentId !== id || !Array.isArray(doc.paragraphs))
      throw new Error(
        "Could not read the attached Google Doc. Check Drive access and retry.",
      );
    const source = extractMeeting(doc, title);
    if (!source) continue;
    source.sourceUrl = "https://docs.google.com/document/d/" + id + "/edit";
    if (source.sourceKind === "transcript") return source;
    notes ??= source;
  }
  if (!notes)
    throw new Error(
      "Google has not added transcript text or notes yet. Check again later.",
    );
  return notes;
}

export function calendarRange(events, first, last, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const from = formatter.format(first);
  const through = formatter.format(last - 1);
  return events
    .filter((e) => {
      if (e.status === "cancelled" || !e.id) return false;
      if (e.start_date) return e.start_date <= through && e.end_date > from;
      return (
        Date.parse(e.start) < last &&
        (e.end ? Date.parse(e.end) > first : Date.parse(e.start) >= first)
      );
    })
    .map(calendarEvent);
}

export function calendarEvent(event) {
  const workingLocation = event.event_type === "workingLocation";
  const title = event.summary || event.display_title || "Untitled meeting";
  return {
    id: event.id,
    workingLocation,
    title: workingLocation ? "Work location · " + title : title,
    start: event.start_date || event.start,
    end: event.end_date || event.end || null,
    allDay: Boolean(event.start_date),
    meetingLink: /^https:\/\/(meet|hangouts)\.google\.com\//i.test(
      event.hangout_link,
    )
      ? event.hangout_link
      : null,
    link: /^https:\/\/(?:calendar\.google\.com\/|www\.google\.com\/calendar\/)/i.test(
      event.display_url || event.url,
    )
      ? event.display_url || event.url
      : null,
    hasNotes: meetingDocs(event).length > 0,
  };
}
