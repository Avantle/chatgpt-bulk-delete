// Headless smoke test: executes content.js against a minimal DOM shim.
// Validates the bootstrap path (storage load + panel build) without runtime reference errors.
"use strict";

// Minimal shim just rich enough for the bootstrap and settings wiring.
class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this._text = "";
    this._html = "";
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
  }
  set textContent(v) { this._text = v; }
  get textContent() { return this._text; }
  set innerHTML(v) { this._html = v; }
  get innerHTML() { return this._html; }
  append(...els) { this.children.push(...els); }
  appendChild(el) { this.children.push(el); }
  prepend(el) { this.children.unshift(el); }
  addEventListener() {}
  setAttribute() {}
  // The panel is built with DOM APIs, so the shim needs real class-based lookup
  // across appended children.
  querySelector(sel) {
    if (sel.startsWith(".")) {
      const cls = sel.slice(1);
      const walk = (el) => {
        for (const c of el.children) {
          if (typeof c !== "object" || c === null) continue;
          if (c.className === cls) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    return null;
  }
}

global.document = {
  documentElement: new FakeEl("html"),
  body: new FakeEl("body"),
  createElement: (tag) => new FakeEl(tag),
  querySelector: () => null,
  querySelectorAll: () => [],
  contains: () => false,
};
global.window = { __proto__: null };
global.CSS = { escape: (s) => s };
global.browser = { storage: { local: { get: async () => ({}), set: async () => {} } } };
global.MutationObserver = class {
  observe() {}
};
global.requestAnimationFrame = (cb) => setTimeout(cb, 0);

// window/global isolation: content.js checks window.__cxtbdLoaded and uses window bare refs.
Object.defineProperty(global, "window", { value: global, writable: true });
global.addEventListener = () => {};

require("../content.js");

// Give the async bootstrap a tick to finish.
setTimeout(() => {
  console.log("bootstrap OK");
  // Independent sanity check of the id timestamp parser against a real recent id.
  const sec = parseInt("6b12647f", 16);
  const d = new Date(sec * 1000);
  console.log("id 6b12647f-... ->", d.toISOString());
  if (d.getUTCFullYear() !== 2026) {
    console.error("uuid7 parse out of expected range");
    process.exit(1);
  }
}, 50);
