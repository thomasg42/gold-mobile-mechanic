/**
 * The phone puts the app away and brings it back (Thomas, 2026-12-23: "the
 * biggest thing is making sure that the mobile device is smooth, everything
 * stays the same"). iOS throws a backgrounded page away for the camera, a
 * call or a locked phone, and a home-screen app then starts over at its first
 * page. These tests leave the app the way iOS does (visibilitychange to
 * hidden or pagehide, then a fresh boot on a copy of the same storage) and
 * check that it comes back on the same job, tab, scroll and half-typed boxes;
 * that a weak signal never blanks the screen or stalls + New job; and that a
 * cloud copy arriving late neither wipes what he typed nor gets overwritten by
 * an old screen. Harness copied from tap-through-phone.test.mjs. Needs
 * `linkedom`. TEST_DOCS=<folder> runs it against another copy (used to prove
 * it fails).
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DOCS = (process.env.TEST_DOCS || fileURLToPath(new URL("../docs/", import.meta.url))).replace(/\/$/, "");
let parseHTML;
try {
  ({ parseHTML } = await import("linkedom"));
} catch {
  parseHTML = null;
}
const needsDom = { skip: parseHTML ? false : "linkedom is not installed" };

const LEDGER = "gold-mobile-mechanic-phone-v1";
const SETTINGS_KEY = "gold-mobile-mechanic-shop-settings-v1";
const SCREEN = "gold-mobile-mechanic-screen-v1";
const SETTINGS = {
  rates: [{ id: "shop", name: "Shop rate", cents: 12000 }, { id: "fleet", name: "Fleet", cents: 9500 }],
  defaultRateId: "shop", laborPct: 25, partsMarkupPct: 30, finePrint: ""
};
const JOB = {
  id: "GMM-0007",
  customerName: "Jon Macray",
  customerPhone: "406 555 0101",
  customerEmail: "",
  vehicleYear: "2014",
  vehicleMake: "Chevrolet",
  vehicleModel: "Cruze",
  vehiclePlate: "",
  laborRateCents: 12000,
  jobType: "repair",
  status: "draft",
  materials: [],
  receipts: [],
  timeEntries: [],
  eventHistory: [],
  agreedWork: "Oil filter housing",
  suggestions: "",
  createdAt: "2026-08-25T14:00:00.000Z",
  updatedAt: "2026-08-25T14:00:00.000Z"
};
const ESTIMATE = {
  status: "draft", notes: "", taxRatePct: 0, shopSuppliesPct: 0, depositCents: 0,
  createdAt: "2026-08-25T14:00:00.000Z", updatedAt: "2026-08-25T14:00:00.000Z",
  lines: [
    { id: "l1", kind: "labor", description: "Oil filter housing gasket", quantity: 3.1, unitCents: 12000, bookHours: 2.5, rateFromJob: true, decision: "pending" },
    { id: "l3", kind: "part", description: "Oil filter housing", quantity: 1, unitCents: 18200, costCents: 14000, decision: "pending" }
  ]
};

/** A cloud answer that waits until the test lets it through: a weak signal. */
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

