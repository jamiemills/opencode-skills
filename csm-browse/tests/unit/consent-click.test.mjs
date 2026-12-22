// H-15: the automatic consent click must not confirm unrelated dialogs. The
// page script is run against a minimal DOM.
import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { dismissCookies } from "../../lib/cookies.mjs";

let expression;
await dismissCookies(
  {
    send: async (method, params) => {
      if (params?.expression?.includes("a.button")) expression = params.expression;
      return {};
    },
    on() {},
    off() {},
  },
  "s",
);

class El {
  constructor(tag, attrs = {}, children = []) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.id = attrs.id ?? "";
    this.text = attrs.text ?? "";
    this.children = children;
    this.parentElement = null;
    for (const c of children) c.parentElement = this;
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join(" ");
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return { width: 10, height: 10, top: 0 };
  }
  // Supports the selector forms used by the script: [attr*="x" i] lists.
  closest(selector) {
    const tests = [...selector.matchAll(/\[(\w+)\*="(\w+)" i\]/g)];
    for (let e = this; e; e = e.parentElement) {
      if (tests.some(([, a, v]) => (e.attrs[a] ?? "").toLowerCase().includes(v))) return e;
    }
    return null;
  }
  click() {
    this.clicked = true;
  }
}

// Returns whether the button was clicked in a body holding `tree(button)`.
function clicks(label, tree, bodyAttrs = {}) {
  const button = new El("button", { text: label });
  const body = new El("body", bodyAttrs, [tree(button)]);
  runInNewContext(expression, {
    document: { body, documentElement: null, querySelectorAll: () => [button] },
    window: { innerHeight: 800 },
    getComputedStyle: (e) => ({ position: e.attrs.position ?? "static" }),
  });
  return button.clicked === true;
}

const wrap =
  (attrs, ...extra) =>
  (button) =>
    new El("div", attrs, [...extra, button]);
const words = (text) => new El("p", { text });

test("H-15 a cookie banner is still accepted", () => {
  const banner = wrap(
    { class: "cookie-banner", position: "fixed" },
    words("We use cookies to improve your experience."),
  );
  assert.equal(clicks("Accept all", banner), true);
  const dialog = wrap({ id: "consent", role: "dialog" }, words("This site uses cookies."));
  assert.equal(clicks("OK", dialog), true);
});

test("H-15 unrelated confirmations are not clicked", () => {
  assert.equal(
    clicks("Yes", wrap({ role: "dialog" }, words("Delete your account?")), {
      class: "has-cookie-banner",
    }),
    false,
    "a marker on <body> must not make every button eligible",
  );
  assert.equal(
    clicks("Allow", wrap({ class: "privacy-settings" }, words("Share data and cookies"))),
    false,
    "a settings page is not a banner",
  );
  assert.equal(
    clicks("Allow", wrap({ class: "consent", role: "dialog" }, words("App wants your files"))),
    false,
    "a permission grant that never mentions cookies",
  );
});
