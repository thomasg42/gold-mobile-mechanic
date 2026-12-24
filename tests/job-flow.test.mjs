/**
 * The guided job flow with job-flow.js loaded the way index.html loads it:
 * the pricing math (book hours + labor %, his cost + parts markup), the
 * settings gear, the tabbed work order and the Estimate | Invoice switch.
 * Phone harness copied from ai-estimate.test.mjs. Needs `linkedom`.
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DOCS = fileURLToPath(new URL("../docs/", import.meta.url)).replace(/\/$/, "");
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

function boot({ store, cloud, calls, extra }) {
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
  context.location = { hash: "#job/GMM-0007", origin: "https://thomasg42.github.io", pathname: "/gmm/index.html" };
  context.addEventListener = () => {};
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



// ------------------------------------------------------------------ pure math

function loadFlow() {
  const context = { console };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(`${DOCS}/job-flow.js`, "utf8"), context, { filename: "job-flow.js" });
  return context.JobFlow;
}

test("flow: the app does the math, not the AI", () => {
  const F = loadFlow();
  assert.equal(F.laborHours(6, 25), 7.5, "book 6.0 hr + 25% = 7.5 hr");
  assert.equal(F.laborHours(6, 25, 1), 8.5, "+1 hr, rusted");
  assert.equal(F.laborHours(1, 0, -2), 0, "never below zero");
  assert.equal(F.partPriceCents(20000, 30), 26000, "$200 part + 30% = $260");
  assert.equal(F.partPriceCents(20000, 0), 20000);
  const s = F.normalizeSettings(null, 10000);
  assert.deepEqual([s.rates.length, s.rates[0].name, s.rates[0].cents, s.laborPct, s.partsMarkupPct, s.finePrint],
    [1, "Shop rate", 10000, 0, 0, ""], "no invented numbers: 0% until he sets them");
  assert.equal(F.normalizeSettings({ laborPct: 9999, partsMarkupPct: -5 }).laborPct, 500, "clamped");
  assert.equal(F.normalizeSettings({ laborPct: 9999, partsMarkupPct: -5 }).partsMarkupPct, 0);
  const profit = F.estimateProfit([
    { kind: "labor", quantity: 2, unitCents: 10000 },
    { kind: "part", quantity: 2, costCents: 10000, unitCents: 13000 },
    { kind: "part", quantity: 1, unitCents: 5000 }
  ]);
  assert.equal(profit.partsCostCents, 20000);
  assert.equal(profit.partsMarkupCents, 6000);
  assert.equal(profit.makeCents, 20000 + 6000 + 5000, "a part with no cost on file counts as all margin");
  assert.equal(profit.noCostParts, 1, "and is flagged so he knows");
  assert.equal(F.documentMode({ status: "invoiced" }), "invoice");
  assert.equal(F.documentMode({ status: "draft", jobType: "inspection" }), "estimate");
  assert.equal(F.documentMode({ status: "draft", estimate: { lines: [], convertedAt: "x" } }), "invoice");
  assert.equal(F.documentMode({ status: "draft", documentMode: "estimate", estimate: { convertedAt: "x" } }), "estimate");
  const items = F.recommendationItems({ items: [
    { id: "brakes", label: "Brakes", rating: "poor", note: "2mm front" },
    { id: "tires", label: "Tires", rating: "fair", note: "" },
    { id: "wipers", label: "Wipers", rating: "good", note: "" }
  ] }, { tires: true });
  assert.deepEqual(items.map((i) => [i.id, i.picked]), [["brakes", true], ["tires", true]]);
  assert.equal(F.recommendationWork(items.filter((i) => i.picked), "Rear main seal"), "Brakes: 2mm front\nTires\nRear main seal");
});

// ------------------------------------------------------------------ phone

const SETTINGS_KEY = "gold-mobile-mechanic-shop-settings-v1";
const PRICED_RESULT = {
  source: "ai", label: "AI estimate — verify. Not official book time; part prices are rough.",
  jobs: [{ title: "Oil filter housing gasket", hours: 2.5, note: "Assumed 1.4L turbo.",
    parts: [{ name: "Oil filter housing", quantity: 1, priceLowCents: 9000, priceHighCents: 14000 }],
    consumables: [{ name: "Engine coolant (Dex-Cool)", quantity: 2, priceLowCents: 0, priceHighCents: 0 }] }]
};

test("phone: AI hours and part prices, his % on top, tabs, and the Estimate | Invoice switch", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const settings = {
    rates: [{ id: "shop", name: "Shop rate", cents: 12000 }, { id: "fleet", name: "Fleet", cents: 9500 }],
    defaultRateId: "shop", laborPct: 25, partsMarkupPct: 30, finePrint: "Estimates are good for 7 days."
  };
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(SEED)],
    [SETTINGS_KEY, JSON.stringify(settings)]]);
  const asked = [];
  const { dom } = boot({ store, cloud: new Map(), calls: [], extra: async (address, options) => {
    if (!address.endsWith("/api/assistant/estimate")) return null;
    asked.push(JSON.parse(options.body));
    return new Response(JSON.stringify(PRICED_RESULT), { status: 200 });
  } });
  const doc = dom.document;
  const state = () => JSON.parse(store.get("gold-mobile-mechanic-phone-v1")).jobs[0];
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));
  const panel = (key) => doc.querySelector(`.wo-tab[data-tab="${key}"] .wo-tab-panel`);

  await settle(() => doc.getElementById("estimateCard"), "the work order");
  assert.deepEqual([...doc.querySelectorAll(".wo-tab")].map((t) => t.dataset.tab), ["customer", "inspect", "document", "clock", "parts"]);
  assert.equal(panel("document").hidden, false, "a repair job opens on its estimate");
  assert.equal(panel("clock").hidden, true);
  assert.ok(panel("clock").querySelector("#manualHoursInput"), "closed tabs keep their fields for autosave");
  assert.match(doc.querySelector(".doc-switch").textContent, /Estimate[\s\S]*Invoice/);

  // Tabs: one open at a time, and the choice survives a redraw.
  click(doc.querySelector('[data-tab-toggle="customer"]'));
  assert.equal(panel("customer").hidden, false);
  assert.equal(panel("document").hidden, true);
  click(doc.querySelector('[data-tab-toggle="customer"]'));
  assert.equal(panel("customer").hidden, true, "tap the arrow again and it folds up");
  click(doc.querySelector('[data-tab-toggle="document"]'));

  click(doc.getElementById("aiEstimateButton"));
  await settle(() => state().aiEstimate && !doc.querySelector("#aiEstimateButton[disabled]"), "the AI estimate");
  assert.equal(asked.length, 1);
  let lines = state().estimate.lines;
  assert.deepEqual(lines.map((l) => [l.kind, l.description, l.quantity, l.unitCents]), [
    ["labor", "Oil filter housing gasket", 3.1, 12000],
    ["part", "Oil filter housing", 1, 18200],
    ["part", "Engine coolant (Dex-Cool)", 2, 0]
  ], "book 2.5 hr + 25% = 3.1 hr; $140 high side + 30% = $182; no price = his to fill in");
  assert.equal(lines[0].bookHours, 2.5);
  assert.equal(lines[1].costCents, 14000, "his cost is kept apart from the price");
  assert.equal(panel("document").hidden, false, "still on the estimate after the redraw");

  // +1/2 hr on the stepper; the book time stays what the AI said.
  await settle(() => doc.querySelector('[data-line-step="0.5"]'), "the stepper");
  click(doc.querySelector('[data-line-step="0.5"]'));
  await settle(() => state().estimate.lines[0].quantity === 3.6, "the half hour");
  assert.equal(state().estimate.lines[0].adjustHours, 0.5);
  assert.equal(state().estimate.lines[0].bookHours, 2.5);

  // The owner view shows what he makes; the customer never gets cost.
  const profitText = doc.getElementById("estimateCard").textContent;
  assert.match(profitText, /what you make/i);

  // A rate chip re-prices the labor at that rate.
  click(doc.querySelector('[data-rate-pick="fleet"]'));
  await settle(() => state().laborRateCents === 9500, "the fleet rate");
  assert.equal(state().estimate.lines[0].unitCents, 9500);

  // Estimate -> Invoice asks first, then converts; Invoice -> Estimate undoes it.
  click(doc.querySelector('[data-doc-mode="invoice"]'));
  assert.equal(doc.getElementById("docSwitchDialog").open, true, "Convert or Cancel first");
  assert.match(doc.getElementById("docSwitchTitle").textContent, /Convert this estimate to an invoice/);
  click(doc.getElementById("docSwitchConfirm"));
  await settle(() => state().documentMode === "invoice" && state().estimate.convertedAt, "the conversion");
  assert.equal(state().flatLaborFromEstimate, true);
  assert.deepEqual(state().quotedLines.map((l) => l.description), ["Oil filter housing", "Engine coolant (Dex-Cool)"]);
  await settle(() => doc.querySelector('.wo-tab[data-tab="document"] .wo-tab-title')?.textContent === "Invoice", "the invoice tab");

  click(doc.querySelector('[data-doc-mode="estimate"]'));
  assert.match(doc.getElementById("docSwitchTitle").textContent, /back to the estimate/);
  click(doc.getElementById("docSwitchConfirm"));
  await settle(() => state().documentMode === "estimate" && !state().estimate.convertedAt, "back to the estimate");
  assert.deepEqual(state().quotedLines, []);
  assert.equal(state().flatLaborFromEstimate, false);

  // The gear: change the parts markup and the open draft re-prices.
  click(doc.getElementById("settingsButton"));
  assert.equal(doc.getElementById("settingsDialog").open, true);
  assert.equal(doc.getElementById("settingsPartsPct").value, "30");
  assert.equal(doc.getElementById("settingsFinePrint").value, "Estimates are good for 7 days.");
  doc.getElementById("settingsPartsPct").value = "50";
  click(doc.getElementById("settingsSave"));
  await settle(() => state().estimate.lines[1].unitCents === 21000, "the new markup");
  assert.equal(JSON.parse(store.get(SETTINGS_KEY)).partsMarkupPct, 50);
  assert.equal(doc.getElementById("settingsDialog").open, false);
});

test("phone: the New Job wizard asks one thing at a time and files an inspection", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(SEED)],
    [SETTINGS_KEY, JSON.stringify({ rates: [{ id: "shop", name: "Shop rate", cents: 12000 }, { id: "fleet", name: "Fleet", cents: 9500 }], defaultRateId: "fleet" })]]);
  const asked = [];
  const { dom, context } = boot({ store, cloud: new Map(), calls: [], extra: async (address) => {
    if (address.endsWith("/api/assistant/estimate")) asked.push(address);
    return null;
  } });
  context.location.hash = "";
  context.GMMAgent = { available: async () => true };
  const doc = dom.document;
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));
  const type = (el, value) => { el.value = value; el.dispatchEvent(new dom.Event("input", { bubbles: true })); };
  const current = () => doc.querySelector("#jobForm [data-step].is-current")?.dataset.step;
  const field = (name) => doc.querySelector(`#jobForm [name="${name}"]`);

  await settle(() => doc.getElementById("newJobButton"), "the board");
  click(doc.getElementById("newJobButton"));
  await settle(() => doc.getElementById("jobDialog").open, "the New job sheet");
  assert.equal(current(), "1");
  assert.equal(doc.getElementById("createJobButton").hidden, true, "no Create button until the last step");

  // Next with nothing filled in names what is missing and stays put.
  click(doc.querySelector('[data-wizard-go="2"]'));
  assert.equal(current(), "1");
  assert.match(doc.getElementById("jobFormError").textContent, /customer name/);

  type(doc.getElementById("customerFirst"), "Jane");
  type(doc.getElementById("customerLast"), "Rivera");
  assert.equal(field("customerName").value, "Jane Rivera", "first + last make the one name field");
  type(field("vehicleMake"), "Ford"); type(field("vehicleModel"), "F-250");
  type(field("vehicleVin"), "1ftbf2b6 0gea12345"); type(field("vehicleOdometer"), "142,880");
  click(doc.querySelector('[data-wizard-go="2"]'));
  assert.equal(current(), "2");
  assert.equal(doc.querySelectorAll("#jobForm [data-step='2'] [data-job-type]").length, 2, "only two choices");

  click(doc.querySelector('[data-job-type="inspection"]'));
  assert.equal(current(), "3");
  assert.equal(doc.getElementById("inspectionKindSection").classList.contains("hidden"), false);
  assert.equal(doc.getElementById("createJobButton").hidden, false);
  assert.equal(field("laborRate").value, "95.00", "the default rate from the gear");
  click(doc.querySelector('[data-inspection-kind="prepurchase"]'));
  doc.getElementById("jobForm").dispatchEvent(new dom.Event("submit"));

  const jobs = () => JSON.parse(store.get("gold-mobile-mechanic-phone-v1")).jobs;
  await settle(() => jobs().length === 2, "the new job");
  const job = jobs().find((j) => j.customerName === "Jane Rivera");
  assert.deepEqual([job.jobType, job.inspectionKind, job.agreedWork, job.vehicleVin, job.vehicleOdometer, job.laborRateCents, job.rateName],
    ["inspection", "prepurchase", "Pre-purchase inspection", "1FTBF2B60GEA12345", "142,880", 9500, "Fleet"]);
  await settle(() => doc.querySelector('.wo-tab[data-tab="inspect"] .wo-tab-panel')?.hidden === false, "the inspection tab");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(asked.length, 0, "an inspection is priced from what he finds, not up front");

  // A known car: picking it leaves only that car on screen.
  click(doc.getElementById("newJobButton"));
  await settle(() => doc.querySelector("#carChips [data-car-index]"), "the car chips");
  click(doc.querySelector("#carChips [data-car-index]"));
  assert.equal(doc.getElementById("carPicker").classList.contains("hidden"), true);
  assert.equal(doc.getElementById("pickedCar").classList.contains("hidden"), false);
  assert.ok(field("customerName").value, "the picked car filled the customer");
  click(doc.getElementById("changeCarButton"));
  assert.equal(doc.getElementById("carPicker").classList.contains("hidden"), false, "Change brings the list back");
  assert.equal(field("customerName").value, "");
});

test("phone: end of inspection, Recommend sends the picks to the AI and builds the estimate", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const seed = JSON.parse(JSON.stringify(SEED));
  seed.jobs[0].jobType = "inspection";
  seed.jobs[0].agreedWork = "Walk-around inspection";
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(seed)],
    [SETTINGS_KEY, JSON.stringify({ rates: [{ id: "shop", name: "Shop rate", cents: 12000 }], laborPct: 0, partsMarkupPct: 30 })]]);
  const asked = [];
  let fail = false;
  const { dom } = boot({ store, cloud: new Map(), calls: [], extra: async (address, options) => {
    if (!address.endsWith("/api/assistant/estimate")) return null;
    asked.push(JSON.parse(options.body));
    return fail ? new Response(JSON.stringify({ error: "Not switched on" }), { status: 503 })
      : new Response(JSON.stringify(PRICED_RESULT), { status: 200 });
  } });
  const doc = dom.document;
  const state = () => JSON.parse(store.get("gold-mobile-mechanic-phone-v1")).jobs[0];
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));
  const row = (label) => [...doc.querySelectorAll(".inspect-row")].find((r) => r.textContent.includes(label));

  await settle(() => doc.getElementById("recommendCard"), "the recommend card");
  assert.equal(doc.querySelector('.wo-tab[data-tab="inspect"] .wo-tab-panel').hidden, false, "an inspection job opens on the inspection");
  click(row("Front brake pads").querySelector('[data-inspect-rate="poor"]'));
  await settle(() => doc.querySelector("[data-recommend-pick]"), "the pick list");
  click(row("Wiper blades").querySelector('[data-inspect-rate="fair"]'));
  await settle(() => doc.querySelectorAll("[data-recommend-pick]").length === 2, "both picks");
  const picks = [...doc.querySelectorAll("[data-recommend-pick]")];
  // linkedom reflects the attribute, not the live property.
  assert.deepEqual(picks.map((box) => box.hasAttribute("checked")), [true, false], "needs work starts ticked, watch starts unticked");

  click(doc.getElementById("recommendButton"));
  await settle(() => state().estimate?.lines?.length && !doc.querySelector("#recommendButton[disabled]"), "the estimate");
  assert.equal(asked.length, 1);
  assert.match(asked[0].work, /Front brake pads/);
  assert.doesNotMatch(asked[0].work, /Wiper blades/, "an unticked watch item is not quoted");
  assert.equal(state().documentMode, "estimate");
  assert.ok(state().inspectionDoneAt);
  assert.deepEqual(state().estimate.lines.map((l) => l.unitCents), [12000, 18200, 0], "his 30% on the AI's high side");
  assert.equal(doc.querySelector('.wo-tab[data-tab="document"] .wo-tab-panel').hidden, false, "lands on the estimate");

  // No AI for this shop: each pick still lands as a line he prices himself.
  fail = true;
  click(doc.querySelector('[data-tab-toggle="inspect"]'));
  const wipers = [...doc.querySelectorAll("[data-recommend-pick]")].find((box) => box.closest("label").textContent.includes("Wiper"));
  wipers.checked = true;
  wipers.dispatchEvent(new dom.Event("change", { bubbles: true }));
  click(doc.getElementById("recommendButton"));
  await settle(() => asked.length === 2 && state().estimate.lines.some((l) => /Wiper blades/.test(l.description)), "the hand-priced lines");
  const added = state().estimate.lines.find((l) => /Wiper blades/.test(l.description));
  assert.deepEqual([added.kind, added.quantity], ["labor", 0]);
});

test("phone: home 1-2-3, a client's profile, a vehicle's page, and appointments", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const base = { materials: [], receipts: [], timeEntries: [], eventHistory: [], suggestions: "", laborRateCents: 10000 };
  const ledger = { version: 1, jobs: [
    { ...base, id: "GMM-0001", customerName: "Kristy Thompson", customerPhone: "(406) 579-7582", vehicleYear: "2007", vehicleMake: "Ram", vehicleModel: "2500 HD",
      vehiclePlate: "", vehicleVin: "", vehicleOdometer: "201,400", agreedWork: "Head gasket", status: "invoiced", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
      invoice: { invoiceNumber: "GMM-INV-0001", totalCents: 328373, balanceDueCents: 328373, createdAt: "2026-12-02T10:00:00.000Z" } },
    { ...base, id: "GMM-0002", customerName: "Kristy Thompson", customerPhone: "4065797582", vehicleYear: "2007", vehicleMake: "Ram", vehicleModel: "2500 HD",
      vehiclePlate: "", vehicleVin: "3D7KS28A58G111393", vehicleOdometer: "203,050", agreedWork: "Oil change", status: "draft", createdAt: "2026-12-17T10:00:00.000Z", updatedAt: "2026-12-17T10:00:00.000Z",
      estimate: { status: "draft", lines: [{ id: "l1", kind: "labor", description: "Oil change", quantity: 1, unitCents: 10000 }], pricing: { laborPct: 0, partsMarkupPct: 0 } } },
    { ...base, id: "WEB-20991231-ABC123", customerName: "Ivan Gomez", customerPhone: "(561) 906-2317", vehicleMake: "GMC", vehicleModel: "Sierra 2500 HD",
      requestedDay: "2099-12-31", agreedWork: "Website request for 2099-12-31.", status: "draft", laborRateCents: 0, createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:00:00.000Z" }
  ] };
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(ledger)]]);
  const { dom, context } = boot({ store, cloud: new Map(), calls: [] });
  context.location.hash = "";
  const doc = dom.document;
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));

  await settle(() => doc.querySelectorAll(".job-card").length > 0, "the job cards");
  assert.deepEqual([...doc.querySelectorAll(".home-tab")].map((b) => b.textContent.replace(/\s+/g, " ").trim()),
    ["1 Clients & vehicles", "2 Job cards", "3 Appointments"]);

  click(doc.getElementById("boardModeCustomers"));
  await settle(() => doc.querySelectorAll(".client-row").length === 2, "the client list");
  const kristy = [...doc.querySelectorAll(".customer-card")].find((card) => /Kristy/.test(card.textContent));
  assert.match(kristy.querySelector(".client-row").textContent, /1 vehicle/, "two visits, one truck: VIN added later still matches");
  assert.match(kristy.querySelector(".client-row").textContent, /\$3,283\.73 due/);

  // Search narrows the list by plate, VIN or phone digits.
  const search = doc.getElementById("clientSearch");
  search.value = "111393";
  search.dispatchEvent(new dom.Event("input", { bubbles: true }));
  assert.deepEqual([...doc.querySelectorAll(".customer-card")].filter((card) => !card.hidden).map((card) => card.querySelector("h3").textContent), ["Kristy Thompson"]);
  search.value = "";
  search.dispatchEvent(new dom.Event("input", { bubbles: true }));

  click(kristy.querySelector("[data-client-open]"));
  await settle(() => doc.querySelector(".customer-card.is-open"), "her profile");
  const profile = () => doc.querySelector(".customer-card.is-open");
  assert.equal([...doc.querySelectorAll(".customer-card")].filter((card) => !card.hidden).length, 1, "only her profile shows");
  assert.match(profile().querySelector(".client-money").textContent, /\$3,283\.73\s*Invoiced[\s\S]*\$0\.00\s*Paid[\s\S]*\$3,283\.73\s*Due/);
  assert.match(profile().querySelector(".client-tabs").textContent, /Vehicles 1[\s\S]*Estimates 1[\s\S]*Invoices 1/);

  click(profile().querySelector('[data-client-tab="invoices"]'));
  await settle(() => /GMM-INV-0001/.test(profile().textContent), "her invoices");
  click(profile().querySelector('[data-client-tab="vehicles"]'));
  await settle(() => profile().querySelector("[data-vehicle-open]"), "her vehicles");
  click(profile().querySelector("[data-vehicle-open]"));
  await settle(() => profile().querySelector(".vehicle-page"), "the vehicle page");
  const page = profile().querySelector(".vehicle-page").textContent;
  assert.match(page, /2007 Ram 2500 HD/);
  assert.match(page, /3D7KS28A58G111393/, "the VIN, even though the first visit had none");
  assert.match(page, /203,050/, "the latest mileage");

  // + New job for this vehicle: the wizard opens with that car already picked.
  click(profile().querySelector("[data-client-newjob]"));
  await settle(() => doc.getElementById("jobDialog").open && !doc.getElementById("pickedCar").classList.contains("hidden"), "the prefilled wizard");
  assert.equal(doc.querySelector('#jobForm [name="customerName"]').value, "Kristy Thompson");
  assert.equal(doc.querySelector('#jobForm [name="vehicleVin"]').value, "3D7KS28A58G111393");
  doc.getElementById("jobDialog").close();

  click(doc.getElementById("boardModeAppointments"));
  await settle(() => !doc.getElementById("appointmentsGrid").classList.contains("hidden"), "appointments");
  const appointments = doc.getElementById("appointmentsGrid").textContent;
  assert.match(appointments, /Ivan Gomez/, "a website request waits under its day");
  assert.match(appointments, /Open Google Calendar/);
});

// ------------------------------------------------------- the paper he hands out

/** Catch what downloadBlob hands the browser, so the test can read the file. */
function catchDownloads(context) {
  const downloads = [];
  class CaptureURL extends URL {
    static createObjectURL(blob) { downloads.push(blob); return `blob:test/${downloads.length}`; }
    static revokeObjectURL() {}
  }
  context.URL = CaptureURL;
  context.File = globalThis.File;
  return downloads;
}

