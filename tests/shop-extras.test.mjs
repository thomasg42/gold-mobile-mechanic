/**
 * Shop extras: inspection, discount, payments ledger, billing statuses,
 * owner-only profit, invoice QR, service reminders and the customer CSV.
 *
 * Three layers: the pure functions in docs/shop-extras.js, the customer
 * portal feed in sync-worker/index.ts, and docs/app.js driven in a real DOM
 * with shop-extras.js loaded the way index.html loads it.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { TEST_PIN, authHeader } from "./pair-helper.mjs";

const root = new URL("../", import.meta.url);
const DOCS = fileURLToPath(new URL("docs/", root)).replace(/\/$/, "");
const DAY = 86400000;

let parseHTML;
try {
  ({ parseHTML } = await import("linkedom"));
} catch {
  parseHTML = null;
}

function loadExtras() {
  const context = { console };
  context.window = context;
  vm.createContext(context);
  for (const file of ["vendor/qrcode/qrcode.js", "shop-extras.js"]) {
    vm.runInContext(readFileSync(`${DOCS}/${file}`, "utf8"), context, { filename: file });
  }
  return context.ShopExtras;
}

const X = loadExtras();
let seq = 0;
const makeId = () => `id-${++seq}`;

// ------------------------------------------------------------------ inspection

test("inspection keeps ratings, fills the rest good, and never duplicates estimate lines", () => {
  const blank = X.normalizeInspection(null);
  assert.ok(blank.items.length >= 20, "a real walkaround list");
  assert.ok(blank.items.every((item) => item.rating === ""));

  const rated = X.normalizeInspection({ items: [
    { id: "front-brake-pads", rating: "poor", note: "2mm left" },
    { id: "wiper-blades", rating: "fair" },
    { id: "made-up-item", rating: "poor" },
    { id: "horn", rating: "explode", photo: "javascript:alert(1)" }
  ] });
  assert.equal(rated.items.length, blank.items.length, "unknown ids are dropped, never appended");
  assert.equal(rated.items.find((i) => i.id === "horn").rating, "", "an unknown rating is not kept");
  assert.equal(rated.items.find((i) => i.id === "horn").photo, "", "only image data URLs survive as photos");

  const all = X.markAllGood(rated);
  const sum = X.inspectionSummary(all);
  assert.equal(sum.poor, 1);
  assert.equal(sum.fair, 1);
  assert.equal(sum.unrated, 0);

  const lines = X.poorItemsToEstimateLines(all, [], makeId);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].description, "Front brake pads: 2mm left");
  assert.equal(lines[0].unitCents, 0, "the mechanic prices it, not the app");
  assert.equal(X.poorItemsToEstimateLines(all, lines, makeId).length, 0, "a second tap adds nothing");

  const portal = X.portalInspection({ items: [{ id: "front-brake-pads", rating: "poor", note: "2mm", photo: "data:image/jpeg;base64,AAAA" }] });
  assert.deepEqual(Object.keys(portal.items[0]).sort(), ["group", "label", "note", "rating"]);
  assert.equal(X.portalInspection(null), null);
});

// -------------------------------------------------------------------- discount

test("discount is capped at the subtotal and accepts dollars or percent", () => {
  assert.equal(X.discountCents(10000, { kind: "amount", value: 2500 }), 2500);
  assert.equal(X.discountCents(10000, { kind: "percent", value: 10 }), 1000);
  assert.equal(X.discountCents(10000, { kind: "percent", value: 400 }), 10000);
  assert.equal(X.discountCents(1000, { kind: "amount", value: 5000 }), 1000);
  assert.equal(X.discountCents(1000, { kind: "amount", value: -50 }), 0);
  assert.equal(X.discountCents(1000, undefined), 0);
});

// ---------------------------------------------------------- payments & status

test("payments, refunds and voided rows produce the right balance and status", () => {
  const filed = new Date("2026-11-01T12:00:00Z").getTime();
  const job = (over = {}) => ({
    status: "invoiced",
    invoice: { createdAt: new Date(filed).toISOString(), totalCents: 30000, balanceDueCents: 25000 },
    ...over
  });

  assert.equal(X.billingState({ status: "completed" }), "");
  assert.equal(X.billingState(job(), filed + 1000), "unpaid", "due on receipt is not past due the same day");
  assert.equal(X.billingState(job(), filed + 2 * DAY), "past_due");
  assert.equal(X.billingState(job({ termsDays: 30 }), filed + 10 * DAY), "unpaid");
  assert.equal(X.billingState(job({ termsDays: 30 }), filed + 32 * DAY), "past_due");

  const partial = job({ payments: [{ id: "p1", amountCents: 10000, method: "Cash" }] });
  assert.equal(X.invoiceBalance(partial).balanceCents, 15000, "starts from the balance after deposit");
  assert.equal(X.billingState(partial, filed + 1000), "partial");

  const paid = job({ payments: [{ id: "p1", amountCents: 10000 }, { id: "p2", amountCents: 15000 }] });
  assert.equal(X.billingState(paid, filed + 90 * DAY), "paid", "paid is never past due");

  const refunded = job({ payments: [...paid.payments, { id: "r1", kind: "refund", amountCents: 5000 }] });
  assert.equal(X.invoiceBalance(refunded).balanceCents, 5000);

  const voidedRow = job({ payments: [{ id: "p1", amountCents: 25000, voided: true }] });
  assert.equal(X.invoiceBalance(voidedRow).balanceCents, 25000, "a removed payment counts for nothing");

  assert.equal(X.billingState(job({ billingFlag: "warranty" }), filed + 90 * DAY), "warranty");
  assert.equal(X.billingState(job({ billingFlag: "void" })), "void");
  assert.equal(X.billingState(job({ billingFlag: "nonsense" }), filed + 1000), "unpaid");

  assert.ok(X.matchesFilter(partial, "unpaid", filed + 1000));
  assert.ok(X.matchesFilter(job(), "unpaid", filed + 2 * DAY), "past due is still owed");
  assert.ok(!X.matchesFilter(paid, "unpaid", filed));
  assert.ok(X.matchesFilter(paid, "paid", filed));
});

// ---------------------------------------------------------------------- profit

test("profit is billed-before-tax minus receipt cost", () => {
  const p = X.profitFigures({}, { totalCents: 11000, taxCents: 1000, materialsCents: 4000 });
  assert.deepEqual({ ...p }, { beforeTaxCents: 10000, partsCostCents: 4000, keptCents: 6000 });
});

// -------------------------------------------------------------------------- QR

test("the invoice QR is an SVG made on the phone", () => {
  const svg = X.qrSvg("https://thomasg42.github.io/gold-mobile-mechanic-app/portal.html#customer/abc123");
  assert.match(svg, /^<svg[^>]+viewBox="0 0 (\d+) \1"/);
  const size = Number(svg.match(/viewBox="0 0 (\d+)/)[1]) - 8;
  assert.ok(size >= 25 && (size - 21) % 4 === 0, `a valid QR size, got ${size}`);
  assert.ok((svg.match(/h1v1h-1z/g) || []).length > 200, "has dark modules");
  assert.doesNotMatch(svg, /https?:\/\/(?!www\.w3\.org)/, "the link is encoded, not loaded from anywhere");
  assert.equal(X.qrSvg(""), "");
});

// ------------------------------------------------------------------- reminders

test("service reminders surface when due, skip done and far-off ones", () => {
  const now = new Date("2026-11-24T12:00:00Z").getTime();
  const jobs = [
    { id: "J1", customerName: "Ada", serviceReminders: [
      { id: "a", label: "Oil change", dueDate: "2026-11-20" },
      { id: "b", label: "Brake check", dueDate: "2027-06-01" },
      { id: "c", label: "Done one", dueDate: "2026-11-01", done: true },
      { id: "d", label: "Tires", dueMiles: 90000 }
    ] },
    { id: "J2", archived: true, serviceReminders: [{ id: "e", label: "Hidden", dueDate: "2026-11-25" }] },
    { id: "J3", customerName: "Bo", serviceReminders: [{ id: "f", label: "Coolant", dueDate: "2026-12-10" }, { id: "g", label: "", dueDate: "2026-12-01" }] }
  ];
  const due = X.remindersDue(jobs, now);
  assert.deepEqual(Array.from(due, (r) => r.label), ["Oil change", "Coolant", "Tires"]);
  assert.equal(due[0].overdue, true);
  assert.equal(due[1].overdue, false);
});

// ------------------------------------------------------------------------- CSV

test("customer CSV totals real invoices and defuses spreadsheet formulas", () => {
  const jobs = {
    A: { id: "A", status: "invoiced", invoice: { totalCents: 10000, balanceDueCents: 10000 }, payments: [{ id: "p", amountCents: 4000 }] },
    B: { id: "B", status: "invoiced", billingFlag: "void", invoice: { totalCents: 99900, balanceDueCents: 99900 } },
    C: { id: "C", status: "draft" }
  };
  const csv = X.customersCsv([{ name: "=HYPERLINK(\"x\")", phones: ["406"], vehicles: ["2012 Chevy, Cruze"], jobs: [jobs.A, jobs.B, jobs.C] }], jobs);
  const [header, row] = csv.trim().split("\r\n");
  assert.equal(header, "Customer,Phones,Vehicles,Jobs,Invoiced total,Balance owed");
  assert.match(row, /^"'=HYPERLINK\(""x""\)",406,"2012 Chevy, Cruze",3,100\.00,60\.00$/);
});

// -------------------------------------------------------------- portal feed

test("the portal publishes inspection ratings and payments, never photos or payment notes", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("sync-worker/index.ts", root))],
    bundle: true, write: false, format: "esm", logLevel: "silent"
  });
  const worker = (await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`)).default;
  const db = new DatabaseSync(":memory:");
  const dir = fileURLToPath(new URL("sync-worker/migrations/", root));
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    for (const sql of readFileSync(`${dir}${f}`, "utf8").split(";").map((s) => s.trim()).filter(Boolean)) db.exec(sql);
  }
  const isRead = (sql) => /^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql);
  const env = {
    OWNER_PIN: TEST_PIN,
    DB: {
      prepare(sql) {
        let params = [];
        const stmt = {
          bind(...v) { params = v; return stmt; },
          async first() { return db.prepare(sql).all(...params)[0] ?? null; },
          async all() { return { results: db.prepare(sql).all(...params), success: true }; },
          async run() {
            if (isRead(sql)) return { results: db.prepare(sql).all(...params), success: true };
            return { success: true, meta: db.prepare(sql).run(...params) };
          }
        };
        return stmt;
      },
      async batch(list) { return Promise.all(list.map((s) => s.run())); }
    }
  };
  const call = (path, { method = "GET", body } = {}) => worker.fetch(new Request(`https://sync.example.com${path}`, {
    method,
    headers: { Origin: "https://thomasg42.github.io", "Content-Type": "application/json", ...authHeader() },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);

  const base = {
    customerName: "Ada Lin", customerPhone: "406 555 0199", status: "invoiced",
    vehicleYear: "2019", vehicleMake: "Toyota", vehicleModel: "Camry", eventHistory: [],
    updatedAt: "2026-11-20T18:00:01.000Z"
  };
  await call("/api/jobs/GMM-0101", { method: "PUT", body: { ...base, id: "GMM-0101",
    invoice: { invoiceNumber: "GMM-INV-0101", createdAt: "2026-11-20T18:00:00.000Z", totalCents: 30000, balanceDueCents: 25000, discountCents: 2000 },
    payments: [
      { id: "p1", amountCents: 10000, method: "Card", note: "last four 4242" },
      { id: "p2", amountCents: 9999, voided: true },
      { id: "r1", kind: "refund", amountCents: 1000 }
    ],
    paymentLink: { url: "https://buy.stripe.com/test_live", invoiceCents: 16000 },
    inspection: { items: [
      { id: "front-brake-pads", group: "Brakes", label: "Front brake pads", rating: "poor", note: "2mm left", photo: "data:image/jpeg;base64,SECRETPHOTO" },
      { id: "horn", label: "Horn", rating: "" }
    ] }
  } });
  await call("/api/jobs/GMM-0102", { method: "PUT", body: { ...base, id: "GMM-0102", billingFlag: "void",
    paymentLink: { url: "https://buy.stripe.com/test_void", invoiceCents: 50000 },
    updatedAt: "2026-11-21T18:00:01.000Z",
    invoice: { invoiceNumber: "GMM-INV-0102", createdAt: "2026-11-21T18:00:00.000Z", totalCents: 50000, balanceDueCents: 50000 } } });

  const listing = await (await call("/api/portal/customers")).json();
  const profile = await (await call(`/api/portal/customers/${listing.customers[0].id}`)).json();
  const [voided, main] = profile.customer.invoices;

  assert.equal(main.balanceDueCents, 16000, "25000 − 10000 paid + 1000 refunded");
  assert.equal(main.paidCents, 9000);
  assert.equal(main.discountCents, 2000);
  assert.equal(main.voided, false);
  assert.equal(main.payUrl, "https://buy.stripe.com/test_live", "Pay Now shows when the link matches what is owed");
  assert.deepEqual(main.inspection, [{ group: "Brakes", label: "Front brake pads", rating: "poor", note: "2mm left" }]);
  assert.equal(voided.voided, true);
  assert.equal(voided.balanceDueCents, 0);
  assert.equal(voided.payUrl, "", "a void invoice never shows Pay Now");

  const text = JSON.stringify(profile);
  assert.doesNotMatch(text, /SECRETPHOTO|4242|billingFlag|"payments"/);
});

// ------------------------------------------------------- app.js in a real DOM

function boot({ store, cloud, hash = "" }) {
  const { window: dom } = parseHTML(readFileSync(`${DOCS}/index.html`, "utf8"));
  for (const dialog of dom.document.querySelectorAll("dialog")) {
    dialog.showModal = function showModal() { this.open = true; };
    dialog.close = function close() { this.open = false; };
  }
  const puts = [];
  const context = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval, queueMicrotask,
    crypto: { randomUUID: () => `id-${Math.random().toString(36).slice(2, 12)}`, getRandomValues: (a) => a },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    indexedDB: { open: () => ({ set onerror(_f) {}, set onsuccess(_f) {}, set onupgradeneeded(_f) {} }) },
    navigator: { onLine: true },
    Headers: globalThis.Headers, Request: globalThis.Request, Response: globalThis.Response,
    Blob: globalThis.Blob, URL: globalThis.URL, FormData: class { get() { return null; } },
    Event: dom.Event, CustomEvent: dom.CustomEvent, Image: class {},
    document: dom.document, confirm: () => true, alert: () => {},
    fetch: async (url, options = {}) => {
      const address = String(url);
      const method = options.method || "GET";
      if (address.endsWith("/api/jobs") && method === "GET") {
        return new Response(JSON.stringify({ jobs: [...cloud.values()] }), { status: 200 });
      }
      if (/\/api\/jobs\/[^/]+$/.test(address) && method === "PUT") {
        const job = JSON.parse(options.body);
        puts.push(job);
        cloud.set(job.id, job);
        return new Response(JSON.stringify({ job }), { status: 200 });
      }
      return new Response(JSON.stringify({ recorded: true }), { status: 200 });
    }
  };
  context.window = context;
  context.self = context;
  context.location = { hash, origin: "https://thomasg42.github.io", pathname: "/gmm/index.html" };
  context.addEventListener = () => {};
  context.scrollTo = () => {};
  context.matchMedia = () => ({ matches: false, addEventListener() {} });
  vm.createContext(context);
  for (const file of ["sync-auth.js", "vendor/qrcode/qrcode.js", "shop-extras.js", "app.js"]) {
    vm.runInContext(readFileSync(`${DOCS}/${file}`, "utf8"), context, { filename: file });
  }
  return { dom, context, puts };
}

const settle = async (until) => {
  for (let i = 0; i < 300; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    if (!until || until()) return;
  }
  if (until) throw new Error("timed out waiting for the app to settle");
};

const sampleJob = (over = {}) => ({
  id: "GMM-0201", customerName: "Test Customer", customerPhone: "", status: "invoiced",
  vehicleYear: "2015", vehicleMake: "Ford", vehicleModel: "F-150", laborRateCents: 10000,
  receipts: [], materials: [], timeEntries: [], eventHistory: [],
  createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z",
  invoice: { invoiceNumber: "GMM-INV-0201", createdAt: new Date().toISOString(), laborCents: 20000, materialsCents: 0, totalCents: 20000, balanceDueCents: 20000 },
  ...over
});

test("a filed invoice records a partial payment, then paid in full, and the board filters by it", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const job = sampleJob();
  const store = new Map([
    ["gmm-sync-token", "test-device.signature"],
    ["gold-mobile-mechanic-phone-v1", JSON.stringify({ jobs: [job] })]
  ]);
  const cloud = new Map([[job.id, job]]);
  const { dom, puts } = boot({ store, cloud, hash: `#job/${job.id}` });
  const doc = dom.document;
  await settle(() => doc.getElementById("paymentsCard"));

  assert.ok(doc.getElementById("inspectionCard"), "inspection card renders on the job");
  assert.ok(doc.getElementById("remindersCard"), "reminders card renders on the job");
  assert.match(doc.getElementById("paymentsCard").textContent, /\$200\.00 owed/);

  doc.getElementById("paymentAmountInput").value = "50";
  doc.getElementById("paymentNoteInput").value = "keep this until recorded";
  doc.getElementById("reminderLabelInput").value = "next visit";
  const old = doc.getElementById("paymentsCard");
  doc.getElementById("termsSelect").dispatchEvent(new dom.Event("change", { bubbles: true }));
  await settle(() => doc.getElementById("paymentsCard") !== old);
  assert.equal(doc.getElementById("paymentAmountInput").value, "50");
  assert.equal(doc.getElementById("paymentNoteInput").value, "keep this until recorded");
  doc.querySelector('[data-payment-add="payment"]').dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => /\$150\.00 owed/.test(doc.getElementById("paymentsCard")?.textContent || ""));
  assert.match(doc.getElementById("paymentsCard").textContent, /Part paid/);
  assert.equal(doc.getElementById("paymentAmountInput").value, "");
  assert.equal(doc.getElementById("paymentNoteInput").value, "");
  assert.equal(doc.getElementById("reminderLabelInput").value, "next visit");

  doc.querySelector("[data-payment-mark-paid]").dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => /\$0\.00 owed/.test(doc.getElementById("paymentsCard")?.textContent || ""));
  await settle(() => puts.some((p) => (p.payments || []).length === 2));
  const synced = puts.at(-1);
  assert.deepEqual(synced.payments.map((p) => p.amountCents), [5000, 15000], "both payments reach the cloud");

  // Back to the board: Paid filter keeps it, Owed filter hides it.
  doc.getElementById("backButton").dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => doc.querySelector("[data-billing-filter]"));
  doc.querySelector('[data-billing-filter="unpaid"]').dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => /No jobs in this filter/.test(doc.getElementById("jobGrid").textContent));
  doc.querySelector('[data-billing-filter="paid"]').dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => doc.querySelector('#jobGrid [data-job-id="GMM-0201"]'));
});

test("an open job takes an inspection rating, a reminder and a discount that lowers the running total", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  const job = sampleJob({ id: "GMM-0202", status: "clocked_out", invoice: undefined, manualWorkSeconds: 7200, taxRatePct: 10 });
  const store = new Map([
    ["gmm-sync-token", "test-device.signature"],
    ["gold-mobile-mechanic-phone-v1", JSON.stringify({ jobs: [job] })]
  ]);
  const cloud = new Map([[job.id, job]]);
  const { dom, puts } = boot({ store, cloud, hash: `#job/${job.id}` });
  const doc = dom.document;
  await settle(() => doc.getElementById("inspectionCard"));

  assert.match(doc.getElementById("runningInvoiceFigures").textContent, /\$220\.00/, "200 labor + 10% tax");

  doc.querySelector('[data-inspect-id="front-brake-pads"] [data-inspect-rate="poor"]').dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => doc.querySelector('[data-inspect-id="front-brake-pads"] .inspect-poor.is-on'));
  await settle(() => puts.some((p) => p.inspection?.items?.some((i) => i.id === "front-brake-pads" && i.rating === "poor")));

  doc.getElementById("discountValueInput").value = "10";
  // linkedom has no select.value setter; choose the option the way a tap does.
  for (const option of doc.getElementById("discountKindSelect").options) {
    if (option.value === "percent") option.setAttribute("selected", ""); else option.removeAttribute("selected");
  }
  doc.getElementById("discountKindSelect").dispatchEvent(new dom.Event("change", { bubbles: true }));
  await settle(() => /\$198\.00/.test(doc.getElementById("runningInvoiceFigures").textContent));
  assert.match(doc.getElementById("runningInvoiceFigures").textContent, /Discount · −\$20\.00/, "discount comes off before tax");

  doc.getElementById("reminderLabelInput").value = "Oil change";
  doc.getElementById("reminderDateInput").value = "2026-12-01";
  doc.querySelector("[data-reminder-add]").dispatchEvent(new dom.Event("click", { bubbles: true }));
  await settle(() => puts.some((p) => (p.serviceReminders || []).some((r) => r.label === "Oil change")));
});

test("rating inspection items one after another never snaps a section shut", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  // Thomas 2026-12-18: tapping the first or second rating closed the section, so he had to reopen it for every item.
  const job = sampleJob({ id: "GMM-0303", status: "clocked_out", invoice: undefined, manualWorkSeconds: 3600 });
  const store = new Map([
    ["gmm-sync-token", "test-device.signature"],
    ["gold-mobile-mechanic-phone-v1", JSON.stringify({ jobs: [job] })]
  ]);
  const { dom } = boot({ store, cloud: new Map([[job.id, job]]), hash: `#job/${job.id}` });
  const doc = dom.document;
  await settle(() => doc.getElementById("inspectionCard"));
  const X = dom.window.ShopExtras || globalThis.ShopExtras;
  const groups = [...doc.querySelectorAll("[data-inspect-group]")].map((el) => el.dataset.inspectGroup);
  assert.ok(groups.length >= 3, "several inspection sections");
  let taps = 0;
  for (const group of groups) {
    const ids = [...doc.querySelectorAll(`[data-inspect-group="${group}"] [data-inspect-id]`)].map((el) => el.dataset.inspectId);
    for (const id of ids) {
      const section = () => doc.querySelector(`[data-inspect-group="${group}"]`);
      assert.ok(section().hasAttribute("open"), `${group} is open before rating ${id}`);
      doc.querySelector(`[data-inspect-id="${id}"] [data-inspect-rate="good"]`).dispatchEvent(new dom.Event("click", { bubbles: true }));
      await settle(() => doc.querySelector(`[data-inspect-id="${id}"] .inspect-good.is-on`));
      taps += 1;
      const stillUnrated = doc.querySelectorAll(`[data-inspect-group="${group}"] [data-inspect-id] .inspect-pill.is-on`).length < ids.length;
      if (stillUnrated) assert.ok(section().hasAttribute("open"), `${group} stays open after rating ${id}`);
    }
  }
  assert.ok(taps >= 6, "walked the whole checklist without reopening anything");
});

// ------------------------------------------- text, Pay Now, fleet, statement

test("text-the-invoice opens Messages with the link written, and Pay Now only matches what is owed", () => {
  const job = {
    customerName: "Dana Ruiz", customerPhone: "(435) 531-0000", vehicleYear: "2019", vehicleMake: "Ford", vehicleModel: "F-250",
    status: "invoiced", invoice: { totalCents: 20000, balanceDueCents: 20000 },
    paymentLink: { url: "https://buy.stripe.com/test_1", invoiceCents: 20000 }
  };
  assert.equal(X.payNowUrl(job), "https://buy.stripe.com/test_1");
  const body = X.invoiceTextBody(job, "Birdie's", "https://x.github.io/portal.html#customer/abc");
  assert.match(body, /^Hi Dana, this is Birdie's\. Your invoice for the 2019 Ford F-250 is ready\./);
  assert.match(body, /Balance due: \$200\.00\./);
  assert.match(body, /View it here: https:\/\/x\.github\.io\/portal\.html#customer\/abc/);
  assert.match(body, /Pay by card: https:\/\/buy\.stripe\.com\/test_1/);
  const href = X.smsHref(job.customerPhone, body);
  assert.match(href, /^sms:\+14355310000\?&body=Hi%20Dana/);
  assert.match(X.smsHref("", "x"), /^sms:\?&body=x$/, "no number still opens Messages");

  const partPaid = { ...job, payments: [{ id: "p", amountCents: 5000 }] };
  assert.equal(X.payNowUrl(partPaid), "", "a link for the old amount would overcharge");
  assert.doesNotMatch(X.invoiceTextBody(partPaid, "B", ""), /Pay by card/);
  assert.equal(X.payNowUrl({ ...job, billingFlag: "void" }), "");
  assert.equal(X.payNowUrl({ ...job, paymentLink: { url: "https://evil.example/pay", invoiceCents: 20000 } }), "");
});

test("fleet view lists each unit once and totals what the fleet owes; the statement prints it", () => {
  const jobs = [
    { id: "1", vehicleUnit: "12", vehicleMake: "Ford", vehicleModel: "F-250", status: "invoiced",
      invoice: { invoiceNumber: "BFS-INV-1", createdAt: "2026-11-01T00:00:00Z", totalCents: 30000, balanceDueCents: 30000 },
      payments: [{ id: "p", amountCents: 10000 }] },
    { id: "2", vehicleUnit: "12", vehicleMake: "Ford", vehicleModel: "F-250", status: "invoiced",
      invoice: { invoiceNumber: "BFS-INV-2", createdAt: "2026-11-10T00:00:00Z", totalCents: 5000, balanceDueCents: 5000 } },
    { id: "3", vehicleUnit: "7", vehicleMake: "Ram", vehicleModel: "2500", status: "invoiced", billingFlag: "void",
      invoice: { invoiceNumber: "BFS-INV-3", createdAt: "2026-11-11T00:00:00Z", totalCents: 99900, balanceDueCents: 99900 } },
    { id: "4", vehicleUnit: "9", vehicleMake: "Chevy", vehicleModel: "Silverado", status: "in_progress" }
  ];
  const sum = X.fleetSummary(jobs);
  assert.deepEqual(Array.from(sum.units), ["Unit 12 · Ford F-250", "Unit 7 · Ram 2500", "Unit 9 · Chevy Silverado"]);
  assert.equal(sum.owedCents, 25000);
  assert.equal(sum.openInvoices, 2);
  assert.equal(sum.invoicedCents, 35000, "void is not billed");

  const html = X.statementHtml("Acme <Logging>", jobs, { name: "Birdie's", accent: "#E8631C" });
  assert.match(html, /Total owed: \$250\.00/);
  assert.match(html, /BFS-INV-1[\s\S]*BFS-INV-2/, "oldest first");
  assert.doesNotMatch(html, /BFS-INV-3/, "a void invoice is left off");
  assert.match(html, /Acme &lt;Logging&gt;/);
});

test("the sign-in card keeps the phone signed in, or only for this session when unticked", { skip: parseHTML ? false : "linkedom is not installed" }, async () => {
  for (const stay of [true, false]) {
    const { window: dom } = parseHTML("<!doctype html><html><body></body></html>");
    const local = new Map();
    const session = new Map();
    const store = (map) => ({ getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) });
    const context = {
      console, setTimeout, clearTimeout, Headers, Response, JSON,
      document: dom.document, Event: dom.Event,
      localStorage: store(local), sessionStorage: store(session),
      crypto: { randomUUID: () => "dev-1" },
      SHOP_BRAND: { name: "Birdie's Fleet Service", monogram: "B", invoiceAccent: "#E8631C" },
      fetch: async (url, options = {}) => {
        if (String(url).endsWith("/api/health")) return new Response(JSON.stringify({ locked: true }));
        if (String(url).endsWith("/api/pair")) {
          return JSON.parse(options.body).pin === "4321"
            ? new Response(JSON.stringify({ token: "tok.sig" }))
            : new Response(JSON.stringify({ error: "Wrong PIN." }), { status: 401 });
        }
        return new Response("{}");
      }
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(readFileSync(`${DOCS}/sync-auth.js`, "utf8"), context);

    const signing = context.GMMAuth.signInOnOpen();
    const doc = dom.document;
    const submit = async (pin) => {
      for (let i = 0; i < 100 && !doc.getElementById("signInForm"); i += 1) await new Promise((r) => setTimeout(r, 2));
      assert.match(doc.getElementById("signInTitle").textContent, /Birdie's Fleet Service/, "the shop's own name");
      doc.getElementById("signInPin").value = pin;
      // linkedom has no checkbox state; a browser reads the "checked" attribute.
      doc.getElementById("signInStay").checked = stay;
      doc.getElementById("signInForm").dispatchEvent(new dom.Event("submit", { cancelable: true }));
      await new Promise((r) => setTimeout(r, 5));
    };
    await submit("0000");
    assert.match(doc.getElementById("signInError")?.textContent || "", /Wrong PIN/, "a wrong PIN asks again on the same card");
    await submit("4321");
    assert.equal(await signing, true);
    assert.equal(local.get("gmm-sync-token") || "", stay ? "tok.sig" : "");
    assert.equal(session.get("gmm-sync-token") || "", stay ? "" : "tok.sig");
    assert.equal(context.GMMAuth.isPaired(), true);
    context.GMMAuth.signOut();
    assert.equal(context.GMMAuth.isPaired(), false, "sign out forgets this phone");
  }
});
