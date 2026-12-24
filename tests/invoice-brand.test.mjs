/**
 * The printed invoice takes its shop name, phone, and colors from brand.js.
 * Gold Mobile stays the filled-in shop. Birdie's file is a separate object
 * and must not be what this app serves.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const docs = fileURLToPath(new URL("../docs/", import.meta.url));
const birdies = fileURLToPath(new URL("../../../../../clients/birdies-fleet-service/operations/invoice-brand.js", import.meta.url));

function load(files) {
  const context = {};
  context.window = context;
  vm.createContext(context);
  for (const file of files) vm.runInContext(readFileSync(file, "utf8"), context);
  return context;
}

test("Gold Mobile invoice block keeps the shop and prints no phone", () => {
  const shop = load([`${docs}brand.js`]);
  const block = shop.renderInvoiceShop();
  assert.equal(block.name, "Gold Mobile Mechanic");
  assert.equal(block.phoneHtml, "");
  assert.equal(block.taglineHtml, "");
  assert.equal(block.accent, "#b48624");
  assert.equal(block.laborLine, "Mobile mechanic labor");

  shop.SHOP_BRAND = {
    ...shop.SHOP_BRAND,
    invoiceAccent: "red;}",
    phoneDisplay: "406-555-0100",
    phoneTel: "javascript:alert(1)"
  };
  const rejected = shop.renderInvoiceShop();
  assert.equal(rejected.accent, "#b48624");
  assert.match(rejected.phoneHtml, /406-555-0100/);
  assert.doesNotMatch(rejected.phoneHtml, /tel:|javascript/);
});

test("Birdie's brand is the card and is not the live Gold Mobile shop", () => {
  const live = readFileSync(`${docs}brand.js`, "utf8");
  const preset = readFileSync(birdies, "utf8");
  assert.match(live, /Gold Mobile Mechanic/);
  assert.doesNotMatch(live, /Birdie/);
  assert.match(preset, /Birdie's Fleet Service & Backcountry Repair/);
  assert.match(preset, /435-531-4127/);
  assert.match(preset, /\+14355314127/);
  assert.doesNotMatch(preset.slice(preset.lastIndexOf("window.SHOP_BRAND =")), /Gold Mobile/);

  const shop = load([`${docs}brand.js`, birdies]);
  const block = shop.renderInvoiceShop();
  assert.equal(block.name, "Birdie's Fleet Service & Backcountry Repair");
  assert.match(block.phoneHtml, /href="tel:\+14355314127"/);
  assert.match(block.phoneHtml, /435-531-4127/);
  assert.match(block.taglineHtml, /We come to you\./);
  assert.equal(block.accent, "#E8631C");
  assert.equal(shop.SHOP_BRAND.idPrefix, "BFS");
  assert.doesNotMatch(`${block.name}${block.phoneHtml}${block.taglineHtml}`, /Gold Mobile/);
});

test("the invoice document and the phone shell read the shop file", () => {
  const app = readFileSync(`${docs}app.js`, "utf8");
  const invoice = app.slice(app.indexOf("async function invoiceHtml"), app.indexOf("function downloadBlob"));
  assert.match(invoice, /renderInvoiceShop/);
  assert.doesNotMatch(invoice, /Gold Mobile Mechanic/);
  assert.match(app, /BRAND\.name/);
  assert.match(app, /withPrefix\(job\.id, "INV"\)/);

  const index = readFileSync(`${docs}index.html`, "utf8");
  const portal = readFileSync(`${docs}portal.html`, "utf8");
  const worker = readFileSync(`${docs}sw.js`, "utf8");
  assert.match(index, /<script src="\.\/brand\.js"><\/script>\s*<script src="\.\/sync-auth\.js">/);
  assert.match(portal, /<script src="\.\/brand\.js"><\/script>\s*<script src="\.\/portal\.js">/);
  assert.match(worker, /gold-mobile-mechanic-v44-guided-job-flow/);
  assert.match(worker, /"\.\/shop-extras\.js"/);
  assert.match(worker, /"\.\/brand\.js"/);

  const stripe = readFileSync(`${root}sync-worker/index.ts`, "utf8");
  assert.match(stripe, /shopLabel\(env\)/);
  assert.match(stripe, /SHOP_NAME/);
});
