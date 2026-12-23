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

test("H-15 a cookie name on an outer wrapper does not make a dialog a banner", () => {
  for (const label of ["OK", "Yes", "Allow", "Continue"]) {
    const app = (button) =>
      new El("div", { id: "root", class: "app has-cookie-banner" }, [
        words("Manage cookies in the footer"),
        new El("div", { role: "dialog", position: "fixed" }, [
          words("Delete your account?"),
          button,
        ]),
      ]);
    assert.equal(clicks(label, app), false, label);
  }
  // Nor does a floating app shell around the unrelated dialog.
  const shell = (button) =>
    new El("div", { class: "has-cookie-banner", position: "fixed" }, [
      words("Manage cookies in the footer"),
      new El("div", { role: "dialog" }, [words("Delete your account?"), button]),
    ]);
  assert.equal(clicks("Yes", shell), false);
});

test("H-15 banners split across wrappers are still accepted", () => {
  const inOverlay = (button) =>
    new El("div", { position: "fixed" }, [
      new El("div", { id: "cookie-banner" }, [words("We use cookies"), button]),
    ]);
  assert.equal(clicks("Accept all", inOverlay), true);
  const actions = (button) =>
    new El("div", { class: "cookie-banner", position: "fixed" }, [
      words("We use cookies"),
      new El("div", { position: "sticky" }, [button]),
    ]);
  assert.equal(clicks("Accept all", actions), true);
});

const box =
  (attrs, ...kids) =>
  (button) =>
    new El("div", attrs, [...kids, button]);

test("X-H-2 an unrelated absolute popup inside a marked app shell is not clicked", () => {
  for (const label of ["OK", "Yes", "Allow", "Continue"]) {
    const popup = box({ position: "absolute" }, words("Delete your account?"));
    const nested = (button) =>
      new El("div", { position: "absolute" }, [
        words("Delete your account?"),
        new El("div", {}, [button]),
      ]);
    for (const [name, inner] of [
      ["popup", popup],
      ["nested", nested],
    ]) {
      const shell = (button) =>
        new El("div", { class: "app has-cookie-banner", position: "fixed" }, [
          words("Manage cookies in the footer"),
          inner(button),
        ]);
      assert.equal(clicks(label, shell), false, `${name} ${label}`);
    }
  }
});

test("X-H-2 banners with absolutely placed parts are still accepted", () => {
  const banner =
    (...inner) =>
    (button) =>
      new El("div", { class: "cookie-banner", position: "fixed" }, inner.at(-1)(button));
  const actions = (button) => [
    words("We use cookies"),
    new El("div", { position: "absolute" }, [
      new El("div", {}, [new El("a", { text: "Settings" }), button]),
    ]),
  ];
  assert.equal(clicks("Accept all", banner(actions)), true, "a row of controls");
  const body = (button) => [
    new El("div", { position: "absolute" }, [words("We use cookies"), button]),
  ];
  assert.equal(clicks("Accept all", banner(body)), true, "the banner text itself");
});

const shellAround =
  (...inner) =>
  (button) =>
    new El("div", { class: "app has-cookie-banner", position: "fixed" }, [
      words("Manage cookies in the footer"),
      inner[0](button),
    ]);

test("X-H-2 static, relative and sticky popups in a marked shell are not clicked", () => {
  for (const position of ["static", "relative", "sticky"]) {
    for (const label of ["OK", "Yes", "Allow", "Continue"]) {
      const popup = box({ position }, words("Delete your account?"));
      assert.equal(clicks(label, shellAround(popup)), false, `${position} ${label}`);
    }
  }
});