function boot({ store, cloud, calls, hold, hash }) {
  const { window: dom } = parseHTML(readFileSync(`${DOCS}/index.html`, "utf8"));
  const doc = dom.document;

  const form = doc.getElementById("jobForm");
  Object.getPrototypeOf(form).reset = function reset() {
    this.querySelectorAll("input, textarea, select").forEach((el) => { el.value = ""; });
  };
  for (const dialog of doc.querySelectorAll("dialog")) {
    dialog.showModal = function showModal() { this.setAttribute("open", ""); this.open = true; };
    dialog.close = function close() { this.removeAttribute("open"); this.open = false; };
  }
  class ShimFormData {
    constructor(source) {
      this.values = new Map();
      if (source) {
        source.querySelectorAll("input, textarea, select").forEach((el) => {
          const name = el.getAttribute("name");
          if (name && !this.values.has(name)) this.values.set(name, el.value ?? "");
        });
      }
    }
    get(key) { return this.values.has(key) ? this.values.get(key) : null; }
    set(key, value) { this.values.set(key, value); }
  }

  const context = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval, queueMicrotask,
    crypto: { randomUUID: () => `id-${Math.random().toString(36).slice(2, 12)}`, getRandomValues: (a) => { for (let i = 0; i < a.length; i += 1) a[i] = Math.floor(Math.random() * 256); return a; } },
    btoa: globalThis.btoa, prompt: () => "", structuredClone: globalThis.structuredClone,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    indexedDB: { open: () => ({ set onerror(_f) {}, set onsuccess(_f) {}, set onupgradeneeded(_f) {} }) },
    navigator: { onLine: true },
    Headers: globalThis.Headers, Request: globalThis.Request, Response: globalThis.Response,
    Blob: globalThis.Blob, FormData: ShimFormData, URL: globalThis.URL,
    Event: dom.Event, CustomEvent: dom.CustomEvent, Image: class {},
    document: doc, confirm: () => true, alert: () => {},
    fetch: async (url, options = {}) => {
      const address = String(url);
      const method = options.method || "GET";
      calls.push({ url: address, method, body: options.body });
      if (address.endsWith("/api/jobs") && method === "GET") {
        if (hold) await hold.promise;
        return new Response(JSON.stringify({ jobs: [...cloud.values()] }), { status: 200 });
      }
      if (/\/api\/jobs\/[^/]+$/.test(address) && method === "PUT") {
        const job = JSON.parse(options.body);
        cloud.set(job.id, job);
        return new Response(JSON.stringify({ job }), { status: 200 });
      }
      return new Response(JSON.stringify({ recorded: true }), { status: 200 });
    }
  };
  context.window = context;
  context.self = context;
  context.location = { hash, origin: "https://thomasg42.github.io", pathname: "/gmm/index.html" };
  context.history = { scrollRestoration: "auto" };
  context.listeners = [];
  context.addEventListener = (type, fn) => context.listeners.push([type, fn]);
  context.scrollY = 0;
  context.scrolls = [];
  context.scrollTo = (a, b) => context.scrolls.push(typeof a === "object" ? a.top : b);
  context.matchMedia = () => ({ matches: false, addEventListener() {} });
  context.visibility = "visible";
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => context.visibility });

  vm.createContext(context);
  for (const file of ["brand.js", "sync-auth.js", "vendor/qrcode/qrcode.js", "shop-extras.js", "job-flow.js", "app.js"]) {
    vm.runInContext(readFileSync(`${DOCS}/${file}`, "utf8"), context, { filename: file });
  }
  return { dom, context };
}

const settle = async (until, label = "the app") => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    await new Promise((r) => setTimeout(r, 5));
    if (until()) return;
  }
  throw new Error(`timed out waiting for ${label}`);
};
const quiet = () => new Promise((r) => setTimeout(r, 60));

function phone({ seed = {}, hash = "#job/GMM-0007", store, cloud = new Map(), hold = null } = {}) {
  const ledger = { version: 1, jobs: [{ ...structuredClone(JOB), ...seed }] };
  const storage = store || new Map([["gmm-sync-token", "test-device.signature"], [LEDGER, JSON.stringify(ledger)], [SETTINGS_KEY, JSON.stringify(SETTINGS)]]);
  const calls = [];
  const { dom, context } = boot({ store: storage, cloud, calls, hold, hash });
  const doc = dom.document;
  return {
    dom, context, doc, store: storage, calls, cloud,
    state: (id = "GMM-0007") => JSON.parse(storage.get(LEDGER)).jobs.find((job) => job.id === id),
    bodies: () => calls.filter((call) => call.method === "PUT" && call.body).map((call) => JSON.parse(call.body)),
    click: (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true })),
    type: (el, value) => { el.value = value; el.dispatchEvent(new dom.Event("input", { bubbles: true })); },
    panel: (key) => doc.querySelector(`.wo-tab[data-tab="${key}"] .wo-tab-panel`),
    synced: () => doc.getElementById("syncDot")?.dataset.sync === "synced",
    // iOS takes the app off the screen: camera, a phone call, the phone locked.
    away: () => { context.visibility = "hidden"; doc.dispatchEvent(new dom.Event("visibilitychange")); },
    fire: (type, event = {}) => { for (const [name, fn] of context.listeners) if (name === type) fn(event); }
  };
}

