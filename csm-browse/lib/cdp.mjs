import CDP from "chrome-remote-interface";
import { validateState } from "./security.mjs";

export const DEFAULT_EVAL_TIMEOUT_MS = 5000;
export const MAX_EVAL_RESULT_BYTES = 1024 * 1024;
const EVAL_CANCEL_TIMEOUT_MS = 250;

export async function connect(state) {
  validateState(state);
  const client = await CDP({ target: state.wsUrl });
  return client;
}

export async function getSession(client) {
  const { sessionId } = await attachFirstPage(client);
  return sessionId;
}

// F-014: single implementation of the discover-and-attach sequence shared by
// every verb and the daemon. Returns the attached session plus the chosen
// page target so callers that need the page URL avoid re-discovery.
export async function listPageTargets(client) {
  const { targetInfos } = await client.send("Target.getTargets");
  return targetInfos.filter((t) => t.type === "page");
}

export async function attachFirstPage(client) {
  const pages = await listPageTargets(client);

  if (pages.length === 0) {
    // F-067-3: a typed error, not process.exit(2) — a library function must
    // let the caller run its own cleanup (WS close, redaction wrapper) and
    // decide the exit code.
    throw new Error("No page target exists. Hint: run ensure-browser first");
  }

  const target = pages[0];
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });

  return { sessionId, page: target };
}

// Pass `signal` to abandon the wait: the timer and listener are released and
// the returned promise settles, so an abandoned load can neither keep the
// process alive nor reject with nobody listening.
export async function waitForLoad(client, sessionId, { signal } = {}) {
  const start = Date.now();
  const timeout = 30000;
  let cleanup;
  const load = new Promise((resolve, reject) => {
    let timer;
    const onLoad = () => {
      cleanup();
      resolve();
    };
    cleanup = () => {
      clearTimeout(timer);
      client.off("Page.loadEventFired", onLoad);
      signal?.removeEventListener("abort", onLoad);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Page load timed out after ${Date.now() - start}ms`));
    }, timeout);
    client.once("Page.loadEventFired", onLoad);
    signal?.addEventListener("abort", onLoad, { once: true });
  });
  // The timer may fire while Page.enable is still pending.
  load.catch(() => {});
  try {
    await client.send("Page.enable", {}, sessionId);
  } catch (err) {
    cleanup();
    throw err;
  }
  await load;
}

export async function clickCoords(client, sessionId, sel, index = 0) {
  const escaped = sel.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const expression = `(function(){var e=document.querySelectorAll('${escaped}')[${index}];if(!e)return null;var r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`;

  const { result } = await client.send(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
    },
    sessionId,
  );

  if (!result || !result.value) {
    throw new Error(`Element not found: "${sel}" at index ${index}`);
  }

  const { x, y } = result.value;

  await client.send(
    "Input.dispatchMouseEvent",
    {
      type: "mousePressed",
      x: Math.round(x),
      y: Math.round(y),
      button: "left",
      clickCount: 1,
    },
    sessionId,
  );

  await client.send(
    "Input.dispatchMouseEvent",
    {
      type: "mouseReleased",
      x: Math.round(x),
      y: Math.round(y),
      button: "left",
      clickCount: 1,
    },
    sessionId,
  );
}

// How long a click may take to announce a navigation before it is treated as
// an in-page click.
const NAVIGATION_START_GRACE_MS = 1000;
const NAVIGATION_TIMEOUT_MS = 30000;

// Watch the main frame for what a click actually caused. `settled(mayStart)`
// resolves when there is nothing (left) to wait for, and rejects only when a
// navigation started and did not finish in time.
function watchNavigation(client, mainFrameId, { graceMs, timeoutMs }) {
  let started = false;
  let navigated = false;
  let done = false;
  let notify = null;
  const isMain = (frameId) => !mainFrameId || frameId === mainFrameId;
  const update = () => {
    notify?.();
  };
  const listeners = {
    "Page.frameRequestedNavigation": (e) => {
      if (isMain(e.frameId) && (e.disposition ?? "currentTab") === "currentTab") started = true;
      update();
    },
    "Page.frameStartedLoading": (e) => {
      if (isMain(e.frameId)) started = true;
      update();
    },
    "Page.frameNavigated": (e) => {
      if (!e.frame?.parentId) navigated = true;
      update();
    },
    // Only a load that follows the new document counts.
    "Page.loadEventFired": () => {
      if (navigated) done = true;
      update();
    },
    // Fragment and history-API navigations never fire a load event.
    "Page.navigatedWithinDocument": (e) => {
      if (isMain(e.frameId)) done = true;
      update();
    },
    // Loading stopped without a new document: cancelled, 204 or download.
    "Page.frameStoppedLoading": (e) => {
      if (isMain(e.frameId) && started && !navigated) done = true;
      update();
    },
    "Page.downloadWillBegin": () => {
      done = true;
      update();
    },
  };
  for (const [event, fn] of Object.entries(listeners)) client.on(event, fn);
  let graceTimer;
  let loadTimer;
  return {
    dispose() {
      clearTimeout(graceTimer);
      clearTimeout(loadTimer);
      for (const [event, fn] of Object.entries(listeners)) client.off(event, fn);
    },
    settled() {
      return new Promise((resolve, reject) => {
        let graceOver = false;
        notify = () => {
          if (done || (graceOver && !started && !navigated)) resolve();
        };
        graceTimer = setTimeout(() => {
          graceOver = true;
          notify();
        }, graceMs);
        loadTimer = setTimeout(
          () => reject(new Error(`Page load timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        notify();
      });
    },
  };
}

// A click may start a navigation after the input events return. Keep the
// session usable until the new main frame has finished loading, but do not
// delay ordinary in-page clicks. Sitting inside a link or form only means the
// click MAY navigate (fragment links, preventDefault, target=_blank, failed
// validation and downloads do not), so what happens next is decided by the
// page's navigation events.
export async function clickAndWaitForNavigation(
  client,
  sessionId,
  sel,
  index = 0,
  { graceMs = NAVIGATION_START_GRACE_MS, timeoutMs = NAVIGATION_TIMEOUT_MS } = {},
) {
  await client.send("Page.enable", {}, sessionId);
  const escaped = sel.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const navigationExpression = `(function(){var e=document.querySelectorAll('${escaped}')[${index}];return !!(e&&e.closest('a[href],form[action]'))})()`;
  const { result: navigationProbe } = await client.send(
    "Runtime.evaluate",
    { expression: navigationExpression, returnByValue: true },
    sessionId,
  );
  if (navigationProbe?.value !== true) {
    await clickCoords(client, sessionId, sel, index);
    return;
  }
  let mainFrameId = null;
  try {
    const tree = await client.send("Page.getFrameTree", {}, sessionId);
    mainFrameId = tree?.frameTree?.frame?.id ?? null;
  } catch {}
  const watch = watchNavigation(client, mainFrameId, { graceMs, timeoutMs });
  try {
    await clickCoords(client, sessionId, sel, index);
    await watch.settled();
  } finally {
    watch.dispose();
  }
}

export async function waitForSelector(client, sessionId, sel, timeoutMs = 5000) {
  const escaped = sel.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const { result } = await client.send(
      "Runtime.evaluate",
      {
        expression: `!!document.querySelector('${escaped}')`,
        returnByValue: true,
      },
      sessionId,
    );

    if (result && result.value === true) return;

    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`waitForSelector timed out after ${timeoutMs}ms for "${sel}"`);
}