test("phone: the estimate and invoice print like his own paper (shop block, VIN, parts and labor tables, fine print, balance due)", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const settings = {
    rates: [{ id: "shop", name: "Shop rate", cents: 12000 }], defaultRateId: "shop", laborPct: 25, partsMarkupPct: 30,
    finePrint: "Machine shop costs are not included in this estimate.\nAll estimates are valid for seven (7) calendar days.",
    docHeader: "Test Shop LLC\n123 Main St\nBozeman, MT 59718"
  };
  const seed = structuredClone(SEED);
  Object.assign(seed.jobs[0], { vehicleVin: "3D7KS28A58G111393", vehicleOdometer: "182,000" });
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(seed)],
    [SETTINGS_KEY, JSON.stringify(settings)]]);
  const { dom, context } = boot({ store, cloud: new Map(), calls: [], extra: async (address) => (
    address.endsWith("/api/assistant/estimate") ? new Response(JSON.stringify(PRICED_RESULT), { status: 200 }) : null) });
  const downloads = catchDownloads(context);
  const doc = dom.document;
  const state = () => JSON.parse(store.get("gold-mobile-mechanic-phone-v1")).jobs[0];
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));

  await settle(() => doc.getElementById("estimateCard"), "the work order");
  assert.equal(doc.getElementById("estimateDocButton"), null, "no document button on an empty estimate");
  click(doc.getElementById("aiEstimateButton"));
  await settle(() => state().estimate?.lines?.length === 3 && doc.getElementById("estimateDocButton"), "the priced estimate");
  click(doc.getElementById("estimateDocButton"));
  await settle(() => downloads.length === 1, "the estimate download");
  const estimate = await downloads[0].text();

  assert.match(estimate, /<h1>Estimate GMM-EST-0007<\/h1>/);
  assert.match(estimate, /<strong>Test Shop LLC<\/strong><br>123 Main St<br>Bozeman, MT 59718/, "his shop block from the gear");
  assert.match(estimate, /3D7KS28A58G111393/, "VIN on the paper");
  assert.match(estimate, /182,000 mi/);
  assert.match(estimate, /<th>Qty<\/th><th>Description<\/th><th class="num">Price<\/th><th class="num">Amount<\/th>/, "parts table");
  assert.match(estimate, /<th>Hrs\.<\/th><th>Labor<\/th><th class="num">Rate<\/th><th class="num">Amount<\/th>/, "labor table");
  assert.match(estimate, /Oil filter housing<\/td><td class="num">\$182\.00<\/td><td class="num">\$182\.00/, "part at his price, markup already in");
  assert.match(estimate, /3\.1 hrs\.<\/td><td><strong>Oil filter housing gasket<\/strong><\/td><td class="num">\$120\.00<\/td><td class="num">\$372\.00/);
  assert.match(estimate, /Machine shop costs are not included in this estimate\.\nAll estimates are valid for seven \(7\) calendar days\./, "his fine print, his words");
  assert.match(estimate, /<span>Items<\/span><span>\$182\.00<\/span>[\s\S]*<span>Labor<\/span><span>\$372\.00<\/span>[\s\S]*<span>Subtotal<\/span>[\s\S]*class="total"><span>Total<\/span>/);
  assert.doesNotMatch(estimate, /\$140\.00/, "his parts cost never prints");
  assert.doesNotMatch(estimate, /what you make|markup|bookHours|costCents/i, "nothing owner-only on the customer's paper");
  assert.doesNotMatch(estimate, /Balance Due/, "an estimate has no balance yet");

  // A filed invoice keeps the header and fine print it was filed with, even
  // after he changes the gear; Paid counts the deposit and the payments.
  const filed = structuredClone(SEED);
  Object.assign(filed.jobs[0], {
    status: "invoiced", vehicleVin: "1FTFW1ET5DFC10312", agreedWork: "Replace oil filter housing",
    quotedLines: [{ description: "Oil filter housing", kind: "part", quantity: 1, unitCents: 18200 }],
    payments: [{ id: "pay-1", kind: "payment", amountCents: 5000, method: "cash", date: "2026-12-20" }],
    invoice: {
      invoiceNumber: "GMM-INV-0007", createdAt: "2026-12-20T17:00:00.000Z", workSeconds: 7200,
      timedLaborCents: 24000, baseLaborCents: 24000, laborAdjustmentCents: 0, laborCents: 24000, materialsCents: 0,
      quotedCents: 18200, quotedLines: [{ description: "Oil filter housing", kind: "part", quantity: 1, unitCents: 18200, amountCents: 18200 }],
      flatLabor: false, shopSuppliesCents: 0, discountCents: 0, taxCents: 0, totalCents: 42200,
      depositCents: 10000, balanceDueCents: 32200, finePrint: "Filed fine print.", docHeader: "Filed Shop\n1 Old Rd"
    }
  });
  const store2 = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(filed)],
    [SETTINGS_KEY, JSON.stringify({ ...settings, docHeader: "New Shop Name", finePrint: "New fine print." })]]);
  const second = boot({ store: store2, cloud: new Map(), calls: [] });
  const downloads2 = catchDownloads(second.context);
  const doc2 = second.dom.document;
  await settle(() => doc2.getElementById("downloadInvoiceButton"), "the filed invoice");
  doc2.getElementById("downloadInvoiceButton").dispatchEvent(new second.dom.Event("click", { bubbles: true }));
  await settle(() => downloads2.length === 1, "the invoice download");
  const invoice = await downloads2[0].text();

  assert.match(invoice, /<h1>Invoice GMM-INV-0007<\/h1>/);
  assert.match(invoice, /<strong>Filed Shop<\/strong><br>1 Old Rd/, "the header it was filed with");
  assert.match(invoice, /Filed fine print\./);
  assert.doesNotMatch(invoice, /New Shop Name|New fine print/, "a gear change never rewrites a filed bill");
  assert.match(invoice, /1FTFW1ET5DFC10312/);
  assert.match(invoice, /class="qr"[\s\S]*Scan to view online/, "scan-to-view code top right");
  assert.match(invoice, /2 hrs\.<\/td><td><strong>[^<]+<\/strong><small>Replace oil filter housing<\/small><\/td><td class="num">\$120\.00<\/td><td class="num">\$240\.00/);
  assert.match(invoice, /<span>Items<\/span><span>\$182\.00<\/span>[\s\S]*<span>Labor<\/span><span>\$240\.00<\/span>[\s\S]*<span>Subtotal<\/span><span>\$422\.00<\/span>[\s\S]*<span>Total<\/span><span>\$422\.00<\/span>[\s\S]*<span>Paid<\/span><span>\$150\.00<\/span>[\s\S]*class="due"><span>Balance Due<\/span><span>\$272\.00<\/span>/);
});

