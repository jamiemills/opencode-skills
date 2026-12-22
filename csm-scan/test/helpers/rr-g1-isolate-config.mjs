// scan.mjs reads the user's configuration (F-13). Tests that start it must not:
// importing this module points the user config at an empty directory, which the
// spawned processes inherit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "csm-scan-xdg-"));
process.env.XDG_CONFIG_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
