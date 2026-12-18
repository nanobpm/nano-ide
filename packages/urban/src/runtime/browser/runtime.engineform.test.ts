// Unit tests for buildEngineForm (#457) — the dataGrid detail's ENGINE-declared
// form path. Where buildDetailForm renders a page-authored `detail.form`, this
// resolves the row's engine `formKey` via the shared `/app/actions/form` gate and
// renders the AUTHORITATIVE deployed form-js schema with the shared renderer
// (globalThis.NanoFormJs), completing the row's user task via
// `/app/actions/complete`. A row with no formKey degrades to a bare completion,
// matching the taskInbox no-form fallback.

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildEngineForm } from "./runtime.browser.js";
// Importing the shared renderer registers globalThis.NanoFormJs, which
// buildEngineForm reads lazily when it renders a resolved schema.
import "./formjs.browser.js";
import { type FakeElement, installFakeDom } from "./fake-dom.test-utils.ts";

interface FetchCall {
  url: string;
  method: string;
  // Parsed request JSON body (or undefined), typed loosely so a test can assert on
  // arbitrary shapes without ceremony — mirrors the runtime's JSDoc `any` payloads.
  body?: any;
}

/** Install a fake `fetch` that resolves each request from a route→response map. */
function installFakeFetch(
  handler: (url: string, opts: { method?: string; body?: string }) => { status?: number; json?: unknown },
  calls: FetchCall[],
): () => void {
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, "fetch");
  const fake = (input: string | URL, opts: { method?: string; body?: string } = {}) => {
    const url = String(input);
    calls.push({ url, method: opts.method ?? "GET", body: opts.body ? JSON.parse(opts.body) : undefined });
    const res = handler(url, opts);
    const status = res.status ?? 200;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () =>
        res.json === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(res.json),
      text: () => Promise.resolve(res.json === undefined ? "" : JSON.stringify(res.json)),
    });
  };
  Reflect.set(globalThis, "fetch", fake);
  return () => {
    if (prior) Reflect.defineProperty(globalThis, "fetch", prior);
    else Reflect.deleteProperty(globalThis, "fetch");
  };
}

const CFG = { formKeyField: "form_key", userTaskKeyField: "user_task_key" };

test("buildEngineForm renders nothing when the row has no user-task key", (t) => {
  const created: FakeElement[] = [];
  t.after(installFakeDom(created));
  assert.equal(buildEngineForm(CFG, { form_key: "f1" }, () => {}), null);
  assert.equal(buildEngineForm(null, { user_task_key: "u1" }, () => {}), null);
});

test("buildEngineForm resolves the row's formKey and completes with the entered variables", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return { status: 200, json: { schema: { components: [{ type: "textfield", key: "note" }] } } };
      }
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  let refreshed = false;
  const box = buildEngineForm(CFG, { form_key: "form-9", user_task_key: "ut-9" }, () => {
    refreshed = true;
  });
  assert.ok(box);
  // Let the form fetch + render settle.
  await new Promise((r) => setTimeout(r, 0));
  const formReq = calls.find((c) => c.url.includes("/app/actions/form"));
  assert.ok(formReq, "the row's formKey is resolved via the shared gate");
  assert.match(formReq!.url, /formKey=form-9/);
  // The shared renderer built the field; fill it and submit.
  const input = created.find((n) => n.tagName === "INPUT");
  assert.ok(input, "the deployed form-js schema was rendered by the shared renderer");
  input!.value = "done";
  const form = created.find((n) => n.tagName === "FORM");
  assert.ok(form, "the deployed schema rendered a form element to submit");
  await form!.fire("submit");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/actions/complete"));
  assert.ok(completeReq, "submitting completes the user task");
  assert.equal(completeReq!.method, "POST");
  assert.deepEqual(completeReq!.body, { userTaskKey: "ut-9", variables: { note: "done" } });
  assert.equal(refreshed, true, "a successful completion invokes onSuccess (grid re-poll)");
});