test("phone: Finish invoice checks first, then files the bill with the invoice fine print when he set one", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const settings = {
    rates: [{ id: "shop", name: "Shop rate", cents: 12000 }], defaultRateId: "shop", laborPct: 0, partsMarkupPct: 0,
    finePrint: "Estimate terms: valid seven (7) days.", invoiceFinePrint: "Invoice terms: 30-day warranty."
  };
  const store = new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(SEED)],
    [SETTINGS_KEY, JSON.stringify(settings)]]);
  const { dom } = boot({ store, cloud: new Map(), calls: [] });
  const doc = dom.document;
  const state = () => JSON.parse(store.get("gold-mobile-mechanic-phone-v1")).jobs[0];
  const click = (el) => el.dispatchEvent(new dom.Event("click", { bubbles: true }));

  await settle(() => doc.getElementById("clockOutButton"), "the work order");
  const finish = doc.getElementById("clockOutButton");
  assert.equal(finish.textContent.trim(), "Finish invoice");
  assert.equal(finish.hasAttribute("disabled"), false, "tappable on a job never clocked in");
  click(finish);
  assert.equal(doc.getElementById("finishCheckDialog").open, true, "it checks before it files");
  assert.match(doc.getElementById("finishCheckBody").textContent, /Everything required is filled in/);
  assert.match(doc.getElementById("finishCheckBody").textContent, /labor will be \$0/);
  click(doc.getElementById("finishCheckFile"));
  await settle(() => state().status === "invoiced", "the filed invoice");
  assert.equal(state().invoice.finePrint, "Invoice terms: 30-day warranty.", "the invoice's own terms, not the estimate's");
  assert.doesNotMatch(doc.body.textContent, /Finish Project/, "no button name that no longer exists");

  // Blank invoice terms fall back to the estimate fine print.
  const plain = boot({ store: new Map([["gmm-sync-token", "test-device.signature"], ["gold-mobile-mechanic-phone-v1", JSON.stringify(SEED)],
    [SETTINGS_KEY, JSON.stringify({ ...settings, invoiceFinePrint: "  " })]]), cloud: new Map(), calls: [] });
  const doc2 = plain.dom.document;
  await settle(() => doc2.getElementById("clockOutButton"), "the second work order");
  doc2.getElementById("clockOutButton").dispatchEvent(new plain.dom.Event("click", { bubbles: true }));
  doc2.getElementById("finishCheckFile").dispatchEvent(new plain.dom.Event("click", { bubbles: true }));
  await settle(() => plain.context.localStorage.getItem("gold-mobile-mechanic-phone-v1")?.includes('"status":"invoiced"'), "the second filed invoice");
  const filed = JSON.parse(plain.context.localStorage.getItem("gold-mobile-mechanic-phone-v1")).jobs[0];
  assert.equal(filed.invoice.finePrint, "Estimate terms: valid seven (7) days.");
});
