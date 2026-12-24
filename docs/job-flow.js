/**
 * Job flow: the shop's own pricing settings (the gear), the math that turns
 * AI book time and part prices into estimate lines, inspection
 * recommendations, the Estimate ⇄ Invoice document switch, and vehicle
 * history. Asked for by the mechanics who use this app (2026-12-23).
 *
 * The app does the math, never the AI: book hours × (1 + labor %) × rate,
 * and part cost × (1 + parts markup %). The AI only supplies book hours and a
 * rough high-side part price, both tagged "AI estimate — verify".
 *
 * Pure functions first (tests/job-flow.test.mjs), the settings sheet after.
 * Nothing here sends a text, an email or a payment request, and nothing here
 * invents a rate or a percentage: every number starts at the shop's own value
 * or at zero.
 */
(function (root) {
  "use strict";

  // Names offered when he adds a rate. He types every amount himself.
  const SUGGESTED_RATE_NAMES = ["Fleet", "Small engine", "Heavy equipment"];
  const LIMITS = { pct: 500, rates: 8, finePrint: 4000, docHeader: 600, rateCents: 1000000 };

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function money(cents) {
    const n = Math.round(Number(cents) || 0) / 100;
    return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
  }

  function cents(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? n : 0;
  }

  function round1(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
  }

  function pct(value) {
    const n = Number.parseFloat(String(value ?? "").replace(/[^0-9.\-]/g, ""));
    return Number.isFinite(n) ? Math.min(LIMITS.pct, Math.max(0, Math.round(n * 100) / 100)) : 0;
  }

  function parseMoney(value) {
    const n = Number.parseFloat(String(value ?? "").replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? Math.min(LIMITS.rateCents, Math.max(0, Math.round(n * 100))) : 0;
  }

  // ---------- Pricing math ----------

  /** Book hours plus his labor %, then his own +/- adjustment. Tenths of an hour. */
  function laborHours(bookHours, laborPct, adjustHours = 0) {
    const book = Math.max(0, Number(bookHours) || 0);
    const padded = round1(book * (100 + pct(laborPct)) / 100);
    return Math.max(0, round1(padded + (Number(adjustHours) || 0)));
  }

  /** What the customer pays for one part: his cost plus his markup. */
  function partPriceCents(costCents, markupPct) {
    return Math.max(0, Math.round(Math.max(0, cents(costCents)) * (100 + pct(markupPct)) / 100));
  }

  function hasBookHours(line) {
    return line && line.kind === "labor" && Number.isFinite(Number(line.bookHours)) && line.bookHours !== null
      && line.bookHours !== "";
  }

  function hasCost(line) {
    return line && line.kind === "part" && line.costCents !== undefined && line.costCents !== null
      && Number.isFinite(Number(line.costCents));
  }

  /**
   * Re-derives one draft estimate line from the estimate's pricing and the
   * job's rate. Lines he priced by hand (no book hours, no cost) are left
   * exactly as typed. Returns true when anything changed.
   */
  function repriceLine(line, pricing = {}, rateCents = 0) {
    if (!line) return false;
    const before = `${line.quantity}|${line.unitCents}`;
    if (hasBookHours(line)) {
      line.quantity = laborHours(line.bookHours, pricing.laborPct, line.adjustHours);
      if (line.rateFromJob && cents(rateCents) > 0) line.unitCents = cents(rateCents);
    } else if (line.kind === "labor" && line.rateFromJob && cents(rateCents) > 0) {
      line.unitCents = cents(rateCents);
    }
    if (hasCost(line)) line.unitCents = partPriceCents(line.costCents, pricing.partsMarkupPct);
    return before !== `${line.quantity}|${line.unitCents}`;
  }

  function repriceEstimate(estimate, rateCents) {
    if (!estimate || !Array.isArray(estimate.lines)) return false;
    let changed = false;
    for (const line of estimate.lines) changed = repriceLine(line, estimate.pricing || {}, rateCents) || changed;
    return changed;
  }

  function lineCents(line) {
    return Math.max(0, Math.round(Number(line?.quantity || 0) * cents(line?.unitCents)));
  }

  /**
   * Owner-only: what the job makes him before tax. Labor and fees are his;
   * parts make the difference between his cost and the customer's price.
   * A part with no cost entered is counted at full price and named, so the
   * figure is never quietly optimistic.
   */
  function estimateProfit(lines, suppliesCents = 0) {
    const out = { laborCents: 0, partsPriceCents: 0, partsCostCents: 0, partsMarkupCents: 0, feesCents: 0, suppliesCents: cents(suppliesCents), noCostParts: 0, makeCents: 0 };
    for (const line of Array.isArray(lines) ? lines : []) {
      const amount = lineCents(line);
      if (line.kind === "labor") out.laborCents += amount;
      else if (line.kind === "part") {
        out.partsPriceCents += amount;
        if (hasCost(line) && cents(line.costCents) > 0) {
          const cost = Math.round(Number(line.quantity || 0) * cents(line.costCents));
          out.partsCostCents += cost;
          out.partsMarkupCents += amount - cost;
        } else if (amount > 0) {
          out.noCostParts += 1;
        }
      } else out.feesCents += amount;
    }
    out.makeCents = out.laborCents + out.feesCents + out.suppliesCents + out.partsPriceCents - out.partsCostCents;
    return out;
  }

  // ---------- Shop settings (the gear) ----------

  function rateId() {
    return `rate-${Math.random().toString(36).slice(2, 9)}`;
  }

  /**
   * Always a usable shape. A phone with no saved settings starts from the
   * rate he already uses on his jobs (fallbackRateCents), named "Shop rate",
   * and 0% on both percentages until he sets them.
   */
  function normalizeSettings(raw, fallbackRateCents = 0, shopDefaults = null) {
    // Nothing saved on this phone yet: start from the shop's own numbers
    // (brand.js settingsDefaults, only what that owner told us), else 0%.
    const source = raw && typeof raw === "object" ? raw
      : shopDefaults && typeof shopDefaults === "object" ? shopDefaults : {};
    const seen = new Set();
    let rates = (Array.isArray(source.rates) ? source.rates : [])
      .map((rate) => ({
        id: String(rate?.id || "").replace(/[^a-z0-9-]/gi, "").slice(0, 24) || rateId(),
        name: String(rate?.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40),
        cents: Math.min(LIMITS.rateCents, Math.max(0, cents(rate?.cents)))
      }))
      .filter((rate) => rate.name && !seen.has(rate.id) && seen.add(rate.id))
      .slice(0, LIMITS.rates);
    if (!rates.length) rates = [{ id: "shop", name: "Shop rate", cents: Math.max(0, cents(fallbackRateCents)) }];
    const defaultRateId = rates.some((rate) => rate.id === source.defaultRateId) ? source.defaultRateId : rates[0].id;
    return {
      version: 1,
      rates,
      defaultRateId,
      laborPct: pct(source.laborPct),
      partsMarkupPct: pct(source.partsMarkupPct),
      finePrint: String(source.finePrint || "").replace(/\r\n/g, "\n").slice(0, LIMITS.finePrint),
      // Optional: an invoice can carry its own terms (warranty, payment due);
      // left blank, the invoice prints the estimate fine print.
      invoiceFinePrint: String(source.invoiceFinePrint || "").replace(/\r\n/g, "\n").slice(0, LIMITS.finePrint),
      docHeader: String(source.docHeader || "").replace(/\r\n/g, "\n").slice(0, LIMITS.docHeader)
    };
  }

  function loadSettings(storageKey, fallbackRateCents = 0, shopDefaults = null) {
    let raw = null;
    try {
      raw = JSON.parse(root.localStorage?.getItem(storageKey) || "null");
    } catch {
      raw = null;
    }
    return normalizeSettings(raw, fallbackRateCents, shopDefaults);
  }

  function saveSettings(storageKey, settings) {
    const clean = normalizeSettings(settings);
    root.localStorage?.setItem(storageKey, JSON.stringify(clean));
    return clean;
  }

  function defaultRate(settings) {
    const s = normalizeSettings(settings);
    return s.rates.find((rate) => rate.id === s.defaultRateId) || s.rates[0];
  }

  /** The preset whose amount matches this job's rate, if any. */
  function rateForCents(settings, rateCentsValue) {
    return normalizeSettings(settings).rates.find((rate) => rate.cents > 0 && rate.cents === cents(rateCentsValue)) || null;
  }

  function pricingFrom(settings) {
    const s = normalizeSettings(settings);
    return { laborPct: s.laborPct, partsMarkupPct: s.partsMarkupPct };
  }

  function settingsExample(settings) {
    const s = normalizeSettings(settings);
    return `With these numbers: book 6.0 hr → ${laborHours(6, s.laborPct).toFixed(1)} hr, and a $200.00 part → ${money(partPriceCents(20000, s.partsMarkupPct))}.`;
  }

  function rateRow(rate, isDefault) {
    return `
      <div class="rate-row" data-rate-id="${escapeHtml(rate.id)}">
        <label class="field rate-name"><span>Name</span><input data-rate-name value="${escapeHtml(rate.name)}" placeholder="Shop rate" maxlength="40"></label>
        <label class="field rate-amount"><span>Per hour</span><span class="money-input"><b>$</b><input data-rate-cents inputmode="decimal" value="${rate.cents ? (rate.cents / 100).toFixed(2) : ""}" placeholder="0.00"></span></label>
        <label class="rate-default"><input type="radio" name="defaultRate" value="${escapeHtml(rate.id)}" ${isDefault ? "checked" : ""}> Default</label>
        <button type="button" class="text-button" data-rate-remove aria-label="Remove ${escapeHtml(rate.name || "this rate")}">Remove</button>
      </div>`;
  }

  function settingsFormHtml(settings) {
    const s = normalizeSettings(settings);
    const names = new Set(s.rates.map((rate) => rate.name.toLowerCase()));
    const suggestions = SUGGESTED_RATE_NAMES.filter((name) => !names.has(name.toLowerCase()));
    return `
      <div class="settings-block">
        <h3>Labor rates</h3>
        <p class="time-edit-note">Tap a rate on any estimate to switch that job to it. The default is used on new jobs.</p>
        <div id="settingsRates">${s.rates.map((rate) => rateRow(rate, rate.id === s.defaultRateId)).join("")}</div>
        <div class="save-row settings-rate-add">
          <button type="button" class="button button-quiet button-compact" data-rate-add="">+ Add rate</button>
          ${suggestions.map((name) => `<button type="button" class="button button-quiet button-compact" data-rate-add="${escapeHtml(name)}">+ ${escapeHtml(name)}</button>`).join("")}
        </div>
      </div>
      <div class="settings-block form-grid">
        <label class="field"><span>Add to book time (labor %)</span><span class="pct-input"><input id="settingsLaborPct" inputmode="decimal" value="${s.laborPct || ""}" placeholder="0"><b>%</b></span></label>
        <label class="field"><span>Parts markup %</span><span class="pct-input"><input id="settingsPartsPct" inputmode="decimal" value="${s.partsMarkupPct || ""}" placeholder="0"><b>%</b></span></label>
      </div>
      <p class="time-edit-note settings-example" id="settingsExample">${escapeHtml(settingsExample(s))}</p>
      <div class="settings-block">
        <label class="field field-wide"><span>Your shop info at the top of estimates and invoices</span>
          <textarea id="settingsDocHeader" rows="5" maxlength="${LIMITS.docHeader}" placeholder="Shop name&#10;Street address&#10;City, State ZIP&#10;Phone&#10;Email">${escapeHtml(s.docHeader)}</textarea></label>
        <p class="time-edit-note">One line each, printed exactly as typed. Empty prints your shop name and phone.</p>
      </div>
      <div class="settings-block">
        <label class="field field-wide"><span>Fine print on estimates</span>
          <textarea id="settingsFinePrint" rows="4" maxlength="${LIMITS.finePrint}" placeholder="Paste your own terms here. Nothing prints until you add it.">${escapeHtml(s.finePrint)}</textarea></label>
        <label class="field field-wide"><span>Fine print on invoices (optional)</span>
          <textarea id="settingsInvoiceFinePrint" rows="3" maxlength="${LIMITS.finePrint}" placeholder="Leave empty to print the estimate fine print.">${escapeHtml(s.invoiceFinePrint)}</textarea></label>
      </div>
      <p class="time-edit-note">Saved on this phone. A draft estimate you have open picks up the new numbers; estimates already sent keep theirs.</p>`;
  }

  /** Reads the open settings sheet back into a settings object. */
  function readSettingsForm(rootEl, previous) {
    const prior = normalizeSettings(previous);
    const rates = [...rootEl.querySelectorAll("[data-rate-id]")].map((row) => ({
      id: row.dataset.rateId,
      name: String(row.querySelector("[data-rate-name]")?.value || "").trim(),
      cents: parseMoney(row.querySelector("[data-rate-cents]")?.value)
    })).filter((rate) => rate.name);
    const checked = rootEl.querySelector('input[name="defaultRate"]:checked');
    return normalizeSettings({
      rates: rates.length ? rates : prior.rates,
      defaultRateId: checked ? checked.value : prior.defaultRateId,
      laborPct: rootEl.querySelector("#settingsLaborPct")?.value,
      partsMarkupPct: rootEl.querySelector("#settingsPartsPct")?.value,
      finePrint: rootEl.querySelector("#settingsFinePrint")?.value ?? prior.finePrint,
      invoiceFinePrint: rootEl.querySelector("#settingsInvoiceFinePrint")?.value ?? prior.invoiceFinePrint,
      docHeader: rootEl.querySelector("#settingsDocHeader")?.value ?? prior.docHeader
    });
  }

  /** Add/remove rate rows and the live example, inside the open sheet. */
  function bindSettingsForm(rootEl) {
    if (!rootEl || rootEl.dataset.bound === "1") return;
    rootEl.dataset.bound = "1";
    const refreshExample = () => {
      const box = rootEl.querySelector("#settingsExample");
      if (box) box.textContent = settingsExample({ laborPct: rootEl.querySelector("#settingsLaborPct")?.value, partsMarkupPct: rootEl.querySelector("#settingsPartsPct")?.value });
    };
    rootEl.addEventListener("input", (event) => {
      if (event.target.id === "settingsLaborPct" || event.target.id === "settingsPartsPct") refreshExample();
    });
    rootEl.addEventListener("click", (event) => {
      const add = event.target.closest("[data-rate-add]");
      const remove = event.target.closest("[data-rate-remove]");
      const list = rootEl.querySelector("#settingsRates");
      if (add && list) {
        if (list.querySelectorAll("[data-rate-id]").length >= LIMITS.rates) return;
        const holder = document.createElement("div");
        holder.innerHTML = rateRow({ id: rateId(), name: add.dataset.rateAdd || "", cents: 0 }, false);
        const row = holder.firstElementChild;
        list.appendChild(row);
        if (add.dataset.rateAdd) add.remove();
        row.querySelector(add.dataset.rateAdd ? "[data-rate-cents]" : "[data-rate-name]")?.focus();
      } else if (remove && list) {
        const rows = list.querySelectorAll("[data-rate-id]");
        if (rows.length <= 1) return;
        const row = remove.closest("[data-rate-id]");
        const wasDefault = row.querySelector('input[name="defaultRate"]')?.checked;
        row.remove();
        if (wasDefault) {
          const first = list.querySelector('input[name="defaultRate"]');
          if (first) first.checked = true;
        }
      }
    });
  }

  // ---------- Inspection recommendations ----------

  /**
   * "Needs work" items start ticked, "Watch" items start unticked: the
   * customer is quoted what he recommends now, and the rest stays on the
   * report. His own picks (job.recommendPicks) win over both defaults.
   */
  function recommendationItems(inspection, picks = {}) {
    const items = inspection && Array.isArray(inspection.items) ? inspection.items : [];
    return items
      .filter((item) => item && (item.rating === "poor" || item.rating === "fair"))
      .map((item) => ({
        id: String(item.id),
        label: String(item.label || ""),
        note: String(item.note || ""),
        rating: item.rating,
        picked: Object.prototype.hasOwnProperty.call(picks || {}, item.id) ? Boolean(picks[item.id]) : item.rating === "poor"
      }));
  }

  /** The work text the AI prices: one recommendation per line, notes kept. */
  function recommendationWork(items, extra = "") {
    const lines = (Array.isArray(items) ? items : [])
      .filter((item) => item.picked)
      .map((item) => (item.note ? `${item.label}: ${item.note}` : item.label));
    const more = String(extra || "").trim();
    if (more) lines.push(more);
    return lines.join("\n").slice(0, 1200);
  }

  // ---------- Estimate ⇄ Invoice ----------

  /**
   * Which document the job is on. A filed or finished job is an invoice; a
   * converted estimate is an invoice until he switches it back; a job with
   * an estimate in progress is an estimate. Older jobs with no estimate at
   * all were always invoices.
   */
  function documentMode(job) {
    if (!job) return "estimate";
    if (job.status === "invoiced" || job.status === "completed") return "invoice";
    if (job.documentMode === "invoice" || job.documentMode === "estimate") return job.documentMode;
    if (job.estimate?.convertedAt) return "invoice";
    if (job.estimate) return "estimate";
    return job.jobType ? "estimate" : "invoice";
  }

  // ---------- Vehicle history ----------

  const squash = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  /**
   * Every other job for the same vehicle, newest first. Matched on VIN, then
   * plate, then the owner's name with year, make and model.
   */
  function vehicleHistory(jobs, job) {
    if (!job) return [];
    const vin = squash(job.vehicleVin);
    const plate = squash(job.vehiclePlate);
    const car = [job.customerName, job.vehicleYear, job.vehicleMake, job.vehicleModel].map(squash).join("|");
    return (Array.isArray(jobs) ? jobs : [])
      .filter((other) => other && other.id !== job.id)
      .filter((other) => (vin && squash(other.vehicleVin) === vin)
        || (plate && plate.length >= 3 && squash(other.vehiclePlate) === plate)
        || (car.replace(/\|/g, "") && [other.customerName, other.vehicleYear, other.vehicleMake, other.vehicleModel].map(squash).join("|") === car))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  function splitName(full) {
    const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
    return { first: parts[0] || "", last: parts.slice(1).join(" ") };
  }

  root.JobFlow = {
    SUGGESTED_RATE_NAMES, LIMITS,
    round1, pct, parseMoney, laborHours, partPriceCents, hasBookHours, hasCost,
    repriceLine, repriceEstimate, lineCents, estimateProfit,
    normalizeSettings, loadSettings, saveSettings, defaultRate, rateForCents, pricingFrom, settingsExample,
    settingsFormHtml, readSettingsForm, bindSettingsForm,
    recommendationItems, recommendationWork,
    documentMode, vehicleHistory, splitName
  };
})(typeof window !== "undefined" ? window : globalThis);