test("put away mid-job: what he typed is saved, and the app opens again on the same job, tab, scroll and half-typed boxes", needsDom, async () => {
  const first = phone({ seed: { estimate: structuredClone(ESTIMATE) } });
  let { doc } = first;
  await settle(() => doc.querySelector("#estimateCard .estimate-extras"), "the work order");
  await quiet();
  // The fees panel opened and a reminder half typed in the document tab...
  const extras = doc.querySelector("#estimateCard .estimate-extras");
  extras.setAttribute("open", "");
  extras.dispatchEvent(new first.dom.Event("toggle"));
  first.type(doc.getElementById("reminderLabelInput"), "Coolant in 30k");
  // ...then the parts tab opened, a part typed, and the page scrolled down.
  first.click(doc.querySelector('[data-tab-toggle="parts"]'));
  await quiet();
  first.type(doc.querySelector('[name="jobMaterialDescription"]'), "Shop rags");
  first.context.scrollY = 640;

  first.away();
  await quiet();
  assert.deepEqual(first.state().materials.map((item) => item.description), ["Shop rags"],
    "the part he typed is in the ledger the moment the app leaves the screen, no Save, no scroll, no tap elsewhere");
  assert.ok(first.store.has(SCREEN), "the screen he left is written down");

  // iOS threw the page away. A home-screen app starts over at its first page,
  // so there is no #job in the address to bring the job back.
  const second = phone({ store: new Map(first.store), hash: "" });
  doc = second.doc;
  await settle(() => doc.querySelector('.wo-tab[data-tab="parts"]'), "the same job, opened again");
  await quiet();
  assert.equal(second.context.location.hash, "job/GMM-0007", "the same job");
  assert.equal(second.panel("parts").hidden, false, "the parts tab is open again");
  assert.deepEqual([...doc.querySelectorAll(".wo-tab")].filter((tab) => !tab.querySelector(".wo-tab-panel").hidden).map((tab) => tab.dataset.tab), ["parts"], "and only that one");
  assert.equal(doc.querySelector('[name="jobMaterialDescription"]').value, "Shop rags");
  assert.equal(doc.getElementById("reminderLabelInput").value, "Coolant in 30k", "the half-typed reminder is kept");
  assert.ok(doc.querySelector("#estimateCard .estimate-extras").hasAttribute("open"), "the fees panel he opened is still open");
  assert.equal(second.context.scrolls.at(-1), 640, "scrolled back to where he was");
  assert.equal(second.context.history.scrollRestoration, "manual", "the app puts the scroll back, so the browser does not fight it");
});

test("put away while taking a payment on a filed invoice: the half-typed amount and note come back, and nothing is recorded until he taps it", needsDom, async () => {
  const filed = {
    status: "invoiced",
    endedAt: "2026-08-25T15:01:00.000Z",
    timeEntries: [{ id: "t1", kind: "work", startedAt: "2026-08-25T14:00:00.000Z", endedAt: "2026-08-25T15:00:00.000Z" }],
    invoice: {
      invoiceNumber: "GMM-INV-0007", createdAt: "2026-08-25T15:01:00.000Z", workSeconds: 3600,
      timedLaborCents: 12000, baseLaborCents: 12000, laborAdjustmentCents: 0, laborCents: 12000, materialsCents: 0,
      quotedCents: 0, quotedLines: [], flatLabor: false, shopSuppliesCents: 0, discountCents: 0, taxCents: 0,
      totalCents: 12000, depositCents: 0, balanceDueCents: 12000
    }
  };
  const first = phone({ seed: filed });
  let { doc } = first;
  await settle(() => doc.getElementById("paymentNoteInput"), "the payment box on the filed invoice");
  await quiet();
  first.type(doc.getElementById("paymentAmountInput"), "120.00");
  first.type(doc.getElementById("paymentNoteInput"), "Check 1042");
  first.away();
  await quiet();

  // This time Safari reloaded the tab, so the address still names the job.
  const second = phone({ store: new Map(first.store), hash: "#job/GMM-0007" });
  doc = second.doc;
  await settle(() => doc.getElementById("paymentNoteInput"), "the payment box, after the reload");
  await quiet();
  assert.equal(doc.getElementById("paymentAmountInput").value, "120.00", "the amount he was typing");
  assert.equal(doc.getElementById("paymentNoteInput").value, "Check 1042", "and the check number");
  assert.equal((second.state().payments || []).length, 0, "a half-typed payment is never recorded on its own");
});

