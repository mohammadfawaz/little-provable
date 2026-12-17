import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { getObsidianVault } from "./workspace.mjs";
import { basename, join, relative, resolve, sep } from "node:path";

const within = (root, path) => path === root || path.startsWith(root + sep);

function readSections(markdown) {
  const sections = { decisions: [], followUps: [] };
  let active;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^#{1,2}\s+(.+)$/.exec(line)?.[1]?.trim().toLowerCase();
    if (heading) {
      active = /^decisions\b/.test(heading) ? sections.decisions
        : /^(follow[- ]?ups?|action items)\b/.test(heading) ? sections.followUps : undefined;
    } else if (active && line.trim() && !/^no .+ (were|was) recorded\.?$/i.test(line.trim())) {
      active.push(line.trim());
    }
  }
  return sections;
}

export async function readProjectNotes(config, vault) {
  const root = await realpath(vault ?? await getObsidianVault());
  const folder = await realpath(resolve(root, config.folder));
  if (!within(root, folder)) throw new Error("Choose a folder inside the Obsidian vault.");
  const candidates = [];
  async function collect(dir, includeMonths) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (includeMonths && entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name)) {
        await collect(path, false);
      }
      if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2} .+\.md$/i.test(entry.name)) continue;
      if (!entry.name.toLowerCase().includes(config.titleFilter.toLowerCase())) continue;
      candidates.push(path);
    }
  }
  await collect(folder, true);
  const sorted = candidates.sort((a, b) => basename(b).localeCompare(basename(a)));
  const notes = [];
  for (const path of sorted.slice(0, 20)) {
    const current = await realpath(path);
    const stat = await lstat(path);
    if (!within(folder, current) || !stat.isFile() || stat.size > 128 * 1024) continue;
    const sections = readSections(await readFile(current, "utf8"));
    if (!sections.decisions.length && !sections.followUps.length) continue;
    notes.push({
      title: basename(path, ".md"),
      uri: "obsidian://open?vault=" + encodeURIComponent(basename(root)) + "&file=" + encodeURIComponent(relative(root, current)),
      ...sections,
    });
  }
  return notes;
}
