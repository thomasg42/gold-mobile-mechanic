/**
 * The only shop identity the customer sees on an invoice, an estimate, or a
 * card-payment text. Gold Mobile Mechanic is the shop filled in here.
 *
 * A second shop copies this file and changes these fields. Jay's ready copy
 * lives at FGA-AIOS/clients/birdies-fleet-service/operations/invoice-brand.js
 * and is not loaded by this app. Copying it over this file is the rebrand.
 * It does not create a second ledger, a PIN, or a Stripe account.
 *
 * Leave phoneDisplay blank when the number is not confirmed. Never put a PIN
 * or a Stripe key in this file.
 */
window.SHOP_BRAND = {
  name: "Gold Mobile Mechanic",
  shortName: "Gold Mobile",
  monogram: "G",
  deskLabel: "Mechanic field desk",
  laborLine: "Mobile mechanic labor",
  phoneDisplay: "",
  phoneTel: "",
  tagline: "",
  invoiceAccent: "#b48624",
  invoiceGold: "#9d7219",
  invoiceInk: "#171717",
  idPrefix: "GMM",
  backupAppId: "Gold Mobile Mechanic",
  backupFilename: "gold-mobile-mechanic-backup"
};

window.renderInvoiceShop = function renderInvoiceShop() {
  const brand = window.SHOP_BRAND || {};
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));
  const hex = (value, fallback) => (/^#[0-9a-fA-F]{6}$/.test(String(value || "")) ? String(value) : fallback);
  const phone = String(brand.phoneDisplay || "").trim();
  const tel = /^\+[0-9]{10,15}$/.test(String(brand.phoneTel || "")) ? String(brand.phoneTel) : "";
  const phoneHtml = phone
    ? (tel ? `<br><a href="tel:${tel}">${escapeHtml(phone)}</a>` : `<br>${escapeHtml(phone)}`)
    : "";
  const tagline = String(brand.tagline || "").trim();
  return {
    name: String(brand.name || "Gold Mobile Mechanic").trim() || "Gold Mobile Mechanic",
    laborLine: String(brand.laborLine || "Mobile mechanic labor").trim() || "Mobile mechanic labor",
    phoneHtml,
    taglineHtml: tagline ? `<br>${escapeHtml(tagline)}` : "",
    accent: hex(brand.invoiceAccent, "#b48624"),
    gold: hex(brand.invoiceGold, "#9d7219"),
    ink: hex(brand.invoiceInk, "#171717")
  };
};