export function assertOutputCap(value, label = "output") {
  if (Buffer.byteLength(String(value), "utf8") > MAX_EVAL_RESULT_BYTES) {
    throw new Error(`${label} exceeds 1MB cap`);
  }
}

export async function evalInPage(
  client,
  sessionId,
  expression,
  { timeoutMs = DEFAULT_EVAL_TIMEOUT_MS } = {},
) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Evaluation timeout must be a positive integer");
  }

  let timer;
  const evaluation = client.send(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
      timeout: timeoutMs,
    },
    sessionId,
  );
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const timeoutMessage = `Page evaluation timed out after ${timeoutMs}ms`;
      const cancellation = Promise.resolve()
        .then(() => client.send("Runtime.terminateExecution", {}, sessionId))
        .then(
          async () => {
            try {
              await client.close?.();
            } catch {}
            reject(new Error(timeoutMessage));
            return "cancelled";
          },
          async (error) => {
            // A timed-out evaluation must not remain usable if CDP cannot
            // terminate it. Closing the session is the fail-closed fallback.
            try {
              await client.close?.();
            } catch {}
            reject(
              new Error(
                `${timeoutMessage}; unable to cancel evaluation, CDP session closed: ${String(error.message || error)}`,
              ),
            );
            return "failed";
          },
        );
      void Promise.race([
        cancellation,
        new Promise((resolve) => setTimeout(resolve, EVAL_CANCEL_TIMEOUT_MS)),
      ]).then((outcome) => {
        if (outcome === undefined) {
          void Promise.resolve(client.close?.()).catch(() => {});
          reject(new Error(`${timeoutMessage}; cancellation timed out, CDP session closed`));
        }
      });
    }, timeoutMs);
  });

  let response;
  try {
    response = await Promise.race([evaluation, deadline]);
  } finally {
    clearTimeout(timer);
  }

  const { result, exceptionDetails } = response;

  if (exceptionDetails) {
    let where = "";
    if (
      typeof exceptionDetails.lineNumber === "number" &&
      typeof exceptionDetails.columnNumber === "number"
    ) {
      where = ` at line ${exceptionDetails.lineNumber + 1}, column ${exceptionDetails.columnNumber + 1}`;
    }
    const detail =
      exceptionDetails.exception &&
      (exceptionDetails.exception.description || exceptionDetails.exception.value);
    const suffix = detail ? `: ${String(detail).split("\n")[0]}` : "";
    throw new Error(
      `Page evaluation threw${where}: ${exceptionDetails.text || "exception"}${suffix}`,
    );
  }

  assertOutputCap(JSON.stringify(result), "eval result");

  return result;
}
