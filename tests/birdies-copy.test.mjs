/**
 * Jay's white-label copy (clients/birdies-fleet-service/operations/invoice-app)
 * must never reach Gold Mobile's Worker, share Gold's phone storage, or show
 * Gold's name. Both apps can live under the same github.io origin, so storage
 * keys and cache names are what keep their data apart.
 */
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

test("Jay's copy has no route to Gold's Worker or Gold's stored data", { skip: present ? false : "Jay's copy not present" }, () => {
  for (const f of files) {
    const text = read(f);
    assert.doesNotMatch(text, /gold-mobile-mechanic-sync/, `${f} still points at Gold's Worker`);
    assert.doesNotMatch(text, /"gold-mobile-mechanic-/, `${f} still uses a Gold storage or cache name`);
    assert.doesNotMatch(text, /"gmm-(device-id|sync-token)"/, `${f} still shares Gold's pairing token`);
  }
  assert.match(read("sync-auth.js"), /https:\/\/birdies-fleet-service-sync\.(SET-BEFORE-LAUNCH\.invalid|forevergoldai\.workers\.dev)/, "Jay's backend is the placeholder or his own Worker, never Gold's");
  assert.match(read("sw.js"), /const CACHE = "birdies-fleet-service-v\d+/);
});

test("Jay's copy shows Birdie's, not Gold Mobile, anywhere a customer looks", { skip: present ? false : "Jay's copy not present" }, () => {
  for (const f of ["index.html", "portal.html", "manifest.webmanifest", "brand.js"]) {
    assert.doesNotMatch(read(f), /Gold Mobile|Gold Mechanic/, `${f} still names Gold`);
  }
  const context = {};
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read("brand.js"), context);
  const shop = context.renderInvoiceShop();
  assert.equal(shop.name, "Birdie's Fleet Service & Backcountry Repair");
  assert.match(shop.phoneHtml, /tel:\+14355314127/);
  assert.equal(context.SHOP_BRAND.idPrefix, "BFS");
});

test("Jay's copy carries the same features as Gold's app", { skip: present ? false : "Jay's copy not present" }, () => {
  for (const f of ["shop-extras.js", "vendor/qrcode/qrcode.js", "styles.css", "visual-polish.css", "ui-labels.js", "voice-config.js"]) {
    assert.equal(readFileSync(`${JAY}${f}`, "utf8"), readFileSync(`${GOLD}${f}`, "utf8"), `${f} drifted from Gold's`);
  }
});

test("Jay's app boots, files a payment, and never calls Gold", { skip: present && parseHTML ? false : "needs Jay's copy and linkedom" }, async () => {
  const { window: dom } = parseHTML(read("index.html"));
  for (const dialog of dom.document.querySelectorAll("dialog")) {
    dialog.showModal = function showModal() { this.open = true; };
    dialog.close = function close() { this.open = false; };
  }
  const job = {
    id: "BFS-0001", customerName: "Test Customer", status: "invoiced", vehicleMake: "Ford", vehicleModel: "F-250",
    laborRateCents: 10000, receipts: [], materials: [], timeEntries: [], eventHistory: [],
    createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z",
    invoice: { invoiceNumber: "BFS-INV-0001", createdAt: new Date().toISOString(), totalCents: 15000, balanceDueCents: 15000 }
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
  for (let i = 0; i < 300 && !doc.getElementById("paymentsCard"); i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(doc.getElementById("paymentsCard"), "the payments card renders");
  doc.querySelector("[data-payment-mark-paid]").dispatchEvent(new dom.Event("click", { bubbles: true }));
  for (let i = 0; i < 300 && !/\$0\.00 owed/.test(doc.getElementById("paymentsCard")?.textContent || ""); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.match(doc.getElementById("paymentsCard").textContent, /\$0\.00 owed/);
  const saved = JSON.parse(store.get("birdies-fleet-service-phone-v1"));
  assert.equal(saved.jobs[0].payments.length, 1, "saved under Jay's own storage key");
  assert.ok(![...store.keys()].some((k) => k.startsWith("gold-mobile-mechanic-")), "nothing written under Gold's keys");
  assert.ok(calls.length > 0, "the app did try to sync");
  assert.ok(calls.every((u) => /^https:\/\/birdies-fleet-service-sync\.(SET-BEFORE-LAUNCH\.invalid|forevergoldai\.workers\.dev)\//.test(u)), `called somewhere else: ${calls.find((u) => !u.includes("birdies-fleet-service-sync"))}`);
});

test("Jay's copy carries his logo, his colors and the email sign-in", () => {
  const brand = read("brand.js");
  assert.match(brand, /logo: "\.\/logo\.png"/);
  assert.match(brand, /accent: "#E8631C"/);
  assert.match(brand, /signInEmail: ""/, "email field shown, address not baked into public JS");
  assert.ok(existsSync(`${JAY}logo.png`), "logo.png ships next to index.html");
  assert.doesNotMatch(brand, /OWNER_PIN|1234/, "no password in the app");
});