test("a weak signal never blanks the screen: the job opens from the phone's copy at once, and what he types before the cloud answers is kept", needsDom, async () => {
  const hold = gate();
  const cloud = new Map([["GMM-0007", { ...structuredClone(JOB), estimate: { ...structuredClone(ESTIMATE), notes: "Changed on the other phone" }, updatedAt: "2026-08-25T15:00:00.000Z" }]]);
  const p = phone({ seed: { estimate: structuredClone(ESTIMATE) }, cloud, hold });
  const { doc } = p;
  await settle(() => doc.getElementById("estimateCard"), "the job, before the cloud answers");
  assert.equal(p.calls.filter((call) => call.method === "GET" && call.url.endsWith("/api/jobs")).length, 1, "the cloud was asked and has not answered yet");
  p.type(doc.getElementById("estimateNotesInput"), "Typed while the signal was slow");

  hold.open();
  await settle(p.synced, "the cloud sync");
  await quiet();
  assert.equal(doc.getElementById("estimateNotesInput").value, "Typed while the signal was slow", "his typing is still in the box");
  assert.equal(p.state().estimate.notes, "Typed while the signal was slow", "and in the ledger");
  assert.equal(p.cloud.get("GMM-0007").estimate.notes, "Typed while the signal was slow", "and sent up, like any change made without signal");
});

test("a newer cloud copy arriving late redraws the open job, and a scroll afterwards never writes the old screen back over it", needsDom, async () => {
  const hold = gate();
  const newer = {
    ...structuredClone(JOB),
    agreedWork: "Oil filter housing and coolant flush",
    estimate: { ...structuredClone(ESTIMATE), notes: "Changed on the other phone" },
    updatedAt: "2026-08-25T15:00:00.000Z"
  };
  const p = phone({ seed: { estimate: structuredClone(ESTIMATE) }, cloud: new Map([["GMM-0007", newer]]), hold });
  const { doc } = p;
  await settle(() => doc.getElementById("estimateCard"), "the job, before the cloud answers");
  await quiet();

  hold.open();
  await settle(p.synced, "the cloud sync");
  await settle(() => doc.getElementById("estimateNotesInput")?.value === "Changed on the other phone", "the open job redrawn from the newer copy");
  // He scrolls. The autosave compares the boxes on screen with the record.
  p.fire("scroll");
  await new Promise((r) => setTimeout(r, 320));
  doc.getElementById("estimateNotesInput").dispatchEvent(new p.dom.Event("focusout", { bubbles: true }));
  await quiet();
  assert.equal(p.state().estimate.notes, "Changed on the other phone", "the other phone's note is kept");
  assert.equal(p.state().agreedWork, "Oil filter housing and coolant flush", "and its work description");
  assert.ok(!p.bodies().some((job) => job.estimate?.notes === "" || job.agreedWork === "Oil filter housing"),
    "the old screen is never sent up over the newer copy");
});

test("typing counts only until the next redraw: a later sync never saves an untouched page over a third change from another phone", needsDom, async () => {
  const tidy = { ...structuredClone(ESTIMATE), pricing: { laborPct: 25, partsMarkupPct: 30 } };
  tidy.lines[0].adjustHours = 0;
  const p = phone({ seed: { estimate: structuredClone(tidy) }, cloud: new Map() });
  const { doc } = p;
  await settle(() => doc.getElementById("estimateCard") && p.synced(), "the job, synced");
  // He types a note and it autosaves.
  p.type(doc.getElementById("estimateNotesInput"), "First note");
  p.fire("scroll");
  await settle(() => p.state().estimate.notes === "First note" && p.synced(), "his note, saved and sent");
  await quiet();

  // Another phone saves the job. Its copy carries no pricing snapshot, so
  // reading this page back after the redraw would tidy a part price.
  const other = (agreedWork) => ({
    ...structuredClone(JOB), agreedWork,
    estimate: { ...structuredClone(ESTIMATE), notes: "First note" },
    updatedAt: new Date(Date.now() + 1000).toISOString()
  });
  p.cloud.set("GMM-0007", other("Second phone change"));
  p.fire("online");
  await settle(() => doc.getElementById("agreedWorkInput")?.value === "Second phone change", "the second change, drawn");
  await settle(p.synced, "the second sync");
  await quiet();
  const sentBefore = p.bodies().length;

  // A third change from the other phone. He has typed nothing since the redraw.
  p.cloud.set("GMM-0007", other("Third change"));
  p.fire("online");
  await settle(p.synced, "the third sync");
  await quiet();
  assert.equal(doc.getElementById("agreedWorkInput").value, "Third change", "the third change is on screen");
  assert.equal(p.state().agreedWork, "Third change", "and in the ledger");
  assert.equal(p.bodies().length, sentBefore, "nothing from this untouched page was sent over it");
});

