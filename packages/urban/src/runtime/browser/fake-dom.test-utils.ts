// A small fake DOM for unit-testing the browser runtime's element-building code
// (the shared form-js renderer and the dataGrid engine-form path) under Node,
// without a real browser. Records every created node so a test can grab an input
// or button and fire its listeners. Kept intentionally minimal — it supports only
// the DOM surface those functions touch.

export class FakeElement {
  tagName: string;
  attributes: Record<string, string> = {};
  className = "";
  children: Array<FakeElement | { text: string }> = [];
  textContent = "";
  hidden = false;
  disabled = false;
  checked = false;
  type = "";
  name = "";
  id = "";
  listeners: Record<string, Array<(ev: unknown) => unknown>> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  /** The iframe's document (set by a test to model a same-origin embed). */
  contentDocument: unknown = null;
  contentWindow: unknown = null;
  private _value = "";

  // Model the one piece of native value sanitization the renderer depends on:
  // a datetime-local control rejects a value it cannot hold (e.g. a
  // timezone-bearing timestamp) by blanking it AT ASSIGNMENT time. Every other
  // input type stores the string verbatim.
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    const s = String(v);
    this._value =
      this.type === "datetime-local" && s !== "" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)
        ? ""
        : s;
  }

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
  }
  setAttribute(k: string, v: unknown): void {
    this.attributes[k] = String(v);
    if (k === "class") this.className = String(v);
    if (k === "hidden") this.hidden = true;
  }
  getAttribute(k: string): string | null {
    return k in this.attributes ? this.attributes[k] : null;
  }
  addEventListener(type: string, fn: (ev: unknown) => unknown): void {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => unknown): void {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  readonly classList = {
    contains: (c: string): boolean => this.className.split(/\s+/).includes(c),
    add: (c: string): void => {
      if (!this.classList.contains(c)) this.className = `${this.className} ${c}`.trim();
    },
    remove: (c: string): void => {
      this.className = this.className.split(/\s+/).filter((x) => x !== c).join(" ");
    },
    toggle: (c: string): boolean => {
      const on = !this.classList.contains(c);
      if (on) this.classList.add(c);
      else this.classList.remove(c);
      return on;
    },
  };
  /** Every descendant element, in document order. */
  descendants(): FakeElement[] {
    return this.children.flatMap((k) => (k instanceof FakeElement ? [k, ...k.descendants()] : []));
  }
  contains(node: unknown): boolean {
    return node === this || this.descendants().some((d) => d === node);
  }
  focus(): void {
    Reflect.set(document, "activeElement", this);
  }
  /** Total live listeners across every event type (a teardown-leak probe). */
  listenerCount(): number {
    return Object.values(this.listeners).reduce((n, l) => n + l.length, 0);
  }
  async fire(type: string, ev: unknown = { preventDefault() {}, stopPropagation() {} }): Promise<void> {
    for (const fn of this.listeners[type] || []) await fn(ev);
  }
  append(...kids: Array<FakeElement | { text: string } | string>): void {
    for (const kid of kids) {
      if (typeof kid === "string") {
        this.children.push({ text: kid });
        this.textContent += kid;
      } else if ("text" in kid) {
        this.children.push(kid);
        this.textContent += kid.text;
      } else {
        this.children.push(kid);
        this.textContent += kid.textContent || "";
      }
    }
  }
  appendChild(kid: FakeElement | { text: string }): void {
    this.append(kid);
  }
  replaceChildren(...kids: Array<FakeElement | { text: string } | string>): void {
    this.children = [];
    this.textContent = "";
    this.append(...kids);
  }
  get firstChild(): FakeElement | { text: string } | null {
    return this.children[0] ?? null;
  }
  querySelector(selector: string): FakeElement | null {
    const walk = (nodes: Array<FakeElement | { text: string }>): FakeElement | null => {
      for (const kid of nodes) {
        if (kid instanceof FakeElement) {
          if (fakeSelectorMatches(kid, selector)) return kid;
          const found = walk(kid.children);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.children);
  }
}

// Minimal CSS-selector matcher for the DOM surface the browser runtime touches
// (currently the radio group's `input:checked` lookup). Supports an optional tag
// name plus `:checked`; any other pseudo/selector deliberately fails to match so
// unsupported queries surface rather than silently returning a wrong node.
function fakeSelectorMatches(node: FakeElement, selector: string): boolean {
  const parts = selector.trim().split(":");
  const tag = parts[0];
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  for (const pseudo of parts.slice(1)) {
    if (pseudo === "checked") {
      if (!node.checked) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** Install a fake `document` on globalThis; returns a restore function. */
export function installFakeDom(created: FakeElement[]): () => void {
  const doc = {
    createElement: (tag: string) => {
      const n = new FakeElement(tag);
      created.push(n);
      return n;
    },
    createTextNode: (text: string) => ({ text: String(text) }),
    getElementById: () => null,
    dispatchEvent: () => true,
  };
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, "document");
  Reflect.set(globalThis, "document", doc);
  return () => {
    if (prior) Reflect.defineProperty(globalThis, "document", prior);
    else Reflect.deleteProperty(globalThis, "document");
  };
}
