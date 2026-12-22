// L-07e: the plugin loader's skill-root path policy is the durable-file
// library's (lib/durable-json): a root-owned system symlink directly under "/"
// (macOS /var, /tmp, /etc) is followed; every other symlink is refused.
//
// A user-owned symlink on the way TO the skill root is refused, not
// canonicalised, because the library refuses it for durable paths and resolver
// roots alike: whoever can retarget the link chooses which plugins are trusted.
// An installation reached through such a link still works because the pipeline
// passes `realpath(SKILL_ROOT)` to the loader.
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { loadPlugins } from "../lib/scan/plugins/loader.mjs";

// macOS: /tmp is a root-owned link to private/tmp. Linux: /tmp is a real
// directory, so these roots contain no link there and behaviour is unchanged.
const hasSystemLink = lstatSync("/tmp").isSymbolicLink();
const base = hasSystemLink ? "/tmp" : tmpdir();

const PLUGIN = {
  id: "alpha",
  apiVersion: 1,
  label: "Alpha language",
  aliases: ["a-lang"],
  providers: [
    {
      id: "PRV-alpha-v1",
      apiVersion: 1,
      dimensions: [{ dimensionId: "DIM-api-v1", categories: ["route"] }],
    },
  ],
  rules: [
    {
      id: "RUL-alpha-route-v1",
      label: "Fixture artifact",
      dimensionId: "DIM-api-v1",
      category: "route",
      extensions: [".alpha"],
    },
  ],
};

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(base, "csm-scan-g113-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function skill(parent, name = "skill") {
  const root = join(parent, name);
  const file = join(root, "plugins", PLUGIN.id, "plugin.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(PLUGIN));
  return root;
}

const ids = async (skillRoot) => (await loadPlugins({ skillRoot })).map(({ id }) => id);
const refused = (skillRoot, code = "SYMLINK") =>
  assert.rejects(loadPlugins({ skillRoot }), { name: "PluginLoaderError", code });

test("L-07e: a skill root below a trusted system symlink loads", async (t) => {
  if (!hasSystemLink) return t.skip("/tmp is not a system symlink on this host");
  const root = await skill(await temporaryDirectory(t));
  assert.notEqual(await realpath(root), root);
  assert.deepEqual(await ids(root), ["alpha"]);
});

test("L-07e: a user-created symlink on the way to the skill root is refused", async (t) => {
  const directory = await temporaryDirectory(t);
  await mkdir(join(directory, "real"));
  const root = await skill(join(directory, "real"));
  await symlink(join(directory, "real"), join(directory, "parent-link"), "dir");
  await symlink(root, join(directory, "root-link"), "dir");
  await refused(join(directory, "parent-link", "skill"));
  await refused(join(directory, "root-link"));
  // What the pipeline does for a symlinked checkout.
  assert.deepEqual(await ids(await realpath(join(directory, "parent-link", "skill"))), ["alpha"]);
});

test("L-07e: a missing skill root below a system symlink is a filesystem error", async (t) => {
  const directory = await temporaryDirectory(t);
  await refused(join(directory, "missing", "skill"), "FILESYSTEM");
});

test("L-07e: every symlink inside the plugins tree is still refused", async (t) => {
  const directory = await temporaryDirectory(t);
  // Each link stays inside the tree it replaces part of, or leaves it.
  const variants = {
    "plugins directory, target inside the skill": async (root) => {
      await rename(join(root, "plugins"), join(root, "stored"));
      await symlink(join(root, "stored"), join(root, "plugins"), "dir");
    },
    "plugins directory, target outside the skill": async (root) => {
      await rename(join(root, "plugins"), `${root}-plugins`);
      await symlink(`${root}-plugins`, join(root, "plugins"), "dir");
    },
    "plugin directory, target inside the skill": async (root) => {
      await rename(join(root, "plugins", "alpha"), join(root, "alpha"));
      await symlink(join(root, "alpha"), join(root, "plugins", "alpha"), "dir");
    },
    "plugin directory, target outside the skill": async (root) => {
      await rename(join(root, "plugins", "alpha"), `${root}-alpha`);
      await symlink(`${root}-alpha`, join(root, "plugins", "alpha"), "dir");
    },
    "manifest, target inside the skill": async (root) => {
      const file = join(root, "plugins", "alpha", "plugin.json");
      await rename(file, join(root, "plugin.json"));
      await symlink(join(root, "plugin.json"), file, "file");
    },
    "manifest, target outside the skill": async (root) => {
      const file = join(root, "plugins", "alpha", "plugin.json");
      await rename(file, `${root}.json`);
      await symlink(`${root}.json`, file, "file");
    },
  };
  for (const [index, [label, plant]] of Object.entries(variants).entries()) {
    const root = await skill(directory, `skill-${index}`);
    assert.deepEqual(await ids(root), ["alpha"], label);
    await plant(root);
    await refused(root);
  }
});