test("+ New job opens at once on a weak signal; the job list is there before the cloud answers", needsDom, async () => {
  const hold = gate();
  const p = phone({ hash: "", hold });
  const { doc } = p;
  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the job list, before the cloud answers");
  p.click(doc.getElementById("newJobButton"));
  await settle(() => doc.getElementById("jobDialog").open, "the New Job form, without waiting for signal");
  hold.open();
  await settle(p.synced, "the cloud sync");
  assert.ok(doc.getElementById("jobDialog").open, "the form stays open when the cloud answers");
});

test("put away in the middle of + New job: the form opens again on the same step with everything typed", needsDom, async () => {
  const first = phone({ hash: "" });
  let { doc } = first;
  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the board");
  await quiet();
  first.click(doc.getElementById("newJobButton"));
  await settle(() => doc.getElementById("jobDialog").open, "the wizard");
  const form = doc.getElementById("jobForm");
  const field = (name) => form.querySelector(`[name="${name}"]`);
  const changeCar = doc.getElementById("changeCarButton");
  if (changeCar && !doc.getElementById("pickedCar").classList.contains("hidden")) first.click(changeCar);
  first.type(doc.getElementById("customerFirst"), "Dana");
  first.type(doc.getElementById("customerLast"), "Reyes");
  first.type(field("vehicleMake"), "Toyota");
  first.type(field("vehicleModel"), "Tacoma");
  first.click(form.querySelector('[data-wizard-go="2"]'));
  await quiet();
  first.click(form.querySelector('[data-job-type="repair"]'));
  await quiet();
  // Typed a moment ago: the form's own half-second autosave has not run yet.
  first.type(field("agreedWork"), "Front brakes");
  first.fire("pagehide", { persisted: false });

  const second = phone({ store: new Map(first.store), hash: "" });
  doc = second.doc;
  await settle(() => doc.getElementById("jobDialog").open, "the New Job form, opened again");
  const again = doc.getElementById("jobForm");
  assert.equal(again.dataset.step, "3", "on step 3, where he was");
  assert.ok(again.querySelector('.wizard-step[data-step="3"]').classList.contains("is-current"), "step 3 is the one showing");
  assert.equal(again.querySelector('[name="agreedWork"]').value, "Front brakes", "the work he had just typed");
  assert.equal(again.querySelector('[name="jobType"]').value, "repair");
  assert.equal(doc.getElementById("customerFirst").value, "Dana", "step 1 is kept too");
  assert.equal(again.querySelector('[name="vehicleModel"]').value, "Tacoma");
});

test("a phone with nothing saved yet (new, or Safari cleared it) says the jobs are coming, not that there are none", needsDom, async () => {
  const fresh = () => new Map([["gmm-sync-token", "test-device.signature"], [LEDGER, JSON.stringify({ version: 1, jobs: [] })], [SETTINGS_KEY, JSON.stringify(SETTINGS)]]);
  const hold = gate();
  const p = phone({ store: fresh(), hash: "", cloud: new Map([["GMM-0007", structuredClone(JOB)]]), hold });
  const grid = () => p.doc.getElementById("jobGrid").textContent;
  await settle(() => /\S/.test(grid()), "the job list area");
  assert.match(grid(), /Getting your jobs/, "while the cloud has not answered");
  assert.doesNotMatch(grid(), /No work orders yet/, "never 'none' before the cloud has said so");
  assert.ok(p.doc.getElementById("emptyNewJob"), "a new job can still be started straight away");
  hold.open();
  await settle(() => p.doc.querySelectorAll(".job-card").length === 1, "his job, from the cloud");

  // A truly new shop: the cloud answers with nothing, and only then it says so.
  const empty = phone({ store: fresh(), hash: "", cloud: new Map() });
  await settle(empty.synced, "the cloud sync");
  await settle(() => /No work orders yet/.test(empty.doc.getElementById("jobGrid").textContent), "the first-job message");
});