test("buildEngineForm surfaces a completion failure in the rendered-form path", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return { status: 200, json: { schema: { components: [{ type: "textfield", key: "note" }] } } };
      }
      return { status: 500 }; // completion fails
    }, calls),
  );
  const box = buildEngineForm(CFG, { form_key: "form-e", user_task_key: "ut-e" }, () => {});
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const form = created.find((n) => n.tagName === "FORM");
  assert.ok(form, "the deployed schema was rendered");
  await form!.fire("submit");
  await new Promise((r) => setTimeout(r, 0));
  const msg = created.find((n) => n.className.includes("njf-msg") && n.className.includes("err"));
  assert.ok(msg, "a failed completion is surfaced to the operator (not silent)");
  assert.notEqual(msg!.textContent, "", "the error message element has text");
  const submit = created.find((n) => n.tagName === "BUTTON" && n.type === "submit");
  assert.ok(submit, "the completion path rendered a submit button");
  assert.equal(submit!.disabled, false, "the submit button is re-enabled so the operator can retry");
});

test("buildEngineForm degrades to bare completion when the row has no formKey", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(installFakeFetch(() => ({ status: 200, json: { ok: true } }), calls));
  const box = buildEngineForm(CFG, { user_task_key: "ut-2" }, () => {});
  assert.ok(box);
  // No form fetch — a bare "Complete" button is shown directly.
  assert.equal(calls.length, 0, "no formKey ⇒ no form resolution request");
  const button = created.find((n) => n.tagName === "BUTTON");
  assert.ok(button);
  assert.equal(button!.textContent, "Complete");
  await button!.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/actions/complete"));
  assert.ok(completeReq, "the bare button completes the task");
  assert.equal(completeReq!.body.userTaskKey, "ut-2");
  assert.deepEqual(completeReq!.body.variables, {}, "bare completion sends empty variables");
});

test("buildEngineForm degrades to bare completion when the formKey resolves to no form (204)", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) return { status: 204 }; // no body
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  const box = buildEngineForm(CFG, { form_key: "missing", user_task_key: "ut-3" }, () => {});
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c.url.includes("/app/actions/form")), "an unresolved formKey still hits the gate");
  const button = created.find((n) => n.tagName === "BUTTON" && n.textContent === "Complete");
  assert.ok(button, "a 204 (no form) falls back to the bare completion button");
});

test("buildEngineForm routes the rendered-form completion through a configured completePath", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return { status: 200, json: { schema: { components: [{ type: "textfield", key: "note" }] } } };
      }
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  const box = buildEngineForm(
    { ...CFG, completePath: "/app/api/actions/complete-user-task" },
    { form_key: "form-c", user_task_key: "ut-c" },
    () => {},
  );
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const input = created.find((n) => n.tagName === "INPUT");
  assert.ok(input, "the deployed form-js schema was rendered by the shared renderer");
  input!.value = "done";
  const form = created.find((n) => n.tagName === "FORM");
  assert.ok(form, "the deployed schema rendered a form element to submit");
  await form!.fire("submit");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/api/actions/complete-user-task"));
  assert.ok(completeReq, "completion POSTs to the configured completePath, not the generic seam");
  assert.equal(completeReq!.method, "POST");
  assert.deepEqual(completeReq!.body, { userTaskKey: "ut-c", variables: { note: "done" } });
  assert.equal(
    calls.some((c) => c.url.includes("/app/actions/complete")),
    false,
    "the generic seam is not called when completePath is set",
  );
});

test("buildEngineForm routes the bare completion through a configured completePath", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(installFakeFetch(() => ({ status: 200, json: { ok: true } }), calls));
  const box = buildEngineForm(
    { ...CFG, completePath: "/app/custom-complete" },
    { user_task_key: "ut-b" },
    () => {},
  );
  assert.ok(box);
  const button = created.find((n) => n.tagName === "BUTTON");
  assert.ok(button, "the bare completion path rendered a Complete button");
  await button!.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/custom-complete"));
  assert.ok(completeReq, "the bare button completes via the configured completePath");
  assert.equal(completeReq!.body.userTaskKey, "ut-b");
  assert.deepEqual(completeReq!.body.variables, {}, "bare completion sends empty variables");
  assert.equal(
    calls.some((c) => c.url.includes("/app/actions/complete")),
    false,
    "the generic seam is not called when completePath is set",
  );
});

test("buildEngineForm falls back to the generic seam when completePath is empty/absent", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(installFakeFetch(() => ({ status: 200, json: { ok: true } }), calls));
  // An empty-string completePath is treated as absent (default seam preserved).
  const box = buildEngineForm({ ...CFG, completePath: "" }, { user_task_key: "ut-d" }, () => {});
  assert.ok(box);
  const button = created.find((n) => n.tagName === "BUTTON");
  assert.ok(button, "the bare completion path rendered a Complete button");
  await button!.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/actions/complete"));
  assert.ok(completeReq, "an empty completePath still targets the default /app/actions/complete seam");
  assert.equal(completeReq!.body.userTaskKey, "ut-d");
});

