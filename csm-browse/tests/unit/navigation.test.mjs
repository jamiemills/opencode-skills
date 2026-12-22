// H-04 / H-10: a click inside a link or form need not navigate, and a failed
// navigation must not be reported as success.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { clickAndWaitForNavigation } from "../../lib/cdp.mjs";
import { freshSessionsRoot, removeRoot } from "./helpers/env.mjs";
import { startFakeCdp } from "./helpers/fake-cdp-server.mjs";

const root = await freshSessionsRoot("csm-browse-nav-");
after(async () => {
  await removeRoot(root);
});

// A page where the target sits inside a link; `onClick` emits the events the
// browser would send after the mouse is released.
function pageClient(onClick = () => {}) {
  const client = new EventEmitter();
  client.send = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return params.expression.includes("closest")
        ? { result: { value: true } }
        : { result: { value: { x: 1, y: 1 } } };
    }
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
      onClick((event, payload, delay = 0) =>
        setTimeout(() => client.emit(event, payload), delay).unref(),
      );
    return {};
  };
  return client;
}

const click = (client, options) =>
  clickAndWaitForNavigation(client, "s", "a", 0, { graceMs: 40, timeoutMs: 400, ...options });

// Settle within `ms` or report that the call is still waiting.
function within(promise, ms = 1500) {
  let timer;
  return Promise.race([
    promise.then(() => "settled"),
    new Promise((resolve) => (timer = setTimeout(() => resolve("still waiting"), ms))),
  ]).finally(() => clearTimeout(timer));
}

test("H-04 a link or form click that never navigates returns", async () => {
  assert.equal(await within(click(pageClient())), "settled");
});

test("H-04 fragment navigation, new tab and cancelled loads return", async () => {
  const cases = {
    fragment: (emit) => emit("Page.navigatedWithinDocument", { frameId: "main" }),
    newTab: (emit) =>
      emit("Page.frameRequestedNavigation", { frameId: "main", disposition: "newTab" }),
    cancelled: (emit) => {
      emit("Page.frameStartedLoading", { frameId: "main" });
      emit("Page.frameStoppedLoading", { frameId: "main" }, 5);
    },
    download: (emit) => {
      emit("Page.frameRequestedNavigation", { frameId: "main", disposition: "currentTab" });
      emit("Page.downloadWillBegin", {}, 5);
    },
  };
  for (const [name, events] of Object.entries(cases)) {
    assert.equal(await within(click(pageClient(events))), "settled", name);
  }
});

test("H-04 a real navigation is still awaited until the load event", async () => {
  let loaded = false;
  const client = pageClient((emit) => {
    emit("Page.frameStartedLoading", { frameId: "main" });
    emit("Page.frameNavigated", { frame: { id: "main" } }, 80);
    emit("Page.loadEventFired", {}, 120);
  });
  client.once("Page.loadEventFired", () => (loaded = true));
  await click(client);
  assert.equal(loaded, true);
});

test("H-04 a navigation that never finishes rejects the call, not the process", async () => {
  const client = pageClient((emit) => emit("Page.frameStartedLoading", { frameId: "main" }));
  await assert.rejects(click(client, { timeoutMs: 100 }), /Page load timed out after 100ms/);
});

test("H-10 open fails when Page.navigate reports errorText", async () => {
  const fake = await startFakeCdp({
    responses: {
      "Target.getTargets": () => ({ targetInfos: [{ type: "page", targetId: "t" }] }),
      "Target.attachToTarget": () => ({ sessionId: "s" }),
      "Page.navigate": () => ({ frameId: "main", errorText: "net::ERR_NAME_NOT_RESOLVED" }),
      "Runtime.evaluate": () => ({ result: { value: "error page" } }),
    },
  });
  try {
    const { run } = await import("../../lib/verbs/nav.mjs");
    const state = { wsUrl: fake.url };
    const printed = [];
    const log = console.log;
    console.log = (line) => printed.push(line);
    try {
      const outcome = run({ args: ["http://nope.invalid/"], state, verb: "open" });
      // Unfixed code waits for a load event the fake never sends.
      await assert.rejects(
        Promise.race([outcome, new Promise((r) => setTimeout(r, 3000).unref())]),
        /Navigation failed: net::ERR_NAME_NOT_RESOLVED/,
      );
    } finally {
      console.log = log;
    }
    assert.deepEqual(printed, []);
  } finally {
    await fake.stop();
  }
});