test("taps never zoom the page, the sticky top bar costs nothing to scroll, steppers have room on a phone, and a toast never eats a tap", () => {
  const read = (file) => readFileSync(`${DOCS}/${file}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const styles = read("styles.css");
  const all = ["styles.css", "visual-polish.css", "job-flow.css"].map(read).join("\n");
  const rules = [...all.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1].split(",").map((s) => s.trim()), body: m[2] }));
  const bodyOf = (selector) => rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join(";");

  // Two quick taps on a + stepper must not zoom the page; pinch zoom stays.
  assert.match(bodyOf("html"), /touch-action:\s*manipulation/, "html: no double-tap zoom");
  for (const control of ["button", "a", "input", "select", "textarea", "label", "summary", "dialog"]) {
    assert.match(bodyOf(control), /touch-action:\s*manipulation/, `${control}: no double-tap zoom, also inside a scrolling sheet`);
  }
  // Turning the phone sideways must not blow the text up.
  assert.match(bodyOf("html"), /-webkit-text-size-adjust:\s*100%/, "no text inflation on iPhone");
  assert.match(bodyOf("html"), /(^|[;\s])text-size-adjust:\s*100%/, "no text inflation elsewhere");
  // The bar is solid, so nothing behind it needs blurring on every frame.
  const topbar = [...styles.matchAll(/(^|\n)\.topbar\s*\{([^}]*)\}/g)].map((m) => m[2]).join(";");
  assert.ok(topbar, "the top bar rule");
  assert.doesNotMatch(all.match(/\.topbar\s*\{[^}]*\}/g).join(""), /backdrop-filter/, "no live blur behind the sticky bar");
  assert.doesNotMatch(topbar, /background:\s*rgba\(/, "a solid bar, so dropping the blur shows nothing new");
  // A stepper (− box +) takes the whole row on a phone. In half a row its box
  // was about 20px at 390px: the hours were cut off, and a part's cost box
  // sat under its own + button (browser test, 2026-12-24).
  const phoneRow = /@media\s*\(max-width:\s*(\d+)px\)\s*\{\s*\.estimate-line-edit \.line-hours,\s*\.estimate-line-edit \.line-cost\s*\{\s*grid-column:\s*1\s*\/\s*-1;?\s*\}/.exec(read("job-flow.css"));
  assert.ok(phoneRow && Number(phoneRow[1]) >= 600, "on a phone each stepper on an estimate line takes the whole row");
  // A toast only holds text, so a tap on it goes through to the box underneath.
  assert.match(bodyOf(".toast"), /pointer-events:\s*none/, "a toast never catches a tap meant for the box under it");
  // iPhone zooms into any box under 16px when it is tapped.
  for (const rule of rules) {
    const boxes = rule.selectors.filter((s) => /^(input|select|textarea)\b/.test(s.split(/[\s>+~]+/).pop()));
    const size = /font-size:\s*([\d.]+)(px|rem|em)/.exec(rule.body);
    if (!boxes.length || !size) continue;
    const px = size[2] === "px" ? Number(size[1]) : Number(size[1]) * 16;
    assert.ok(px >= 16, `${boxes.join(", ")} is ${size[0]}: iPhone would zoom on tap`);
  }
});

test("a damaged or day-old screen note never stops the app opening; it starts on the home screen", needsDom, async () => {
  const notes = [
    "{not json",
    JSON.stringify({ at: Date.now(), jobId: "GMM-0007", tab: 7, draft: { fields: 5, panels: "no", edits: [[1]], rows: "x" } }),
    JSON.stringify({ at: Date.now() - 30 * 60 * 60 * 1000, jobId: "GMM-0007", tab: "parts", y: 900 }),
    JSON.stringify({ at: Date.now(), jobId: "GONE-0001", tab: "parts", y: 900 })
  ];
  for (const [index, note] of notes.entries()) {
    const ledger = { version: 1, jobs: [structuredClone(JOB)] };
    const store = new Map([["gmm-sync-token", "test-device.signature"], [LEDGER, JSON.stringify(ledger)], [SETTINGS_KEY, JSON.stringify(SETTINGS)], [SCREEN, note]]);
    const p = phone({ store, hash: "" });
    const { doc } = p;
    if (index === 1) {
      // Fresh and for a job that exists: the job opens, the junk is ignored.
      await settle(() => doc.querySelector(".wo-tab"), `note ${index}: the job`);
      assert.equal(doc.querySelectorAll(".wo-tab-panel:not([hidden])").length <= 1, true, `note ${index}: at most one tab open`);
    } else {
      await settle(() => doc.querySelectorAll(".job-card").length > 0, `note ${index}: the home screen`);
      assert.ok(doc.getElementById("jobView").classList.contains("hidden"), `note ${index}: no job forced open`);
    }
    await settle(p.synced, `note ${index}: the cloud sync`);
  }
});