test("buildEngineForm treats a whitespace-only completePath as absent", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(installFakeFetch(() => ({ status: 200, json: { ok: true } }), calls));
  // A whitespace-only completePath is normalized away so it never becomes an
  // unintended relative fetch target — the default seam is preserved.
  const box = buildEngineForm({ ...CFG, completePath: "   " }, { user_task_key: "ut-e" }, () => {});
  assert.ok(box);
  const button = created.find((n) => n.tagName === "BUTTON");
  assert.ok(button, "the bare completion path rendered a Complete button");
  await button!.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  const completeReq = calls.find((c) => c.url.includes("/app/actions/complete"));
  assert.ok(completeReq, "a whitespace-only completePath still targets the default /app/actions/complete seam");
  assert.equal(completeReq!.body.userTaskKey, "ut-e");
});

test("buildEngineForm loads the row's task variables and renders {{title}} + an =img1 image with them (#603)", async (t) => {
  // The acceptance scenario end to end through the pages drawer: a task whose
  // variables include `title` and `img1`, with a form using {{title}} and an
  // image with source "=img1", renders both — and prefills the keyed input.
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return {
          status: 200,
          json: {
            schema: {
              components: [
                { type: "text", text: "Reviewing {{title}}" },
                { type: "image", source: "=img1", alt: "Proposed thumbnail" },
                { type: "textfield", key: "title" },
              ],
            },
          },
        };
      }
      if (url.includes("/app/actions/variables")) {
        return { status: 200, json: { title: "Draft v2", img1: "https://cdn.example.com/t1.png" } };
      }
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  const box = buildEngineForm(
    CFG,
    { form_key: "form-v", user_task_key: "ut-v", process_instance_key: "pi-v" },
    () => {},
  );
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const varsReq = calls.find((c) => c.url.includes("/app/actions/variables"));
  assert.ok(varsReq, "the row's variables are fetched alongside the form");
  assert.match(varsReq!.url, /processInstanceKey=pi-v/, "fetched by the row's process-instance key");
  assert.match(varsReq!.url, /userTaskKey=ut-v/, "scoped to the row's own user task (#704)");
  const p = created.find((n) => n.tagName === "P" && n.className.includes("njf-text") && n.textContent.includes("Reviewing"));
  assert.ok(p, "the text component rendered");
  assert.equal(p!.textContent, "Reviewing Draft v2", "{{title}} templated from the task's variables");
  const img = created.find((n) => n.tagName === "IMG");
  assert.ok(img, "the image component rendered");
  assert.equal(img!.getAttribute("src"), "https://cdn.example.com/t1.png", "=img1 resolved from the task's variables");
  assert.equal(img!.getAttribute("alt"), "Proposed thumbnail");
  const input = created.find((n) => n.tagName === "INPUT");
  assert.equal(input!.value, "Draft v2", "the keyed input is prefilled from the same context");
});

test("buildEngineForm rebases a root-relative image source through the pages resolver — revalidated, fail-closed off http(s)", async (t) => {
  // Behind the console proxy the app is mounted at /console/app-view/<name>/, so a
  // form image source of /app/thumb.png is rebased through the same mount-aware
  // resolver apiUrl uses — otherwise the <img> requests the console's
  // /app/thumb.png and app-served thumbnails 404. The renderer REVALIDATES the
  // resolver's output (round 5): it must come back an http(s)/protocol-relative
  // URL or a same-origin path. Under this Node runner the module base is file://,
  // so apiUrl's rebase yields file://… — refused (fail closed: a non-http(s)
  // origin is not a fetchable image). In a browser the same code yields
  // https://… and renders (the http(s) pass side is pinned in
  // formjs.browser.test.ts with an https-mount resolver).
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return {
          status: 200,
          json: {
            schema: {
              components: [
                { type: "image", source: "/app/thumb.png", alt: "literal" },
                { type: "image", source: "=img1", alt: "from variable" },
              ],
            },
          },
        };
      }
      if (url.includes("/app/actions/variables")) {
        return { status: 200, json: { img1: "/app/var-thumb.png" } };
      }
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  const box = buildEngineForm(
    CFG,
    { form_key: "form-v", user_task_key: "ut-v", process_instance_key: "pi-v" },
    () => {},
  );
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const srcs = created.filter((n) => n.tagName === "IMG").map((n) => n.getAttribute("src"));
  assert.equal(srcs.length, 0, "file://-rebased sources are refused under Node; https:// ones render in a browser");
  for (const src of srcs) {
    assert.ok(!src!.startsWith("/app/"), "never the root-relative form that would hit the console's /app/");
  }
});

