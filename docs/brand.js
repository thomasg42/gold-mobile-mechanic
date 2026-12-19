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

/**
 * A white-label shop can set `logo` (a file next to index.html, e.g.
 * "./logo.png") and `theme` ({ accent, accentLight, accentDark, ink } as
 * #rrggbb). Gold sets neither, so Gold looks exactly as it always has.
 * Runs once at load and again whenever a page redraws its header.
 */
window.applyShopTheme = function applyShopTheme() {
  const brand = window.SHOP_BRAND || {};
  const doc = window.document;
  if (!doc?.documentElement) return;
  const hex = (value) => (/^#[0-9a-fA-F]{6}$/.test(String(value || "")) ? String(value) : "");
  const theme = brand.theme || {};
  const vars = { "--gold": theme.accent, "--gold-light": theme.accentLight, "--gold-dark": theme.accentDark, "--ink": theme.ink };
  for (const [name, value] of Object.entries(vars)) {
    if (hex(value)) doc.documentElement.style.setProperty(name, hex(value));
  }
  const logo = String(brand.logo || "");
  if (!/^\.\/[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp|svg)$/.test(logo) || !doc.querySelectorAll) return;
  doc.querySelectorAll(".brand-mark").forEach((mark) => {
    if (mark.querySelector("img")) return;
    mark.classList.add("has-logo");
    mark.innerHTML = "";
    const img = doc.createElement("img");
    img.src = logo;
    img.alt = "";
    mark.appendChild(img);
  });
};
if (window.document?.readyState === "loading") {
  window.document.addEventListener("DOMContentLoaded", () => window.applyShopTheme());
} else {
  window.applyShopTheme();
}
