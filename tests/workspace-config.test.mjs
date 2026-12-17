import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("Use local JSON for workspace settings and keep server options out of browser responses", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configDirectory = join(directory, "config");
  const configFile = join(configDirectory, "workspace.json");
  process.env.LITTLE_WORKSPACE_CONFIG = configFile;
  process.env.LITTLE_WORKSPACE_DATA_DIR = join(directory, "data");
  delete process.env.OBSIDIAN_VAULT;
  const { getObsidianVault, publicWorkspace, readWorkspace, saveWorkspace, workspaceDirectory } = await import("../workspace.mjs");
  assert.equal(workspaceDirectory, join(directory, "data"));
  assert.deepEqual((await readWorkspace()).repositories, []);
  await assert.rejects(getObsidianVault(), /Set obsidianVault/);

  const obsidianVault = join(directory, "notes");
  await mkdir(configDirectory);
  await writeFile(configFile, "{}");
  assert.equal((await readWorkspace()).name, "Little Provable");
  assert.deepEqual((await readWorkspace()).repositories, []);
  await writeFile(configFile, JSON.stringify({
    name: "Example workspace",
    repositories: ["example/app"],
    projectNames: { "Example/App": "Example project" },
    obsidianVault,
    liveAgents: true,
  }));
  const initial = await readWorkspace();
  assert.deepEqual(initial.projectNames, { "example/app": "Example project" });
  assert.equal(await getObsidianVault(), obsidianVault);
  assert.equal(initial.liveAgents, true);
  assert.equal(Object.hasOwn(publicWorkspace(initial), "obsidianVault"), false);
  assert.equal(Object.hasOwn(publicWorkspace(initial), "liveAgents"), false);

  const saved = await saveWorkspace({
    ...publicWorkspace(initial),
    name: "Renamed workspace",
    obsidianVault: "/other/folder",
    liveAgents: false,
    unexpectedField: "ignored",
  });
  assert.equal(saved.name, "Renamed workspace");
  assert.equal(saved.obsidianVault, obsidianVault);
  assert.equal(saved.liveAgents, true);
  assert.equal(Object.hasOwn(saved, "unexpectedField"), false);
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), saved);
  await assert.rejects(saveWorkspace({
    ...publicWorkspace(initial),
    projectNames: { "example/other": "Unknown project" },
  }), /configured repository/);
});