test("buildEngineForm still renders the form when the variables fetch fails (#603 degradation)", async (t) => {
  const created: FakeElement[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return { status: 200, json: { schema: { components: [{ type: "textfield", key: "note" }] } } };
      }
      return { status: 500 }; // variables fetch fails
    }, []),
  );
  const box = buildEngineForm(CFG, { form_key: "form-x", user_task_key: "ut-x", process_instance_key: "pi-x" }, () => {});
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const form = created.find((n) => n.tagName === "FORM");
  assert.ok(form, "a variables-fetch failure does not block the form");
  const input = created.find((n) => n.tagName === "INPUT");
  assert.equal(input!.value, "", "no context → no prefill");
});

test("buildEngineForm honours a camelCase processInstanceKey column and a custom processInstanceKeyField", async (t) => {
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return { status: 200, json: { schema: { components: [] } } };
      }
      return { status: 200, json: {} };
    }, calls),
  );
  buildEngineForm(CFG, { form_key: "f", user_task_key: "u", processInstanceKey: "pi-camel" }, () => {});
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    calls.some((c) => c.url.includes("processInstanceKey=pi-camel")),
    "a camelCase processInstanceKey column is picked up when process_instance_key is absent",
  );
  calls.length = 0;
  buildEngineForm(
    { ...CFG, processInstanceKeyField: "pi" },
    { form_key: "f", user_task_key: "u", pi: "pi-custom" },
    () => {},
  );
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    calls.some((c) => c.url.includes("processInstanceKey=pi-custom")),
    "cfg.processInstanceKeyField names a custom column",
  );
});

// ── PR #604 round 5: the pages resolver (apiUrl) cannot launder a forbidden scheme ──

test("buildEngineForm rejects a root-prefixed forbidden-scheme image source through the pages resolver", async (t) => {
  // apiUrl strips the leading slash before `new URL(u.slice(1), APP_BASE)`, so a
  // source of "/javascript:alert(1)" — accepted by the allowlist as an
  // app-relative path — resolves to the forbidden-scheme URL
  // "javascript:alert(1)". The renderer must revalidate the RESOLVED URL: no
  // <img> with a non-http(s)/data-image src may be set, for a literal source or
  // a variable-backed one.
  const created: FakeElement[] = [];
  const calls: FetchCall[] = [];
  t.after(installFakeDom(created));
  t.after(
    installFakeFetch((url) => {
      if (url.includes("/app/actions/form")) {
        return {
          status: 200,
          json: {
            schema: {
              components: [
                { type: "image", source: "/javascript:alert(1)", alt: "literal" },
                { type: "image", source: "=evil", alt: "from variable" },
                { type: "image", source: "/app/legit.png", alt: "legit" },
              ],
            },
          },
        };
      }
      if (url.includes("/app/actions/variables")) {
        return { status: 200, json: { evil: "/data:text/html;base64,PGI+" } };
      }
      return { status: 200, json: { ok: true } };
    }, calls),
  );
  const box = buildEngineForm(
    CFG,
    { form_key: "form-v", user_task_key: "ut-v", process_instance_key: "pi-v" },
    () => {},
  );
  assert.ok(box);
  await new Promise((r) => setTimeout(r, 0));
  const srcs = created.filter((n) => n.tagName === "IMG").map((n) => n.getAttribute("src"));
  // Under this Node runner apiUrl's rebase lands on file://, so the renderer's
  // fail-closed revalidation refuses even the legitimate source — in a browser
  // the same resolver yields https:// and the legitimate image renders (the
  // pass side is pinned in formjs.browser.test.ts with an https-mount resolver).
  // The security property this test pins: no laundered forbidden-scheme src.
  assert.equal(srcs.length, 0, "no laundered (or file://-rebased) source rendered");
  for (const src of srcs) {
    assert.ok(!/^(javascript|data|vbscript):/i.test(src!), "no forbidden-scheme src was set");
  }
});
