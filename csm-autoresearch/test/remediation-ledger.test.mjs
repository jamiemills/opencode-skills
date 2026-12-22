"use strict";

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppendOnlyLedger } from "../lib/ledger/index.mjs";

test("I-14 every record after a corrupt one stays recoverable", async () => {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), "csm-ledger-suffix-"));
  const path = join(dir, "l.jsonl");
  const ledger = new AppendOnlyLedger(path, { runId: "x" });
  for (let i = 0; i < 5; i++) await ledger.append("evaluation", { candidateId: `c${i}` });
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  lines[1] = lines[1].replace('"c1"', '"cX"');
  await writeFile(path, `${lines.join("\n")}\n`);
  await new AppendOnlyLedger(path, { runId: "x" }).open();
  const quarantined = (await readdir(dir)).find((name) => name.includes("corrupt-ledger"));
  assert.equal(await readFile(join(dir, quarantined), "utf8"), `${lines.slice(1).join("\n")}\n`);
});

test("quarantine keeps the rejected suffix byte for byte, invalid UTF-8 included", async () => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), "csm-ledger-bytes-"));
  const path = join(directory, "ledger.jsonl");
  const ledger = new AppendOnlyLedger(path, { runId: "x" });
  for (let index = 0; index < 3; index += 1)
    await ledger.append("evaluation", { candidateId: `c${index}` });
  const bytes = await readFile(path);
  bytes[bytes.indexOf('"c1"') + 1] = 0xff;
  await writeFile(path, bytes);
  await new AppendOnlyLedger(path, { runId: "x" }).open();
  const name = (await readdir(directory)).find((file) => file.endsWith(".quarantine"));
  const suffix = bytes.subarray(bytes.indexOf(10) + 1);
  assert.deepEqual(await readFile(join(directory, name)), suffix);
});
