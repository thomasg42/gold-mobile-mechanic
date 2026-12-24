/**
 * Tap-through (app-eval layer 1b, Thomas 2026-12-18): every tab, pick, stepper,
 * chip, home tab and wizard choice of the v44 work order is tapped in order.
 * After each tap: the right section is open, nothing was redrawn (same DOM
 * nodes), half-typed text elsewhere is kept, the selection shows, and nothing
 * saves twice. Harness copied from job-flow.test.mjs. Needs `linkedom`.
 * TEST_DOCS=<folder> runs it against another copy (used to prove it fails).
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

const SEED = {
  version: 1,
  jobs: [{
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
  }]
};

function boot({ store, cloud, calls, extra, hash = "#job/GMM-0007" }) {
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
      calls.push({ url: address, method });
      if (address.endsWith("/api/jobs") && method === "GET") {
        return new Response(JSON.stringify({ jobs: [...cloud.values()] }), { status: 200 });
      }
      if (/\/api\/jobs\/[^/]+$/.test(address) && method === "PUT") {
        const job = JSON.parse(options.body);
        cloud.set(job.id, job);
        return new Response(JSON.stringify({ job }), { status: 200 });
      }
      if (extra) {
        const answer = await extra(address, options);
        if (answer) return answer;
      }
      return new Response(JSON.stringify({ recorded: true }), { status: 200 });
    }
  };
  context.window = context;
  context.self = context;
  context.location = { hash, origin: "https://thomasg42.github.io", pathname: "/gmm/index.html" };
  // Recorded, not run: the keyboard test fires the resize handlers itself.
  context.listeners = [];
  context.addEventListener = (type, fn) => context.listeners.push([type, fn]);
  context.scrollTo = () => {};
  context.matchMedia = () => ({ matches: false, addEventListener() {} });

  vm.createContext(context);
  // sync-auth.js first: app.js calls through it for every cloud request.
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




const SETTINGS_KEY = "gold-mobile-mechanic-shop-settings-v1";
const LEDGER = "gold-mobile-mechanic-phone-v1";
const SETTINGS = {
  rates: [{ id: "shop", name: "Shop rate", cents: 12000 }, { id: "fleet", name: "Fleet", cents: 9500 }, { id: "engine", name: "Small engine", cents: 8000 }],
  defaultRateId: "shop", laborPct: 25, partsMarkupPct: 30, finePrint: ""
};
const ESTIMATE = {
  status: "draft", notes: "", taxRatePct: 0, shopSuppliesPct: 0, depositCents: 0,
  createdAt: "2026-08-25T14:00:00.000Z", updatedAt: "2026-08-25T14:00:00.000Z",
  lines: [
    { id: "l1", kind: "labor", description: "Oil filter housing gasket", quantity: 3.1, unitCents: 12000, bookHours: 2.5, rateFromJob: true, decision: "pending" },
    { id: "l2", kind: "labor", description: "Coolant flush", quantity: 1.3, unitCents: 12000, bookHours: 1, rateFromJob: true, decision: "pending" },
    { id: "l3", kind: "part", description: "Oil filter housing", quantity: 1, unitCents: 18200, costCents: 14000, decision: "pending" },
    { id: "l4", kind: "part", description: "Housing gasket", quantity: 2, unitCents: 1300, costCents: 1000, decision: "pending" }
  ]
};

function phone(seedJob, { hash, settings = SETTINGS, jobs } = {}) {
  const ledger = { version: 1, jobs: jobs || [{ ...structuredClone(SEED.jobs[0]), ...seedJob }] };
  const store = new Map([["gmm-sync-token", "test-device.signature"], [LEDGER, JSON.stringify(ledger)], [SETTINGS_KEY, JSON.stringify(settings)]]);
  const calls = [];
  const { dom, context } = boot({ store, cloud: new Map(), calls, ...(hash === undefined ? {} : { hash }) });
  const doc = dom.document;
  return {
    dom, context, doc, store, calls,
    state: (id = "GMM-0007") => JSON.parse(store.get(LEDGER)).jobs.find((job) => job.id === id),
    puts: () => calls.filter((call) => call.method === "PUT").length,
    click: (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true })),
    type: (el, value) => { el.value = value; el.dispatchEvent(new dom.Event("input", { bubbles: true })); },
    panel: (key) => doc.querySelector(`.wo-tab[data-tab="${key}"] .wo-tab-panel`)
  };
}
const quiet = () => new Promise((r) => setTimeout(r, 60));

test("tap-through: every work order tab, twice; one open, nothing redrawn, every half-typed draft kept, no repeat saves", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({ estimate: structuredClone(ESTIMATE) });
  const { doc } = p;
  await settle(() => doc.getElementById("estimateCard"), "the work order");
  await quiet();
  const keys = [...doc.querySelectorAll(".wo-tab")].map((tab) => tab.dataset.tab);
  assert.deepEqual(keys, ["customer", "inspect", "document", "clock", "parts"]);
  const panels = Object.fromEntries(keys.map((key) => [key, p.panel(key)]));

  // Half-typed in four different tabs, no Save tapped anywhere.
  const drafts = [
    [doc.querySelector('[data-job-field="vehicleOdometer"]') || doc.querySelector("[data-job-field]"), "182,000"],
    [doc.getElementById("estimateNotesInput"), "Customer wants the old part back"],
    [doc.getElementById("reminderLabelInput"), "Coolant in 30k"],
    [doc.getElementById("manualHoursInput"), "2"],
    [doc.querySelector('[name="jobMaterialDescription"]'), "Shop rags"]
  ];
  for (const [el, value] of drafts) { assert.ok(el, "draft field exists"); p.type(el, value); }

  let putsAfterFirstPass = 0;
  for (const pass of [1, 2]) {
    for (const key of keys) {
      p.click(doc.querySelector(`[data-tab-toggle="${key}"]`));
      await quiet();
      assert.deepEqual(keys.filter((k) => !p.panel(k).hidden), [key], `pass ${pass}: only ${key} is open`);
      for (const k of keys) {
        assert.ok(p.panel(k) === panels[k], `pass ${pass}, tap ${key}: the ${k} tab was not redrawn`);
        assert.equal(doc.querySelector(`[data-tab-toggle="${k}"]`).getAttribute("aria-expanded"), String(k === key));
      }
      for (const [el, value] of drafts) assert.equal(el.value, value, `pass ${pass}, tap ${key}: kept "${value}"`);
    }
    if (pass === 1) putsAfterFirstPass = p.puts();
  }
  assert.equal(p.puts(), putsAfterFirstPass, "a second pass with nothing new typed saves nothing");
  // Tap the open tab's arrow: it folds; tap again: it opens. Still the same nodes.
  p.click(doc.querySelector('[data-tab-toggle="parts"]'));
  await quiet();
  assert.equal(p.panel("parts").hidden, true, "the open tab folds up");
  p.click(doc.querySelector('[data-tab-toggle="parts"]'));
  await quiet();
  assert.equal(p.panel("parts").hidden, false);
  assert.ok(p.panel("parts") === panels.parts);
});

test("tap-through: rate every inspection item, then pick and unpick every recommendation; the card stays and the note is kept", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({ jobType: "inspection", agreedWork: "Walk-around inspection" });
  const { doc, dom } = p;
  await settle(() => doc.getElementById("recommendCard"), "the inspection");
  const rows = () => [...doc.querySelectorAll(".inspect-row")];
  assert.ok(rows().length >= 6, "a real checklist to tap through");
  const plan = rows().slice(0, 6).map((row, i) => [row.textContent.trim().split(/\n/)[0].trim(), i < 3 ? "poor" : "fair"]);
  for (const [i, [, rating]] of plan.entries()) {
    const row = rows()[i];
    p.click(row.querySelector(`[data-inspect-rate="${rating}"]`));
    await quiet();
    assert.equal(p.panel("inspect").hidden, false, `rating item ${i + 1} keeps the inspection open`);
    assert.equal(rows()[i].querySelector(`[data-inspect-rate="${rating}"]`).getAttribute("aria-pressed"), "true", `item ${i + 1} shows ${rating}`);
  }
  await settle(() => doc.querySelectorAll("[data-recommend-pick]").length === 6, "six picks");
  const note = doc.getElementById("recommendExtraInput");
  p.type(note, "Also check the belt squeal");
  const card = doc.getElementById("recommendCard");
  const boxes = [...doc.querySelectorAll("[data-recommend-pick]")];
  for (const [i, box] of boxes.entries()) {
    const before = p.puts();
    const was = Boolean(p.state().recommendPicks?.[box.dataset.recommendPick] ?? box.hasAttribute("checked"));
    box.checked = !was;
    box.dispatchEvent(new dom.Event("change", { bubbles: true }));
    await quiet();
    assert.ok(doc.getElementById("recommendCard") === card, `pick ${i + 1}: the card was not redrawn`);
    assert.equal(note.value, "Also check the belt squeal", `pick ${i + 1}: the typed note is kept`);
    assert.equal(p.state().recommendPicks[box.dataset.recommendPick], !was, `pick ${i + 1} is saved as shown`);
    assert.ok(p.puts() - before <= 1, `pick ${i + 1} saved at most once`);
  }
  assert.match(doc.getElementById("recommendButton").textContent, /Recommend \d+ & build the estimate/);
});

test("tap-through: every hour and price stepper, then every rate chip; totals move, nothing else does, one save per tap", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({ estimate: structuredClone(ESTIMATE) });
  const { doc } = p;
  await settle(() => doc.querySelectorAll("[data-line-step]").length === 4, "four hour steppers");
  await quiet();
  const card = doc.getElementById("estimateCard");
  const notes = doc.getElementById("estimateNotesInput");
  p.type(notes, "Half-typed note");
  const steppers = [...card.querySelectorAll("[data-line-step], [data-cost-step]")];
  assert.equal(steppers.length, 8, "two labor lines x 2 hour buttons + two parts x 2 cost buttons");
  for (const [i, button] of steppers.entries()) {
    const line = button.closest("[data-estimate-line]");
    const field = line.querySelector(button.dataset.lineStep ? '[data-line-field="quantity"]' : '[data-line-field="costCents"]');
    const before = Number.parseFloat(field.value);
    const saves = p.puts();
    p.click(button);
    await quiet();
    const step = button.dataset.lineStep ? Number(button.dataset.lineStep) : Number(button.dataset.costStep) / 100;
    assert.equal(Math.round((Number.parseFloat(field.value) - before) * 100) / 100, step, `stepper ${i + 1} moved by ${step}`);
    assert.ok(doc.getElementById("estimateCard") === card, `stepper ${i + 1}: the estimate was not redrawn`);
    assert.equal(notes.value, "Half-typed note", `stepper ${i + 1}: the note is kept`);
    assert.equal(p.panel("document").hidden, false);
    assert.ok(p.puts() - saves <= 1, `stepper ${i + 1} saved at most once`);
  }
  // Rate chips redraw the estimate at the new rate: the note and the open tab survive it.
  for (const rate of SETTINGS.rates) {
    p.click(doc.querySelector(`[data-rate-pick="${rate.id}"]`));
    await settle(() => p.state().laborRateCents === rate.cents, `the ${rate.name} rate`);
    await quiet();
    assert.equal(p.panel("document").hidden, false, `${rate.name}: still on the estimate`);
    assert.equal(doc.getElementById("estimateNotesInput").value, "Half-typed note", `${rate.name}: the note survived the redraw`);
    assert.deepEqual(p.state().estimate.lines.filter((l) => l.kind === "labor").map((l) => l.unitCents), [rate.cents, rate.cents]);
    const chip = doc.querySelector(`[data-rate-pick="${rate.id}"]`);
    assert.ok(chip.classList.contains("is-active") || chip.getAttribute("aria-pressed") === "true", `${rate.name} shows as picked`);
  }
});

test("tap-through: home tabs 1, 2, 3 and back, every client sub-tab; the search and the profile behave, nothing saves", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const base = { ...structuredClone(SEED.jobs[0]), estimate: undefined };
  const jobs = [
    { ...base, id: "GMM-0001", customerName: "Kristy Thompson", customerPhone: "4065797582", vehicleVin: "3D7KS28A58G111393", status: "invoiced",
      invoice: { invoiceNumber: "GMM-INV-0001", totalCents: 50000, balanceDueCents: 50000, createdAt: "2026-12-02T10:00:00.000Z" } },
    { ...base, id: "GMM-0002", customerName: "Kristy Thompson", customerPhone: "4065797582", vehicleVin: "3D7KS28A58G111393", status: "draft",
      estimate: structuredClone(ESTIMATE) },
    { ...base, id: "GMM-0003", customerName: "Ivan Gomez", customerPhone: "5619062317", vehicleMake: "GMC", vehicleModel: "Sierra" }
  ];
  const p = phone({}, { hash: "", jobs });
  const { doc } = p;
  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the job cards");
  await quiet();
  const saves = p.puts();
  const tabs = ["boardModeCustomers", "boardModeJobs", "boardModeAppointments", "boardModeCustomers"];
  for (const id of tabs) {
    p.click(doc.getElementById(id));
    await quiet();
    for (const other of ["boardModeCustomers", "boardModeJobs", "boardModeAppointments"]) {
      assert.equal(doc.getElementById(other).getAttribute("aria-pressed"), String(other === id), `tap ${id}: ${other} pressed state`);
    }
  }
  // Search, switch away and back: the half-typed search is still there and still filtering.
  p.type(doc.getElementById("clientSearch"), "Gomez");
  p.click(doc.getElementById("boardModeJobs"));
  await quiet();
  p.click(doc.getElementById("boardModeCustomers"));
  await quiet();
  assert.equal(doc.getElementById("clientSearch").value, "Gomez", "the search survives a trip to job cards");
  assert.deepEqual([...doc.querySelectorAll(".customer-card")].filter((c) => !c.hidden).map((c) => c.querySelector("h3").textContent), ["Ivan Gomez"]);
  p.type(doc.getElementById("clientSearch"), "");

  const kristy = [...doc.querySelectorAll(".customer-card")].find((c) => /Kristy/.test(c.textContent));
  p.click(kristy.querySelector("[data-client-open]"));
  await settle(() => doc.querySelector(".customer-card.is-open"), "the profile");
  const profile = () => doc.querySelector(".customer-card.is-open");
  for (const tab of ["vehicles", "estimates", "invoices", "jobs", "vehicles"]) {
    p.click(profile().querySelector(`[data-client-tab="${tab}"]`));
    await quiet();
    assert.ok(profile(), `tap ${tab}: the profile stays open`);
    const pressed = [...profile().querySelectorAll("[data-client-tab]")].filter((b) => b.getAttribute("aria-pressed") === "true" || b.classList.contains("is-active")).map((b) => b.dataset.clientTab);
    assert.deepEqual(pressed, [tab], `tap ${tab}: only ${tab} shows as picked`);
  }
  assert.equal(p.puts(), saves, "looking around saves nothing");
});

test("tap-through: every New Job wizard choice shows its pick and keeps what was typed; nothing saves before Create", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({}, { hash: "" });
  const { doc } = p;
  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the board");
  await quiet();
  const saves = p.puts();
  const jobsBefore = JSON.parse(p.store.get(LEDGER)).jobs.length;
  const opener = doc.getElementById("newJobButton") || [...doc.querySelectorAll("button")].find((b) => /\+ New job/.test(b.textContent));
  assert.ok(opener, "the + New job button");
  p.click(opener);
  await settle(() => doc.getElementById("jobDialog").open, "the wizard");
  const form = doc.getElementById("jobForm");
  const field = (name) => form.querySelector(`[name="${name}"]`);
  // A brand-new customer, typed in.
  const changeCar = doc.getElementById("changeCarButton");
  if (changeCar && !doc.getElementById("pickedCar").classList.contains("hidden")) p.click(changeCar);
  p.type(doc.getElementById("customerFirst"), "Dana");
  p.type(doc.getElementById("customerLast"), "Reyes");
  p.type(field("customerPhone"), "406 555 0199");
  p.type(field("vehicleMake"), "Toyota");
  p.type(field("vehicleModel"), "Tacoma");
  p.click(form.querySelector('[data-wizard-go="2"]'));
  await quiet();
  for (const type of ["repair", "inspection", "repair"]) {
    const back = form.querySelector('[data-wizard-go="2"]:not([hidden])');
    if (form.querySelector('.wizard-step.is-current [data-job-type]') === null && back) p.click(back);
    await quiet();
    p.click(form.querySelector(`[data-job-type="${type}"]`));
    await quiet();
    assert.equal(field("jobType").value, type, `${type} is picked`);
    assert.equal(form.querySelector(`[data-job-type="${type}"]`).getAttribute("aria-pressed"), "true", `${type} shows as picked`);
    if (type === "repair" && !field("agreedWork").value) p.type(field("agreedWork"), "Front brakes");
    assert.equal(field("agreedWork").value, "Front brakes", `${type}: the typed work is kept`);
    assert.equal(doc.getElementById("customerFirst").value, "Dana", `${type}: step 1 is kept`);
    if (type === "inspection") {
      for (const kind of [...form.querySelectorAll("[data-inspection-kind]")].map((b) => b.dataset.inspectionKind)) {
        p.click(form.querySelector(`[data-inspection-kind="${kind}"]`));
        await quiet();
        assert.equal(field("inspectionKind").value, kind);
        assert.equal(form.querySelector(`[data-inspection-kind="${kind}"]`).getAttribute("aria-pressed"), "true", `${kind} shows as picked`);
      }
    }
  }
  assert.equal(p.puts(), saves, "nothing saved while choosing");
  assert.equal(JSON.parse(p.store.get(LEDGER)).jobs.length, jobsBefore, "no job until Create");
});

test("tap-through: the phone keyboard never leaves the field under the top bar or the open tab's riding header", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({ estimate: structuredClone(ESTIMATE) });
  const { doc, context } = p;
  await settle(() => doc.getElementById("estimateNotesInput"), "the work order");
  await quiet();
  const field = doc.getElementById("estimateNotesInput");
  const head = field.closest(".wo-tab.is-open")?.querySelector(".wo-tab-head");
  assert.ok(head, "the notes box sits in the open tab");
  // linkedom has no layout: a 390 x 740 phone with the keyboard up (340 tall),
  // a 76px top bar, and the tab header stuck under it (sticky, 64px).
  const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 390, width: 390, x: 0, y: top });
  Object.defineProperty(doc.querySelector(".topbar"), "offsetHeight", { value: 76, configurable: true });
  Object.defineProperty(doc, "activeElement", { get: () => field, configurable: true });
  context.innerHeight = 340;
  const scrolls = [];
  context.scrollBy = (x, y) => scrolls.push(typeof x === "object" ? x.top : y);
  const keyboard = (fieldTop, headTop) => {
    scrolls.length = 0;
    field.getBoundingClientRect = () => rect(fieldTop, 48);
    head.getBoundingClientRect = () => rect(headTop, 64);
    for (const [type, fn] of context.listeners) if (type === "resize") fn();
    return fieldTop - scrolls.reduce((sum, by) => sum + by, 0);
  };

  let landed = keyboard(100, 76);
  assert.equal(scrolls.length, 1, "below the bar but under the riding header: scrolled into view");
  assert.ok(landed >= 76 + 64 && landed + 48 <= 340, `lands between the header and the keyboard (top ${landed})`);
  landed = keyboard(320, 76);
  assert.ok(landed >= 76 + 64 && landed + 48 <= 340, `behind the keyboard: lands clear of the header too (top ${landed})`);
  keyboard(180, 76);
  assert.deepEqual(scrolls, [], "already clear of both: left alone");
  keyboard(170, 110);
  assert.deepEqual(scrolls, [], "the header in its own place (not riding) covers nothing below it");
});

test("tap-through: a jump to a card stops below the top bar and the riding tab header", () => {
  const css = readFileSync(`${DOCS}/job-flow.css`, "utf8");
  const rule = /html\s*\{[^}]*scroll-padding-top:\s*calc\(\s*var\(--topbar-h[^)]*\)\s*\+\s*(\d+)px\s*\)/.exec(css);
  assert.ok(rule, "html has scroll-padding-top from the measured top bar");
  assert.ok(Number(rule[1]) >= 64, "plus at least the tab header's 64px");
});

test("tap-through: 'Fees, tax and deposit' stays open through + Fee, + Labor, + Part and Remove, and keeps what was typed", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const p = phone({ estimate: structuredClone(ESTIMATE) });
  const { doc, dom } = p;
  await settle(() => doc.querySelector("#estimateCard .estimate-extras"), "the estimate");
  await quiet();
  const extras = () => doc.querySelector("#estimateCard .estimate-extras");
  // linkedom has no details toggling of its own: open it the way a tap does.
  extras().setAttribute("open", "");
  extras().dispatchEvent(new dom.Event("toggle"));
  p.type(doc.getElementById("estimateTaxInput"), "6");
  for (const kind of ["fee", "labor", "part"]) {
    const before = doc.querySelectorAll("[data-estimate-line]").length;
    p.click(doc.querySelector(`[data-add-line="${kind}"]`));
    await settle(() => doc.querySelectorAll("[data-estimate-line]").length === before + 1, `the ${kind} line`);
    assert.ok(extras().hasAttribute("open"), `after + ${kind}: still open`);
    assert.equal(doc.getElementById("estimateTaxInput").value, "6", `after + ${kind}: the tax is kept`);
  }
  p.click(doc.querySelectorAll("[data-remove-line]")[0]);
  await quiet();
  assert.ok(extras().hasAttribute("open"), "after Remove: still open");
  // Folded by him, it stays folded through the next redraw.
  extras().removeAttribute("open");
  extras().dispatchEvent(new dom.Event("toggle"));
  p.click(doc.querySelector('[data-add-line="labor"]'));
  await quiet();
  assert.ok(!extras().hasAttribute("open"), "folded stays folded");
});

test("tap-through: ← All clients returns to the same spot in a long client list, on the same client", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const base = { ...structuredClone(SEED.jobs[0]), estimate: undefined };
  const names = ["Avery Hale", "Blake Ortiz", "Casey Lund", "Drew Park", "Emery Fox", "Finley Moss", "Gray Novak", "Harper Cole", "Indy Shaw", "Jules Kerr", "Kai Brandt", "Lane Ruiz"];
  const jobs = names.map((name, i) => ({ ...base, id: `GMM-01${String(i).padStart(2, "0")}`, customerName: name,
    customerPhone: `406555${String(1000 + i)}`, createdAt: `2026-12-${String(10 + i).padStart(2, "0")}T10:00:00.000Z` }));
  const p = phone({}, { hash: "", jobs });
  const { doc, context } = p;
  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the job cards");
  p.click(doc.getElementById("boardModeCustomers"));
  await settle(() => doc.querySelectorAll("[data-client-open]").length === names.length, "the client list");
  const scrolls = [];
  context.scrollTo = (opts) => { scrolls.push(typeof opts === "object" ? opts.top : opts); context.scrollY = scrolls.at(-1); };
  let focused = null;
  const row = () => [...doc.querySelectorAll("[data-client-open]")].find((el) => el.textContent.includes("Indy Shaw"));
  Object.getPrototypeOf(row()).focus = function focus() { focused = this; };
  context.scrollY = 900;                                   // scrolled down the list to Indy
  p.click(row());
  await settle(() => doc.querySelector("[data-client-back]"), "Indy's profile");
  assert.ok(scrolls.length && scrolls.at(-1) !== 900, "the profile opens at its top");
  p.click(doc.querySelector("[data-client-back]"));
  await settle(() => doc.querySelectorAll("[data-client-open]:not([hidden])").length === names.length, "the list again");
  assert.equal(scrolls.at(-1), 900, "back where he was in the list");
  assert.ok(focused && focused === row(), "on Indy's row, ready for the next tap");
});
