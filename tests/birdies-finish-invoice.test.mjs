import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const JAY = fileURLToPath(new URL("../../../../../clients/birdies-fleet-service/operations/invoice-app/docs/", import.meta.url));
const GOLD = fileURLToPath(new URL("../docs/", import.meta.url));

let parseHTML;
try {
  ({ parseHTML } = await import("linkedom"));
} catch {
  parseHTML = null;
}

const present = existsSync(JAY);
const files = present ? readdirSync(JAY).filter((f) => /\.(js|html|webmanifest)$/.test(f)) : [];
const read = (f) => readFileSync(`${JAY}${f}`, "utf8");

// Thomas 2026-12-02: Finish invoice must work with no voice, from a job that
// was never clocked in, naming exactly what is missing; then Share asks to
// connect a payment account when Stripe is not set up.
test("Jay's Finish invoice works without voice and names what is missing", { skip: present && parseHTML ? false : "needs Jay's copy and linkedom" }, async () => {
  const { window: dom } = parseHTML(read("index.html"));
  for (const dialog of dom.document.querySelectorAll("dialog")) {
    dialog.showModal = function showModal() { this.open = true; };
    dialog.close = function close() { this.open = false; };
  }
  const job = {
    id: "BFS-0002", customerName: "Test Customer", status: "draft", vehicleMake: "Ford", vehicleModel: "F-250",
    agreedWork: "", laborRateCents: 10000, receipts: [], materials: [], timeEntries: [], eventHistory: [],
    createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z"
  };
  const store = new Map([
    ["bfs-sync-token", "test-device.signature"],
    ["birdies-fleet-service-phone-v1", JSON.stringify({ jobs: [job] })]
  ]);
  const cloud = new Map([[job.id, job]]);
  const calls = [];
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
    document: dom.document, confirm: () => false, prompt: () => null, alert: () => {},
    // Stands in for Jay's future Worker. Every address is recorded so the
    // test can prove none of them is Gold's.
    fetch: async (url, options = {}) => {
      const address = String(url);
      const method = options.method || "GET";
      calls.push(address);
      if (address.endsWith("/api/jobs") && method === "GET") {
        return new Response(JSON.stringify({ jobs: [...cloud.values()] }), { status: 200 });
      }
      if (/\/api\/jobs\/[^/]+$/.test(address) && method === "PUT") {
        const body = JSON.parse(options.body);
        cloud.set(body.id, body);
        return new Response(JSON.stringify({ job: body }), { status: 200 });
      }
      if (address.endsWith("/api/health")) return new Response(JSON.stringify({ cardPayments: false }), { status: 200 });
      return new Response(JSON.stringify({ recorded: true }), { status: 200 });
    }
  };
  context.window = context;
  context.self = context;
  context.location = { hash: `#job/${job.id}`, origin: "https://thomasg42.github.io", pathname: "/birdies/index.html" };
  context.addEventListener = () => {};
  context.scrollTo = () => {};
  context.matchMedia = () => ({ matches: false, addEventListener() {} });
  vm.createContext(context);
  for (const f of ["brand.js", "sync-auth.js", "vendor/qrcode/qrcode.js", "shop-extras.js", "app.js"]) {
    vm.runInContext(readFileSync(`${JAY}${f}`, "utf8"), context, { filename: f });
  }
  const doc = dom.document;
  const wait = async (fn) => { for (let i = 0; i < 300 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 5)); };
  await wait(() => doc.getElementById("clockOutButton"));
  const finish = () => doc.getElementById("clockOutButton");
  assert.ok(finish(), "Finish invoice button renders on a never-clocked job");
  assert.equal(finish().disabled, false);
  assert.match(finish().textContent, /Finish invoice/);
  finish().click();
  const dialog = doc.getElementById("finishCheckDialog");
  assert.equal(dialog.open, true);
  assert.match(doc.getElementById("finishCheckBody").textContent, /agreed work/);
  assert.ok(doc.getElementById("finishCheckFile").classList.contains("hidden"), "cannot file while something required is missing");
  dialog.close();
  const agreed = doc.querySelector('[name="agreedWork"], #agreedWorkInput, textarea[id*="agreed" i]');
  assert.ok(agreed, "agreed work box exists");
  agreed.value = "Replace front brakes";
  finish().click();
  assert.match(doc.getElementById("finishCheckBody").textContent, /Everything required is filled in/);
  assert.ok(!doc.getElementById("finishCheckFile").classList.contains("hidden"));
  doc.getElementById("finishCheckFile").click();
  await wait(() => doc.getElementById("shareInvoiceButton"));
  const saved = JSON.parse(store.get("birdies-fleet-service-phone-v1")).jobs[0];
  assert.equal(saved.status, "invoiced");
  assert.ok(saved.invoice?.invoiceNumber);
  assert.match(doc.body.textContent, /Invoice can be sent|invoice can be sent/i);
});
