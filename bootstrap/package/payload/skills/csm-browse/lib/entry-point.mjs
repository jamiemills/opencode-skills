import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// True when the module at `moduleUrl` is the script node was started with,
// including through a symlinked path: import.meta.url is the resolved file,
// argv[1] is the path as typed.
export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
