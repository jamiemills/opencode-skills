import { rename, unlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { EVENTS_JSONL_ROTATION } from "./constants.mjs";
import { ensurePrivateDir, redactTelemetry, secureAppend } from "./security.mjs";

const MAX_ROTATED = 3;

async function rotate(sessionDir, mainPath) {
  const ts = Date.now();
  const rotatedName = `events-${ts}.jsonl`;
  const rotatedPath = join(sessionDir, rotatedName);
  let renamed = true;
  try {
    await rename(mainPath, rotatedPath);
  } catch {
    renamed = false;
  }

  try {
    const entries = await readdir(sessionDir);
    const rotated = entries
      .filter((e) => e.startsWith("events-") && e.endsWith(".jsonl"))
      .toSorted();
    while (rotated.length > MAX_ROTATED) {
      await unlink(join(sessionDir, rotated.shift())).catch(() => {});
    }
  } catch {}
  return renamed;
}

export async function collectorsHook(client, sessionId, sessionDir) {
  await ensurePrivateDir(sessionDir);
  const mainPath = join(sessionDir, "events.jsonl");
  let count = 0;
  const buffer = [];
  let flushing = false;
  let writeQueue = Promise.resolve();

  // F-067-11a: bound the write path. Lines are buffered and flushed in
  // batches through a single serialized writer, so the promise chain stays
  // shallow even under bursts. The buffer itself is capped: past it, new
  // events are dropped instead of growing memory without limit. The cap sits
  // above EVENTS_JSONL_ROTATION so the documented "rotate after 2000 events"
  // contract still holds under normal load.
  const MAX_BUFFERED_LINES = EVENTS_JSONL_ROTATION * 2;
  const MAX_BATCH = 512;

  // F-015: failed telemetry writes must be accounted, not lost silently.
  let droppedWrites = 0;
  let droppedRotations = 0;

  const flush = async () => {
    while (buffer.length > 0) {
      const batch = buffer.splice(0, MAX_BATCH);
      try {
        await secureAppend(mainPath, batch.join(""));
        count += batch.length;
        if (count >= EVENTS_JSONL_ROTATION) {
          count = 0;
          const renamed = await rotate(sessionDir, mainPath);
          if (!renamed) droppedRotations += 1;
        }
      } catch {
        droppedWrites += batch.length;
      }
    }
  };

  const enqueue = (entry) => {
    if (buffer.length >= MAX_BUFFERED_LINES) {
      droppedWrites += 1;
      return;
    }
    buffer.push(JSON.stringify(redactTelemetry(entry)) + "\n");
    schedule();
  };

  const schedule = () => {
    if (flushing) return;
    flushing = true;
    writeQueue = writeQueue.then(flush).finally(() => {
      flushing = false;
      // An event can arrive after flush() drained and before this runs.
      if (buffer.length > 0) schedule();
    });
  };

  // Resolves once every event accepted so far has been written (or counted).
  const drain = async () => {
    if (!flushing) return;
    await writeQueue;
    await drain();
  };

  const domains = ["Runtime", "Log", "Network", "Performance"];
  for (const d of domains) {
    await client.send(`${d}.enable`, {}, sessionId);
  }

  // A throw inside a CDP event handler would end the daemon: an event that
  // cannot be recorded is counted as a dropped write instead.
  const on = (event, handle) =>
    client.on(event, (params) => {
      try {
        handle(params);
      } catch {
        droppedWrites += 1;
      }
    });

  on("Runtime.consoleAPICalled", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "console",
      payload: redactTelemetry({
        type: params.type,
        args: params.args,
        stackTrace: params.stackTrace,
      }),
    });
  });

  on("Runtime.exceptionThrown", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "exception",
      payload: redactTelemetry(params),
    });
  });

  on("Log.entryAdded", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "log",
      payload: {
        source: params.entry.source,
        level: params.entry.level,
        text: redactTelemetry(params.entry.text),
      },
    });
  });

  on("Network.requestWillBeSent", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "network",
      payload: {
        phase: "request",
        requestId: params.requestId,
        url: redactTelemetry(params.request.url),
        type: params.type,
      },
    });
  });

  on("Network.responseReceived", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "network",
      payload: {
        phase: "response",
        requestId: params.requestId,
        url: redactTelemetry(params.response.url),
        status: params.response.status,
        mimeType: params.response.mimeType,
      },
    });
  });

  on("Network.loadingFinished", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "network",
      payload: {
        phase: "finished",
        requestId: params.requestId,
        encodedDataLength: params.encodedDataLength,
      },
    });
  });

  on("Network.loadingFailed", (params) => {
    enqueue({
      ts: new Date().toISOString(),
      type: "network",
      payload: {
        phase: "failed",
        requestId: params.requestId,
        errorText: params.errorText,
      },
    });
  });

  return {
    stats: () => ({ droppedWrites, droppedRotations }),
    drain,
    detach: async () => {
      for (const d of domains) {
        try {
          await client.send(`${d}.disable`, {}, sessionId);
        } catch {}
      }
    },
  };
}
