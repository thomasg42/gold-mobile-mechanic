import {
  type AssistantEnv,
  chatTurn,
  estimateTurn,
  invoiceTurn,
} from "./assistant";

interface Env extends AssistantEnv {
  DB: D1Database;
  /**
   * The operator PIN, set with
   * `wrangler secret put OWNER_PIN --config wrangler.sync.jsonc`.
   *
   * Every route that can read or change a customer's record is behind it. When
   * it is UNSET those routes return 401 rather than falling open — a Worker
   * deployed without its secret should be loudly broken, not quietly public,
   * which is the exact failure this gate exists to undo.
   */
  OWNER_PIN?: string;
  /** Set on a shop that signs in with email + password (Jay's). Gold leaves it unset: PIN only. */
  OWNER_EMAIL?: string;
  /**
   * Set with `wrangler secret put ELEVENLABS_API_KEY --config wrangler.sync.jsonc`.
   * When absent the voice routes return 503 and the phone falls back to the
   * browser's own speech engine, so the app keeps working either way.
   */
  ELEVENLABS_API_KEY?: string;
  /** Optional override for the spoken voice. Defaults to ELEVEN_DEFAULT_VOICE. */
  ELEVENLABS_VOICE_ID?: string;
  /**
   * Set with `wrangler secret put STRIPE_SECRET_KEY --config wrangler.sync.jsonc`.
   * Use a RESTRICTED key (rk_live_…) with write access to Customers, Products,
   * Prices and Payment Links only. When absent the payment-link route returns
   * 503 and the phone says card payments are not set up — nothing else breaks.
   */
  STRIPE_SECRET_KEY?: string;
  /**
   * The card fee passed on to the customer. Plain vars, not secrets, so they
   * live in wrangler.sync.jsonc. Defaults are Stripe's US online card price.
   */
  STRIPE_FEE_PERCENT?: string;
  STRIPE_FEE_FIXED_CENTS?: string;
  /**
   * Only when Thomas uses Instant Payouts (standard payouts are free). Grossed
   * up on top so the deposit, not just the Stripe balance, equals the bill.
   */
  STRIPE_PAYOUT_FEE_PERCENT?: string;
  /**
   * Ceiling on the fee as a percent of the bill. Card-network surcharge rules
   * cap it (Visa: 3%), so 3 is the default; "0" removes the ceiling.
   */
  CARD_FEE_CAP_PERCENT?: string;
  /**
   * n8n webhook that emails Thomas each website/Ken booking (workflow
   * fVzWG0PtQZq4hlhf). A plain var in wrangler.sync.jsonc; unset = nothing is
   * sent, which keeps tests and local runs quiet. The booking is already saved
   * before this is called, so a failed email never loses the request.
   */
  BOOKING_NOTIFY_URL?: string;
  /**
   * Shop name printed on the Stripe card charge. Plain var in
   * wrangler.sync.jsonc. Absent, the charge still says Gold Mobile Mechanic.
   */
  SHOP_NAME?: string;
}

type StoredJobRow = {
  data: string;
};

type StoredReceiptRow = {
  data_base64: string;
  mime_type: string;
};

type WebsiteBookingRow = {
  day: string;
};

const GITHUB_ORIGIN = "https://thomasg42.github.io";
const MAX_RECEIPT_BYTES = 900_000;
const BOOKING_ZONE = "America/Denver";
const BOOKING_DAYS = new Set([0, 1, 2, 3]); // Sunday through Wednesday.
const DEFAULT_BOOKING_WEEKS = 3;
const MAX_BOOKING_WEEKS = 6;

function shopLabel(env: { SHOP_NAME?: string }) {
  const name = String(env.SHOP_NAME || "").trim();
  return name || "Gold Mobile Mechanic";
}

// Voice proxy limits. The ElevenLabs key is billable, so every route that
// spends it is capped on size and on calls-per-minute per caller.
const ELEVEN_DEFAULT_VOICE = "21m00Tcm4TlvDq8ikWAM";
const ELEVEN_TTS_MODEL = "eleven_turbo_v2_5";
const ELEVEN_STT_MODEL = "scribe_v1";
const MAX_TTS_CHARS = 800;
const MAX_STT_BYTES = 4_000_000;
const VOICE_RATE_LIMIT = 60;
const VOICE_RATE_WINDOW_SECONDS = 60;

// The shop agent spends Anthropic tokens and, in shop mode, billable web
// searches. One mechanic talking through a job is a few dozen turns an hour;
// anything past this is a stuck loop or somebody else's script, and either way
// it should stop before it spends money.
const ASSISTANT_RATE_LIMIT = 40;
const ASSISTANT_RATE_WINDOW_SECONDS = 300;
const MAX_ASSISTANT_BODY_BYTES = 200_000;

// Pairing is the only place a guessable secret is accepted, so it is the only
// place brute force buys anything. Eight tries an hour per caller turns a
// six-digit PIN into roughly fourteen years of guessing, while still leaving
// room for a mistyped thumb. Every later request carries the device token
// instead, which is a full HMAC and is not guessable at all.
const PAIR_RATE_LIMIT = 8;
const PAIR_RATE_WINDOW_SECONDS = 3600;
/** Bumping this invalidates every issued device token. */
const DEVICE_TOKEN_VERSION = "v1";

// The customer portal is open by design, so this limit is not protecting the
// data — it only stops one caller hammering the worker or bulk-scraping it.
const PORTAL_RATE_LIMIT = 120;
const PORTAL_RATE_WINDOW_SECONDS = 300;

// Every payment link is a Stripe write on Thomas's live account, so it gets the
// same cap the billable routes do. A real day is a handful of invoices.
const STRIPE_API = "https://api.stripe.com/v1";
const PAYMENT_LINK_RATE_LIMIT = 20;
const PAYMENT_LINK_RATE_WINDOW_SECONDS = 300;
/** Stripe refuses a USD charge under fifty cents. */
const STRIPE_MIN_CENTS = 50;
const CLOCK_ACTIONS = new Set(["clock_in", "clock_out"]);
/** Compare-and-swap retries for a job row before answering 503. */
const JOB_WRITE_ATTEMPTS = 4;

function allowedOrigin(request: Request): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (origin === GITHUB_ORIGIN) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function corsHeaders(request: Request): Headers {
  const headers = new Headers({
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  });
  const origin = allowedOrigin(request);
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function json(
  request: Request,
  payload: unknown,
  status = 200,
): Response {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(payload), { status, headers });
}

/** Compares without leaking, through timing, how much of a value matched. */
function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  // Length is not secret, but bail on a fixed-cost compare rather than a short
  // one so the early return cannot itself be timed.
  let diff = left.length ^ right.length;
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

function base64Url(buffer: ArrayBuffer): string {
  return arrayBufferToBase64(buffer)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * This device's half of the credential: an HMAC of its random id under the
 * PIN. The Worker stores nothing — it re-derives the signature and compares —
 * so there is no device table to migrate, and rotating the PIN revokes every
 * phone at once, which is exactly what you want the morning one goes missing.
 */
async function signDevice(pin: string, deviceId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`gmm-device|${DEVICE_TOKEN_VERSION}|${deviceId}`),
  );
  return base64Url(signature);
}

/** Is this request carrying a device token this Worker actually issued? */
async function operatorAuthorized(request: Request, env: Env): Promise<boolean> {
  if (!env.OWNER_PIN) return false;
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  if (!match) return false;
  const separator = match[1].lastIndexOf(".");
  if (separator <= 0) return false;
  const deviceId = match[1].slice(0, separator);
  const signature = match[1].slice(separator + 1);
  if (!deviceId || !signature) return false;
  return constantTimeEqual(signature, await signDevice(env.OWNER_PIN, deviceId));
}

/** Trades the PIN for this device's token, once per phone. */
async function pairDevice(request: Request, env: Env): Promise<Response> {
  if (!env.OWNER_PIN) {
    return json(request, { error: "Pairing is not configured yet." }, 503);
  }
  // Fail CLOSED here, unlike the billable-route limiters. If the counter cannot
  // be read there is no cap, and an uncapped PIN endpoint is a six-digit secret
  // being enumerated. Pairing is rare and the records live in the same database
  // the counter does, so refusing costs a retry and protects the only guessable
  // credential in the system.
  if (!(await withinRateLimit(request, env, "pair", PAIR_RATE_LIMIT, PAIR_RATE_WINDOW_SECONDS, false))) {
    return json(request, { error: "Too many pairing attempts. Try again later." }, 429);
  }

  let payload: { pin?: unknown; email?: unknown; deviceId?: unknown };
  try {
    payload = (await request.json()) as { pin?: unknown; email?: unknown; deviceId?: unknown };
  } catch {
    return json(request, { error: "Bad request." }, 400);
  }

  const deviceId = String(payload?.deviceId ?? "").trim();
  // The id only names a phone, but it is signed material, so keep it to a
  // charset that cannot smuggle a separator into the token.
  if (!deviceId || deviceId.length > 100 || !/^[A-Za-z0-9-]+$/.test(deviceId)) {
    return json(request, { error: "Bad request." }, 400);
  }
  const ownerEmail = String(env.OWNER_EMAIL || "").trim().toLowerCase();
  if (ownerEmail) {
    // Both are checked before answering, and the answer never says which one
    // was wrong, so the form cannot be used to confirm an email.
    const emailOk = constantTimeEqual(String(payload?.email ?? "").trim().toLowerCase(), ownerEmail);
    const passwordOk = constantTimeEqual(String(payload?.pin ?? ""), env.OWNER_PIN);
    if (!emailOk || !passwordOk) {
      return json(request, { error: "That email or password did not work." }, 401);
    }
  } else if (!constantTimeEqual(String(payload?.pin ?? ""), env.OWNER_PIN)) {
    return json(request, { error: "That PIN did not work." }, 401);
  }

  return json(request, { token: `${deviceId}.${await signDevice(env.OWNER_PIN, deviceId)}` });
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function jobPath(pathname: string): { jobId: string } | null {
  const match = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
  return match ? { jobId: decodeURIComponent(match[1]) } : null;
}

function jobEventsPath(pathname: string): { jobId: string } | null {
  const match = /^\/api\/jobs\/([^/]+)\/events$/.exec(pathname);
  return match ? { jobId: decodeURIComponent(match[1]) } : null;
}

/** Phone numbers are compared as bare digits so formatting never blocks a match. */
function phoneDigits(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  // A US number dialed with the country code is the same number.
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

function mergeRecordsById(
  current: Array<Record<string, unknown>>,
  incoming: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const records = new Map<string, Record<string, unknown>>();
  for (const value of [...current, ...incoming]) {
    const id = typeof value?.id === "string" ? value.id : "";
    if (!id) continue;
    const existing = records.get(id);
    // A tombstone is monotonic. These lists merge as a union of ids, so the
    // only way a removed worked time stays removed is for `voided` to survive
    // a push from a phone that still has the live copy of that row.
    const voided = Boolean(existing?.voided) || Boolean(value.voided);
    records.set(id, {
      ...(existing || {}),
      ...value,
      endedAt:
        value.endedAt ??
        existing?.endedAt ??
        null,
      ...(voided ? { voided: true } : {}),
    });
  }
  return [...records.values()];
}

function mergeJobs(
  current: Record<string, unknown> | null,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (!current) return incoming;
  // Clock events are unioned below and are separately durable in job_events, so
  // they play no part in picking a winner — a phone whose local history is thin
  // (reinstalled app, cleared browser) must still be able to save a newer job.
  const currentTime = Date.parse(String(current.updatedAt || current.createdAt || 0));
  const incomingTime = Date.parse(String(incoming.updatedAt || incoming.createdAt || 0));
  const incomingIsNewer =
    !Number.isFinite(currentTime) ||
    (Number.isFinite(incomingTime) && incomingTime >= currentTime);
  const base = incomingIsNewer ? incoming : current;
  const eventHistory = mergeRecordsById(
    Array.isArray(current.eventHistory) ? current.eventHistory as Array<Record<string, unknown>> : [],
    Array.isArray(incoming.eventHistory) ? incoming.eventHistory as Array<Record<string, unknown>> : [],
  ).sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)));
  const latestEvent = eventHistory.at(-1);
  // Two clock states, and neither of them ends the job. Finishing is a
  // deliberate act on the phone, so only the phone's own status can say a job
  // is completed or invoiced — clocking out just stops billable time.
  const statusByAction: Record<string, string> = {
    clock_in: "in_progress",
    clock_out: "clocked_out",
    // A job last saved during the break era resumes simply off the clock.
    break_start: "clocked_out",
    break_end: "in_progress",
  };
  const finished = base.status === "invoiced" || base.status === "completed";
  const resolvedStatus = finished
    ? String(base.status)
    : statusByAction[String(latestEvent?.action || "")] || base.status;

  return {
    ...base,
    id: incoming.id,
    status: resolvedStatus,
    endedAt:
      resolvedStatus === "completed" || resolvedStatus === "invoiced"
        ? base.endedAt || latestEvent?.occurredAt || null
        // Clocking out stops billable time but does not end the job, so an
        // unfinished job never carries an end date.
        : null,
    createdAt: current.createdAt || incoming.createdAt,
    materials: mergeRecordsById(
      Array.isArray(current.materials) ? current.materials as Array<Record<string, unknown>> : [],
      Array.isArray(incoming.materials) ? incoming.materials as Array<Record<string, unknown>> : [],
    ),
    timeEntries: mergeRecordsById(
      Array.isArray(current.timeEntries) ? current.timeEntries as Array<Record<string, unknown>> : [],
      Array.isArray(incoming.timeEntries) ? incoming.timeEntries as Array<Record<string, unknown>> : [],
    ).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt))),
    eventHistory,
    receipts: mergeRecordsById(
      Array.isArray(current.receipts) ? current.receipts as Array<Record<string, unknown>> : [],
      Array.isArray(incoming.receipts) ? incoming.receipts as Array<Record<string, unknown>> : [],
    ),
    estimate: mergeEstimate(current.estimate, base.estimate),
  };
}

/**
 * The customer's answer to an estimate is written by the portal, not a phone,
 * so a phone that has not pulled yet will push its older copy still marked
 * "sent". The answer is monotonic for one sent link (one token): once the
 * stored copy has a response, a push that lacks one keeps the stored answer.
 * Re-sending an edited estimate mints a new token, which is how the mechanic
 * deliberately starts a fresh approval.
 */
function mergeEstimate(current: unknown, incoming: unknown): unknown {
  const stored = current as Record<string, unknown> | null | undefined;
  const next = incoming as Record<string, unknown> | null | undefined;
  if (!next) return incoming ?? null;
  if (!stored?.respondedAt || stored.token !== next.token || next.respondedAt) return next;
  const decisions = new Map(
    (Array.isArray(stored.lines) ? stored.lines : []).map((line: Record<string, unknown>) =>
      [String(line.id), line.decision]),
  );
  return {
    ...next,
    status: stored.status,
    respondedAt: stored.respondedAt,
    signatureName: stored.signatureName,
    lines: (Array.isArray(next.lines) ? next.lines : []).map((line: Record<string, unknown>) =>
      decisions.has(String(line.id)) ? { ...line, decision: decisions.get(String(line.id)) } : line),
  };
}

function receiptPath(
  pathname: string,
): { jobId: string; receiptId: string } | null {
  const match = /^\/api\/jobs\/([^/]+)\/receipts\/([^/]+)$/.exec(pathname);
  return match
    ? {
        jobId: decodeURIComponent(match[1]),
        receiptId: decodeURIComponent(match[2]),
      }
    : null;
}

function cleanText(value: unknown, max: number): string {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
}

function todayInBookingZone(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BOOKING_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addIsoDays(iso: string, count: number): string {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function isoDayOfWeek(iso: string): number {
  return new Date(`${iso}T12:00:00Z`).getUTCDay();
}

function bookingWindow(weeksValue: string | null): { start: string; end: string; days: string[] } {
  const requestedWeeks = Number.parseInt(String(weeksValue || DEFAULT_BOOKING_WEEKS), 10);
  const weeks = Math.min(MAX_BOOKING_WEEKS, Math.max(1, requestedWeeks || DEFAULT_BOOKING_WEEKS));
  const today = todayInBookingZone();
  const start = addIsoDays(today, 1);
  const end = addIsoDays(today, (weeks * 7) - isoDayOfWeek(today) - 1);
  const days: string[] = [];

  for (let cursor = start, guard = 0; cursor <= end && guard < 50; cursor = addIsoDays(cursor, 1), guard += 1) {
    if (BOOKING_DAYS.has(isoDayOfWeek(cursor))) days.push(cursor);
  }
  return { start, end, days };
}

async function websiteAvailability(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const window = bookingWindow(url.searchParams.get("weeks"));
  const result = await env.DB.prepare(
    `SELECT day FROM website_bookings
     WHERE day >= ?1 AND day <= ?2
     ORDER BY day ASC`,
  )
    .bind(window.start, window.end)
    .all<WebsiteBookingRow>();
  const taken = new Set((result.results || []).map((row) => row.day));
  return json(request, {
    ok: true,
    open: window.days.filter((day) => !taken.has(day)),
    taken: [...taken],
    today: todayInBookingZone(),
  });
}

async function withinWebsiteBookingLimit(request: Request, env: Env): Promise<boolean> {
  const caller = request.headers.get("CF-Connecting-IP") || "unknown";
  const hour = Math.floor(Date.now() / 3_600_000);
  const bucket = `${caller}|${hour}`;
  const expiresAt = (hour + 2) * 3_600;
  const row = await env.DB.prepare(
    `INSERT INTO website_booking_rate (bucket, count, expires_at) VALUES (?1, 1, ?2)
     ON CONFLICT(bucket) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(bucket, expiresAt)
    .first<{ count: number }>();
  if ((row?.count ?? 0) === 1) {
    await env.DB.prepare("DELETE FROM website_booking_rate WHERE expires_at < ?1")
      .bind(Math.floor(Date.now() / 1000))
      .run();
  }
  return (row?.count ?? 0) <= 5;
}

// Tells Thomas about a booking that is already in D1. One retry, then a log
// line; it never changes what the customer is told.
async function notifyBooking(env: Env, payload: Record<string, unknown>): Promise<void> {
  if (!env.BOOKING_NOTIFY_URL) return;
  const body = JSON.stringify(payload);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(env.BOOKING_NOTIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (res.ok) return;
      console.error(`booking notify ${payload.jobId} attempt ${attempt}: HTTP ${res.status}`);
    } catch (err) {
      console.error(`booking notify ${payload.jobId} attempt ${attempt}: ${String(err)}`);
    }
  }
}

async function bookWebsiteDay(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!(await withinWebsiteBookingLimit(request, env))) {
    return json(request, { ok: false, reason: "rate_limited" }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(request, { ok: false, reason: "invalid_json" }, 400);
  }

  const name = cleanText(body.name, 80);
  const phone = cleanText(body.phone, 30);
  const email = cleanText(body.email, 120);
  const location = cleanText(body.location, 160);
  const issue = cleanText(body.issue, 800);
  const year = cleanText(body.year, 4);
  const make = cleanText(body.make, 40);
  const model = cleanText(body.model, 40);
  const jobType = cleanText(body.jobType, 40) || "Not sure yet";
  const requestedDay = cleanText(body.requestedDay, 10);
  const window = bookingWindow(String(DEFAULT_BOOKING_WEEKS));
  const errors: string[] = [];
  if (!name) errors.push("name");
  if (phone.replace(/\D/g, "").length < 10) errors.push("phone");
  if (!issue) errors.push("issue");
  if (!/^\d{4}$/.test(year)) errors.push("year");
  if (!make) errors.push("make");
  if (!model) errors.push("model");
  if (!window.days.includes(requestedDay)) errors.push("requestedDay");
  if (errors.length) return json(request, { ok: false, errors }, 400);

  const now = new Date().toISOString();
  const jobId = `WEB-${requestedDay.replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  const booking = {
    source: "gold-mobile-mechanic-site",
    name,
    phone,
    email,
    location,
    issue,
    year,
    make,
    model,
    vehicle: [year, make, model].filter(Boolean).join(" "),
    jobType,
    requestedDay,
    submittedAt: now,
  };
  const job = {
    id: jobId,
    customerName: name,
    customerEmail: email,
    customerPhone: phone,
    vehicleYear: year,
    vehicleMake: make,
    vehicleModel: model,
    vehiclePlate: "",
    requestedDay,
    laborRateCents: 0,
    agreedWork: [
      `Website request for ${requestedDay}.`,
      `Phone: ${phone}`,
      `Location: ${location || "Not provided"}`,
      `Service location: ${jobType}`,
      "",
      issue,
      "",
      "Confirm the day, scope, and labor rate with the customer before starting.",
    ].join("\n"),
    materials: [],
    suggestions: "",
    status: "draft",
    receiptReview: false,
    laborAmountCents: null,
    laborAdjustmentCents: 0,
    difficultyLevel: "Standard",
    createdAt: now,
    startedAt: null,
    endedAt: null,
    timeEntries: [],
    eventHistory: [],
    receipts: [],
    invoice: null,
    updatedAt: now,
  };

  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO website_bookings (day, job_id, data, created_at) VALUES (?1, ?2, ?3, ?4)",
      ).bind(requestedDay, jobId, JSON.stringify(booking), now),
      env.DB.prepare(
        "INSERT INTO jobs (id, data, updated_at) VALUES (?1, ?2, ?3)",
      ).bind(jobId, JSON.stringify(job), now),
    ]);
  } catch {
    const availability = await env.DB.prepare(
      "SELECT day FROM website_bookings WHERE day >= ?1 AND day <= ?2 ORDER BY day ASC",
    )
      .bind(window.start, window.end)
      .all<WebsiteBookingRow>();
    const taken = new Set((availability.results || []).map((row) => row.day));
    if (taken.has(requestedDay)) {
      return json(request, {
        ok: false,
        reason: "day_taken",
        requestedDay,
        open: window.days.filter((day) => !taken.has(day)),
      }, 409);
    }
    return json(request, { ok: false, reason: "save_failed" }, 503);
  }

  const notified = notifyBooking(env, { ...booking, jobId });
  if (ctx) ctx.waitUntil(notified);
  else await notified;

  return json(request, { ok: true, dayHeld: true, requestedDay, jobId }, 201);
}

async function listJobs(request: Request, env: Env): Promise<Response> {
  const result = await env.DB.prepare(
    "SELECT data FROM jobs ORDER BY updated_at DESC",
  ).all<StoredJobRow>();
  const jobs = (result.results || []).flatMap((row) => {
    try {
      return [JSON.parse(row.data)];
    } catch {
      return [];
    }
  });
  return json(request, { jobs, serverTime: new Date().toISOString() });
}

async function putJob(
  request: Request,
  env: Env,
  jobId: string,
): Promise<Response> {
  let job: Record<string, unknown>;
  try {
    job = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(request, { error: "Job body must be valid JSON." }, 400);
  }

  if (!job || job.id !== jobId || !job.customerName || !job.status) {
    return json(request, { error: "Job identity and required fields are invalid." }, 400);
  }

  const incoming = job;
  const incomingEvents = Array.isArray(incoming.eventHistory)
    ? (incoming.eventHistory as Array<Record<string, unknown>>)
    : [];

  // Two writers touch a job row: this phone save and a customer answering an
  // estimate link. Each reads, merges and writes back, so a blind overwrite
  // could erase whatever the other wrote in between — a signed approval lost
  // without a trace. The write lands only while the row is still exactly what
  // was read; otherwise it reads again and re-merges. Out of attempts, it
  // answers 503 and the phone keeps the job queued and retries.
  for (let attempt = 0; attempt < JOB_WRITE_ATTEMPTS; attempt += 1) {
    const existingRow = await env.DB.prepare("SELECT data FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<StoredJobRow>();
    let existing: Record<string, unknown> | null = null;
    if (existingRow?.data) {
      try {
        existing = JSON.parse(existingRow.data) as Record<string, unknown>;
      } catch {
        existing = null;
      }
    }

    // Clock events written one-at-a-time by /events are the authority on the
    // ledger, and they are folded in BEFORE the merge: the merge reads the last
    // event to decide whether the job is on the clock, so handing it a history
    // that is missing an event already recorded would resolve a stale status.
    const candidate: Record<string, unknown> = {
      ...incoming,
      eventHistory: mergeRecordsById(await storedEvents(env, jobId), incomingEvents)
        .sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt))),
    };
    const merged = mergeJobs(existing, candidate);

    // The row's updated_at is server time (it only ever orders the job list), but
    // the body keeps the phone's own timestamp. mergeJobs compares one phone's
    // clock against another's, and overwriting it here would make every device
    // whose clock trails the server look permanently stale.
    const updatedAt = new Date().toISOString();
    merged.updatedAt = String(merged.updatedAt || updatedAt);
    const data = JSON.stringify(merged);
    const result = existingRow
      ? await env.DB.prepare(
        "UPDATE jobs SET data = ?1, updated_at = ?2 WHERE id = ?3 AND data = ?4",
      ).bind(data, updatedAt, jobId, existingRow.data).run()
      : await env.DB.prepare(
        "INSERT INTO jobs (id, data, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO NOTHING",
      ).bind(jobId, data, updatedAt).run();
    if (rowsChanged(result) > 0) return json(request, { job: merged, updatedAt });
  }

  return json(request, { error: "The job changed while it was saving. It will retry on its own." }, 503);
}

/**
 * Rows a D1 write touched; 0 means a compare-and-swap lost the race. D1
 * documents `meta.changes`; `rows_written` is a belt-and-braces fallback so a
 * missing field can never turn every phone save into a 503.
 */
function rowsChanged(result: unknown): number {
  const meta = (result as { meta?: { changes?: number | bigint; rows_written?: number } } | null)?.meta;
  return Number(meta?.changes ?? meta?.rows_written ?? 0);
}

async function storedEvents(
  env: Env,
  jobId: string,
): Promise<Array<Record<string, unknown>>> {
  const result = await env.DB.prepare(
    "SELECT id, action, occurred_at FROM job_events WHERE job_id = ? ORDER BY occurred_at",
  )
    .bind(jobId)
    .all<{ id: string; action: string; occurred_at: string }>();
  return (result.results || []).map((row) => ({
    id: row.id,
    action: row.action,
    occurredAt: row.occurred_at,
  }));
}

/**
 * Records ONE clock in or clock out, on its own, the moment it happens. The
 * whole-job PUT still follows, but this row is what makes the event durable
 * even if that PUT never lands.
 */
async function putJobEvent(
  request: Request,
  env: Env,
  jobId: string,
): Promise<Response> {
  let event: Record<string, unknown>;
  try {
    event = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(request, { error: "Event body must be valid JSON." }, 400);
  }

  const id = typeof event?.id === "string" ? event.id : "";
  const action = String(event?.action || "");
  const occurredAt = String(event?.occurredAt || "");
  if (!id || !CLOCK_ACTIONS.has(action) || !Number.isFinite(Date.parse(occurredAt))) {
    return json(request, { error: "Event id, action, and occurredAt are required." }, 400);
  }

  // The id is generated on the phone and replayed by the offline queue, so the
  // insert has to be idempotent rather than an error on the second attempt.
  await env.DB.prepare(
    `INSERT INTO job_events (id, job_id, action, occurred_at, recorded_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  )
    .bind(id, jobId, action, occurredAt, new Date().toISOString())
    .run();

  return json(request, { recorded: true, id, jobId, action, occurredAt });
}

async function withinPortalRateLimit(request: Request, env: Env): Promise<boolean> {
  const caller = request.headers.get("CF-Connecting-IP") || "unknown";
  const nowSeconds = Math.floor(Date.now() / 1000);
  const window = Math.floor(nowSeconds / PORTAL_RATE_WINDOW_SECONDS);
  const expiresAt = (window + 1) * PORTAL_RATE_WINDOW_SECONDS;
  try {
    const row = await env.DB.prepare(
      `INSERT INTO portal_rate (bucket, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
      .bind(`${caller}|${window}`, expiresAt)
      .first<{ count: number }>();
    if ((row?.count ?? 0) === 1) {
      await env.DB.prepare(`DELETE FROM portal_rate WHERE expires_at < ?1`)
        .bind(nowSeconds)
        .run();
    }
    return (row?.count ?? 0) <= PORTAL_RATE_LIMIT;
  } catch {
    // The pages behind this are public, so a limiter outage must not take the
    // portal down with it.
    return true;
  }
}

/**
 * Customer portal sign-in: first name + phone number in, that customer's own
 * filed invoices out. Deliberately returns invoice-facing fields only — never
 * the internal ledger, receipts, cost basis, or another customer's job.
 */
/**
 * One customer's filed invoices, keyed by the opaque id the directory hands
 * out. Grouping is by name + phone so two different people who share a name
 * stay separate, but the phone never appears in the key or the response — the
 * portal publishes who was worked on and what it cost, not how to reach them.
 */
function customerKey(name: unknown, phone: unknown): string {
  const normalizedName = String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  // FNV-1a: short, stable, and dependency-free. This is an identifier, not a
  // security boundary — the portal is public by design.
  let hash = 0x811c9dc5;
  for (const character of `${normalizedName}|${phoneDigits(phone)}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0");
}

type PortalInvoice = {
  jobId: unknown;
  invoiceNumber: unknown;
  createdAt: unknown;
  vehicle: string;
  agreedWork: unknown;
  suggestions: unknown;
  laborCents: unknown;
  partsCents: unknown;
  totalCents: unknown;
  workSeconds: unknown;
  quotedCents: unknown;
  shopSuppliesCents: unknown;
  taxCents: unknown;
  depositCents: unknown;
  balanceDueCents: unknown;
  discountCents: unknown;
  paidCents: number;
  voided: boolean;
  inspection: PortalInspectionItem[];
  payUrl: string;
  flatLabor: boolean;
};

type PortalInspectionItem = { group: string; label: string; rating: string; note: string };

const INSPECTION_RATINGS = new Set(["good", "fair", "poor"]);

/**
 * The customer's view of a walkaround inspection: rated items with the
 * mechanic's note. Photos and internal ids stay on the phone. Mirrors
 * portalInspection in docs/shop-extras.js.
 */
function portalInspectionItems(value: unknown): PortalInspectionItem[] {
  const items = (value as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && typeof item === "object" && INSPECTION_RATINGS.has(String((item as Record<string, unknown>).rating)))
    .slice(0, 80)
    .map((item) => {
      const row = item as Record<string, unknown>;
      return {
        group: String(row.group || "").slice(0, 60),
        label: String(row.label || "").slice(0, 80),
        rating: String(row.rating),
        note: String(row.note || "").slice(0, 280),
      };
    });
}

/**
 * The card link the customer may tap from their page: only a Stripe link, only
 * while something is owed, and only when it was made for exactly that amount.
 * A link minted before a partial payment would overcharge, so it is hidden.
 */
function portalPayUrl(job: Record<string, unknown>, invoice: Record<string, unknown>): string {
  const link = job.paymentLink as Record<string, unknown> | null | undefined;
  const url = String(link?.url || "");
  if (!/^https:\/\/(buy|checkout)\.stripe\.com\//.test(url) || job.billingFlag === "void") return "";
  const owed = Math.max(0, Math.round(Number(invoice.balanceDueCents ?? invoice.totalCents ?? 0) || 0) - portalPaidCents(job.payments));
  return owed > 0 && Math.round(Number(link?.invoiceCents) || 0) === owed ? url : "";
}

/** Money received against the filed bill, net of refunds. Voided rows count for nothing. */
function portalPaidCents(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  let net = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (row.voided) continue;
    const amount = Math.max(0, Math.round(Number(row.amountCents) || 0));
    net += row.kind === "refund" ? -amount : amount;
  }
  return net;
}

type PortalCustomer = {
  id: string;
  name: string;
  vehicles: string[];
  invoices: PortalInvoice[];
};

/**
 * Every customer with at least one filed invoice, grouped and ready to browse.
 *
 * Read in JS rather than by a WHERE clause: names live inside the job's JSON
 * body, and one mechanic's job list is small enough to read in full.
 *
 * Deliberately excluded from every response: phone numbers, email addresses,
 * receipts, cost basis, the clock ledger, and any job that has not been
 * invoiced. The portal is open by design — that is Thomas's call — but it
 * publishes finished bills, not contact details or an open job in progress.
 */
async function portalCustomers(env: Env): Promise<PortalCustomer[]> {
  const result = await env.DB.prepare(
    "SELECT data FROM jobs ORDER BY updated_at DESC",
  ).all<StoredJobRow>();

  const customers = new Map<string, PortalCustomer>();
  for (const row of result.results || []) {
    let job: Record<string, unknown>;
    try {
      job = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const invoice = job.invoice as Record<string, unknown> | undefined;
    if (!invoice || job.status !== "invoiced") continue;

    const name = String(job.customerName || "").trim();
    if (!name) continue;
    const id = customerKey(name, job.customerPhone);
    const vehicle = [job.vehicleYear, job.vehicleMake, job.vehicleModel]
      .filter(Boolean)
      .join(" ");

    const customer = customers.get(id) || { id, name, vehicles: [], invoices: [] };
    if (vehicle && !customer.vehicles.includes(vehicle)) customer.vehicles.push(vehicle);
    customer.invoices.push({
      jobId: job.id,
      invoiceNumber: invoice.invoiceNumber,
      createdAt: invoice.createdAt,
      vehicle,
      vehicleVin: portalVin(job.vehicleVin),
      // The terms the invoice was filed with (snapshotted on the phone).
      finePrint: String(invoice.finePrint || "").slice(0, 4000),
      agreedWork: job.agreedWork || "",
      suggestions: job.suggestions || "",
      laborCents: invoice.laborCents ?? 0,
      partsCents: invoice.materialsCents ?? 0,
      totalCents: invoice.totalCents ?? 0,
      workSeconds: invoice.workSeconds ?? 0,
      quotedCents: invoice.quotedCents ?? 0,
      shopSuppliesCents: invoice.shopSuppliesCents ?? 0,
      taxCents: invoice.taxCents ?? 0,
      depositCents: invoice.depositCents ?? 0,
      // What is still owed after payments recorded on the phone. Written off
      // and warranty are the shop's internal calls and are not published.
      balanceDueCents: job.billingFlag === "void"
        ? 0
        : Math.max(0, Math.round(Number(invoice.balanceDueCents ?? invoice.totalCents ?? 0) || 0) - portalPaidCents(job.payments)),
      discountCents: invoice.discountCents ?? 0,
      paidCents: Math.max(0, portalPaidCents(job.payments)),
      voided: job.billingFlag === "void",
      inspection: portalInspectionItems(job.inspection),
      payUrl: portalPayUrl(job, invoice),
      flatLabor: Boolean(invoice.flatLabor),
    });
    customers.set(id, customer);
  }

  for (const customer of customers.values()) {
    customer.invoices.sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  return [...customers.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}

/** The browsable directory: every customer, newest invoice first inside each. */
async function portalDirectory(request: Request, env: Env): Promise<Response> {
  if (!(await withinPortalRateLimit(request, env))) {
    return json(request, { error: "The portal is busy. Try again in a moment." }, 429);
  }
  const customers = await portalCustomers(env);
  return json(request, {
    customers: customers.map((customer) => ({
      id: customer.id,
      name: customer.name,
      vehicles: customer.vehicles,
      invoiceCount: customer.invoices.length,
      latestAt: customer.invoices[0]?.createdAt ?? null,
    })),
  });
}

/** One customer's profile, opened from the directory. */
async function portalCustomer(
  request: Request,
  env: Env,
  id: string,
): Promise<Response> {
  if (!(await withinPortalRateLimit(request, env))) {
    return json(request, { error: "The portal is busy. Try again in a moment." }, 429);
  }
  const customer = (await portalCustomers(env)).find((entry) => entry.id === id);
  if (!customer) return json(request, { error: "No such customer." }, 404);
  return json(request, { customer });
}

// ------------------------------------------------------- estimate approval
//
// Public like the rest of the portal, but an estimate is reached only by its
// unguessable token (128 random bits minted on the phone), never listed. It is
// the one public view of a job that is NOT finished: whoever holds the link
// sees the customer's first name, the vehicle, the priced lines and the
// mechanic's note — never a phone, email, cost basis, receipt or clock ledger.
// Pulling the estimate back on the phone clears the token and kills the link.

const ESTIMATE_TOKEN = /^[A-Za-z0-9_-]{20,64}$/;

function centsOf(value: unknown): number {
  const n = Math.round(Number(value) || 0);
  return Number.isFinite(n) ? n : 0;
}

function estimateLineCents(line: Record<string, unknown>): number {
  return Math.max(0, Math.round(Number(line.quantity || 0) * centsOf(line.unitCents)));
}

function liveEstimate(job: Record<string, unknown> | null, token: string): boolean {
  const estimate = job?.estimate as Record<string, unknown> | undefined;
  return estimate?.token === token
    && (estimate.status === "sent" || estimate.status === "responded");
}

async function findEstimateJob(
  env: Env,
  token: string,
): Promise<Record<string, unknown> | null> {
  const result = await env.DB.prepare("SELECT data FROM jobs").all<StoredJobRow>();
  for (const row of result.results || []) {
    try {
      const job = JSON.parse(row.data) as Record<string, unknown>;
      if (liveEstimate(job, token)) return job;
    } catch {
      continue;
    }
  }
  return null;
}

/** A VIN is letters and digits only, at most 17; anything else is dropped. */
function portalVin(value: unknown): string {
  return String(value ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 17);
}

function publicEstimate(job: Record<string, unknown>) {
  const estimate = job.estimate as Record<string, unknown>;
  const lines = (Array.isArray(estimate.lines) ? estimate.lines : []) as Array<Record<string, unknown>>;
  return {
    // The shop's own prefix (GMM, BFS...) gets -EST-, matching the paper the
    // phone prints; website-booking ids (WEB-...) stay as they are, as there.
    estimateNumber: String(job.id || "").replace(/^(?!WEB-)([A-Z]{2,5})-(?!EST-)/, "$1-EST-"),
    firstName: String(job.customerName || "").trim().split(/\s+/)[0] || "",
    vehicle: [job.vehicleYear, job.vehicleMake, job.vehicleModel].filter(Boolean).join(" "),
    vehicleVin: portalVin(job.vehicleVin),
    // The shop's own terms, as they stood when the estimate was sent: the
    // customer reads them before signing.
    finePrint: String(estimate.finePrint || "").slice(0, 4000),
    sentAt: estimate.sentAt || null,
    status: estimate.status,
    respondedAt: estimate.respondedAt || null,
    signatureName: estimate.respondedAt ? estimate.signatureName || "" : "",
    notes: String(estimate.notes || ""),
    taxRatePct: Number(estimate.taxRatePct || 0),
    shopSuppliesPct: Number(estimate.shopSuppliesPct || 0),
    depositCents: centsOf(estimate.depositCents),
    lines: lines.map((line) => ({
      id: String(line.id),
      kind: String(line.kind || "labor"),
      description: String(line.description || ""),
      quantity: Number(line.quantity || 0),
      unitCents: centsOf(line.unitCents),
      amountCents: estimateLineCents(line),
      decision: String(line.decision || "pending"),
    })),
  };
}

async function portalEstimate(request: Request, env: Env, token: string): Promise<Response> {
  if (!(await withinPortalRateLimit(request, env))) {
    return json(request, { error: "The portal is busy. Try again in a moment." }, 429);
  }
  if (!ESTIMATE_TOKEN.test(token)) return json(request, { error: "No such estimate." }, 404);
  const job = await findEstimateJob(env, token);
  if (!job) return json(request, { error: "This estimate link is no longer active." }, 404);
  return json(request, { estimate: publicEstimate(job) });
}

async function decideEstimate(request: Request, env: Env, token: string): Promise<Response> {
  if (!(await withinPortalRateLimit(request, env))) {
    return json(request, { error: "The portal is busy. Try again in a moment." }, 429);
  }
  if (!ESTIMATE_TOKEN.test(token)) return json(request, { error: "No such estimate." }, 404);
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(request, { error: "Send your answers as JSON." }, 400);
  }
  const signatureName = cleanText(body.signatureName, 80);
  if (signatureName.length < 2) {
    return json(request, { error: "Type your full name to sign." }, 400);
  }
  if (body.agree !== true) {
    return json(request, { error: "Tick the box to confirm your answers." }, 400);
  }
  const decisions = (body.decisions || {}) as Record<string, unknown>;

  const found = await findEstimateJob(env, token);
  if (!found) return json(request, { error: "This estimate link is no longer active." }, 404);
  const jobId = String(found.id);

  // Compare-and-swap, like putJob: a phone save landing between this read and
  // this write must not be erased, and must not erase this answer either.
  for (let attempt = 0; attempt < JOB_WRITE_ATTEMPTS; attempt += 1) {
    const row = await env.DB.prepare("SELECT data FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<StoredJobRow>();
    let job: Record<string, unknown> | null = null;
    try {
      job = row?.data ? JSON.parse(row.data) as Record<string, unknown> : null;
    } catch {
      job = null;
    }
    if (!row || !job || !liveEstimate(job, token)) {
      return json(request, { error: "This estimate link is no longer active." }, 404);
    }
    const estimate = job.estimate as Record<string, unknown>;
    if (estimate.status !== "sent") {
      return json(request, { error: "This estimate was already answered. Call the shop to change it." }, 409);
    }
    const lines = (Array.isArray(estimate.lines) ? estimate.lines : []) as Array<Record<string, unknown>>;
    if (!lines.length) {
      return json(request, { error: "This estimate has nothing on it to approve. Call the shop." }, 409);
    }
    for (const line of lines) {
      const answer = decisions[String(line.id)];
      if (answer !== "approved" && answer !== "declined") {
        return json(request, { error: "Approve or decline every line before signing." }, 400);
      }
    }
    job.estimate = {
      ...estimate,
      status: "responded",
      respondedAt: new Date().toISOString(),
      signatureName,
      lines: lines.map((line) => ({ ...line, decision: decisions[String(line.id)] })),
    };
    // updated_at only orders the list; the body keeps the phone's own clock (see
    // putJob), and mergeEstimate protects this answer from a stale phone push.
    const result = await env.DB.prepare(
      "UPDATE jobs SET data = ?1, updated_at = ?2 WHERE id = ?3 AND data = ?4",
    )
      .bind(JSON.stringify(job), new Date().toISOString(), jobId, row.data)
      .run();
    if (rowsChanged(result) > 0) return json(request, { estimate: publicEstimate(job) });
  }
  return json(request, { error: "The shop was saving this job at the same moment. Tap Sign and send again." }, 503);
}

async function deleteJob(
  request: Request,
  env: Env,
  jobId: string,
): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM receipts WHERE job_id = ?").bind(jobId),
    env.DB.prepare("DELETE FROM website_bookings WHERE job_id = ?").bind(jobId),
    env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(jobId),
  ]);
  return json(request, { deleted: true, jobId });
}

async function putReceipt(
  request: Request,
  env: Env,
  jobId: string,
  receiptId: string,
): Promise<Response> {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_RECEIPT_BYTES) {
    return json(request, { error: "Receipt image exceeds the 900 KB sync limit." }, 413);
  }

  const buffer = await request.arrayBuffer();
  if (!buffer.byteLength || buffer.byteLength > MAX_RECEIPT_BYTES) {
    return json(request, { error: "Receipt image is empty or too large." }, 413);
  }

  const mimeType = request.headers.get("Content-Type") || "image/jpeg";
  if (!mimeType.startsWith("image/")) {
    return json(request, { error: "Receipt must be an image." }, 415);
  }

  const exists = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?")
    .bind(jobId)
    .first();
  if (!exists) {
    return json(request, { error: "Save the job before uploading its receipt." }, 409);
  }

  const updatedAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO receipts (id, job_id, mime_type, data_base64, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       job_id = excluded.job_id,
       mime_type = excluded.mime_type,
       data_base64 = excluded.data_base64,
       updated_at = excluded.updated_at`,
  )
    .bind(
      receiptId,
      jobId,
      mimeType,
      arrayBufferToBase64(buffer),
      updatedAt,
    )
    .run();

  return json(request, { id: receiptId, jobId, updatedAt }, 201);
}

async function getReceipt(
  request: Request,
  env: Env,
  jobId: string,
  receiptId: string,
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT mime_type, data_base64
     FROM receipts
     WHERE id = ? AND job_id = ?`,
  )
    .bind(receiptId, jobId)
    .first<StoredReceiptRow>();

  if (!row) return json(request, { error: "Receipt not found." }, 404);

  const headers = corsHeaders(request);
  headers.set("Content-Type", row.mime_type);
  headers.set("Cache-Control", "private, no-store");
  return new Response(base64ToBytes(row.data_base64), { headers });
}

/**
 * Per-caller call ceiling for the billable voice routes. A single interview is
 * roughly a dozen calls, so the limit only ever trips on a runaway loop or an
 * outright abuse attempt — either of which would spend real ElevenLabs credit.
 */
async function withinVoiceRateLimit(request: Request, env: Env): Promise<boolean> {
  return withinRateLimit(request, env, "voice", VOICE_RATE_LIMIT, VOICE_RATE_WINDOW_SECONDS);
}

async function withinAssistantRateLimit(request: Request, env: Env): Promise<boolean> {
  return withinRateLimit(request, env, "ai", ASSISTANT_RATE_LIMIT, ASSISTANT_RATE_WINDOW_SECONDS);
}

/**
 * Per-caller cap shared by every billable route. The `prefix` keeps each
 * feature in its own bucket, so a long voice interview cannot use up the shop
 * agent's allowance or the other way round.
 */
// ---------------------------------------------------------- card payments

export type CardFee = {
  invoiceCents: number;
  feeCents: number;
  totalCents: number;
  /** True when the cap, not the full Stripe cost, set the fee. */
  capped: boolean;
};

function envNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : fallback;
}

/**
 * What the customer pays so the shop keeps the whole bill.
 *
 * Stripe takes its percent of the GROSS charge, not of the bill, so adding
 * 2.9% to the bill comes up short. Solving net = gross·(1 − p) − fixed for
 * gross is the only version where Thomas is actually made whole. An Instant
 * Payout fee, when set, comes off what is left, so it is grossed up first.
 * Rounded up: a cent short on every invoice is a cent lost on every invoice.
 */
export function cardFeeFor(
  invoiceCents: number,
  config: {
    percent?: number;
    fixedCents?: number;
    payoutPercent?: number;
    capPercent?: number;
  } = {},
): CardFee {
  const percent = (config.percent ?? 2.9) / 100;
  const fixed = config.fixedCents ?? 30;
  const payout = (config.payoutPercent ?? 0) / 100;
  const cap = config.capPercent ?? 3;

  const beforePayout = invoiceCents / (1 - payout);
  const gross = Math.ceil((beforePayout + fixed) / (1 - percent) - 1e-9);
  let feeCents = Math.max(0, gross - invoiceCents);
  let capped = false;
  if (cap > 0) {
    const ceiling = Math.floor((invoiceCents * cap) / 100);
    if (feeCents > ceiling) {
      feeCents = ceiling;
      capped = true;
    }
  }
  return { invoiceCents, feeCents, totalCents: invoiceCents + feeCents, capped };
}

function cardFeeConfig(env: Env) {
  return {
    percent: envNumber(env.STRIPE_FEE_PERCENT, 2.9),
    fixedCents: envNumber(env.STRIPE_FEE_FIXED_CENTS, 30),
    payoutPercent: envNumber(env.STRIPE_PAYOUT_FEE_PERCENT, 0),
    capPercent: envNumber(env.CARD_FEE_CAP_PERCENT, 3),
  };
}

/**
 * One form-encoded Stripe call. The idempotency key is what makes a retry on
 * dead signal safe: Stripe replays the first answer instead of creating a
 * second customer, price or link.
 */
async function stripeCall(
  env: Env,
  method: "GET" | "POST",
  path: string,
  params: Record<string, string | number> = {},
  idempotencyKey?: string,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) body.append(key, String(value));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    "Stripe-Version": "2024-06-20",
  };
  let target = `${STRIPE_API}${path}`;
  if (method === "GET") {
    target += `?${body.toString()}`;
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  }
  const response = await fetch(target, {
    method,
    headers,
    body: method === "POST" ? body.toString() : undefined,
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const error = payload.error as { message?: string } | undefined;
    throw new Error(error?.message || `Stripe answered ${response.status}.`);
  }
  return payload;
}

type PaymentLinkRow = {
  id: string;
  url: string;
  invoice_cents: number;
  fee_cents: number;
  total_cents: number;
};

/**
 * Builds — or hands back — the Stripe link for one filed invoice.
 *
 * The bill is read from the CLOUD copy of the job, never from the request
 * body: the amount a customer is charged must be the amount on the invoice
 * the shop filed, not whatever a request says it is. The phone syncs first.
 */
async function createPaymentLink(
  request: Request,
  env: Env,
  jobId: string,
): Promise<Response> {
  if (!env.STRIPE_SECRET_KEY) {
    return json(request, { error: "Card payments aren't set up yet." }, 503);
  }
  if (!(await withinRateLimit(
    request, env, "stripe", PAYMENT_LINK_RATE_LIMIT, PAYMENT_LINK_RATE_WINDOW_SECONDS,
  ))) {
    return json(request, { error: "Too many payment links at once. Try again in a few minutes." }, 429);
  }

  const row = await env.DB.prepare("SELECT data FROM jobs WHERE id = ?")
    .bind(jobId)
    .first<StoredJobRow>();
  if (!row) return json(request, { error: "That job hasn't synced yet." }, 404);
  const job = JSON.parse(row.data) as Record<string, unknown>;
  const invoice = job.invoice as Record<string, unknown> | undefined;
  if (!invoice || job.status !== "invoiced") {
    return json(request, { error: "File the invoice before sending a payment link." }, 409);
  }
  const invoiceNumber = String(invoice.invoiceNumber || jobId);
  if (job.billingFlag === "void") {
    return json(request, { error: "This invoice is void. There is nothing to charge." }, 409);
  }
  // A deposit or a payment already recorded on the phone comes off: the card
  // link charges only what is still owed.
  const depositCents = Math.max(0, Math.round(Number(invoice.depositCents) || 0));
  const paidCents = portalPaidCents(job.payments);
  const invoiceCents = Math.max(0, Math.round(Number(invoice.balanceDueCents ?? invoice.totalCents) || 0) - paidCents);
  if ((depositCents || paidCents > 0) && invoiceCents <= 0) {
    return json(request, { error: "Payments already cover this bill. Nothing is left to charge." }, 400);
  }
  if (invoiceCents < STRIPE_MIN_CENTS) {
    return json(request, { error: "Stripe can't charge a bill under $0.50." }, 400);
  }

  const fee = cardFeeFor(invoiceCents, cardFeeConfig(env));

  // Same bill, same link. A double tap or a resend never mints a second link.
  const existing = await env.DB.prepare(
    `SELECT id, url, invoice_cents, fee_cents, total_cents FROM stripe_payment_links
     WHERE job_id = ?1 AND invoice_number = ?2 AND invoice_cents = ?3
       AND fee_cents = ?4 AND active = 1
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(jobId, invoiceNumber, invoiceCents, fee.feeCents).first<PaymentLinkRow>();
  if (existing) {
    return json(request, {
      url: existing.url,
      invoiceNumber,
      invoiceCents: existing.invoice_cents,
      feeCents: existing.fee_cents,
      totalCents: existing.total_cents,
      capped: fee.capped,
      reused: true,
    });
  }

  // The link count is in the key because a bill reopened and refiled back to
  // an earlier total would otherwise replay that earlier — now switched off —
  // link from Stripe's idempotency cache.
  const prior = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM stripe_payment_links WHERE job_id = ?",
  ).bind(jobId).first<{ n: number }>();
  const key = `gmm-${jobId}-${invoiceNumber}-${invoiceCents}-${fee.feeCents}-${prior?.n ?? 0}`;
  const name = String(job.customerName || "").trim();
  const email = String(job.customerEmail || "").trim();
  const phone = String(job.customerPhone || "").trim();
  const vehicle = [job.vehicleYear, job.vehicleMake, job.vehicleModel].filter(Boolean).join(" ");

  try {
    // Customer: reuse the one Stripe already has for this email, so a repeat
    // customer is one record with their whole payment history on it.
    let customerId = "";
    if (email) {
      const found = await stripeCall(env, "GET", "/customers", { email, limit: 1 });
      const first = (found.data as Array<{ id: string }> | undefined)?.[0];
      if (first) customerId = first.id;
    }
    if (!customerId) {
      const params: Record<string, string> = { "metadata[gmm_job]": jobId };
      if (name) params.name = name;
      if (email) params.email = email;
      if (phone) params.phone = phone;
      customerId = String((await stripeCall(env, "POST", "/customers", params, `${key}-customer`)).id);
    }

    const invoicePrice = await stripeCall(env, "POST", "/prices", {
      currency: "usd",
      unit_amount: invoiceCents,
      "product_data[name]": `Invoice ${invoiceNumber}${depositCents ? " balance due" : ""}${vehicle ? ` — ${vehicle}` : ""}`,
    }, `${key}-price`);

    const linkParams: Record<string, string | number> = {
      "line_items[0][price]": String(invoicePrice.id),
      "line_items[0][quantity]": 1,
      // The fee is only honest for cards, so cards are the only way to pay.
      "payment_method_types[0]": "card",
      "restrictions[completed_sessions][limit]": 1,
      "metadata[gmm_job]": jobId,
      "metadata[gmm_invoice]": invoiceNumber,
      "metadata[stripe_customer]": customerId,
      "payment_intent_data[description]": `${shopLabel(env)} ${invoiceNumber}`,
      "payment_intent_data[metadata][gmm_job]": jobId,
      "payment_intent_data[metadata][gmm_invoice]": invoiceNumber,
      "payment_intent_data[metadata][stripe_customer]": customerId,
    };
    if (fee.feeCents > 0) {
      const feePrice = await stripeCall(env, "POST", "/prices", {
        currency: "usd",
        unit_amount: fee.feeCents,
        "product_data[name]": "Card processing fee",
      }, `${key}-fee`);
      linkParams["line_items[1][price]"] = String(feePrice.id);
      linkParams["line_items[1][quantity]"] = 1;
    }
    const link = await stripeCall(env, "POST", "/payment_links", linkParams, `${key}-link`);
    const url = String(link.url || "");
    if (!url) throw new Error("Stripe did not return a link.");

    // A reopened invoice with a new total: switch the stale link off so the
    // customer cannot pay the old amount. Best effort — a failure here leaves
    // an extra link, never a wrong charge on the new one.
    const stale = await env.DB.prepare(
      "SELECT id FROM stripe_payment_links WHERE job_id = ?1 AND active = 1",
    ).bind(jobId).all<{ id: string }>();
    for (const old of stale.results || []) {
      try {
        await stripeCall(env, "POST", `/payment_links/${old.id}`, { active: "false" });
      } catch {
        // Leave it marked active so the next attempt tries again.
        continue;
      }
      await env.DB.prepare("UPDATE stripe_payment_links SET active = 0 WHERE id = ?")
        .bind(old.id).run();
    }

    await env.DB.prepare(
      `INSERT OR REPLACE INTO stripe_payment_links
         (id, job_id, invoice_number, invoice_cents, fee_cents, total_cents,
          url, stripe_customer_id, active, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)`,
    ).bind(
      String(link.id), jobId, invoiceNumber, invoiceCents, fee.feeCents,
      fee.totalCents, url, customerId, new Date().toISOString(),
    ).run();

    return json(request, {
      url,
      invoiceNumber,
      invoiceCents,
      feeCents: fee.feeCents,
      totalCents: fee.totalCents,
      capped: fee.capped,
      reused: false,
    });
  } catch (error) {
    return json(request, {
      error: `Stripe couldn't make the link: ${(error as Error).message}`,
    }, 502);
  }
}

async function withinRateLimit(
  request: Request,
  env: Env,
  prefix: string,
  limit: number,
  windowSeconds: number,
  allowOnError = true,
): Promise<boolean> {
  const caller = request.headers.get("CF-Connecting-IP") || "unknown";
  const nowSeconds = Math.floor(Date.now() / 1000);
  const window = Math.floor(nowSeconds / windowSeconds);
  const bucket = `${prefix}|${caller}|${window}`;
  const expiresAt = (window + 1) * windowSeconds;
  try {
    const row = await env.DB.prepare(
      `INSERT INTO voice_usage (bucket, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
      .bind(bucket, expiresAt)
      .first<{ count: number }>();
    // Opportunistic sweep so the table cannot grow without bound.
    if ((row?.count ?? 0) === 1) {
      await env.DB.prepare(`DELETE FROM voice_usage WHERE expires_at < ?1`)
        .bind(nowSeconds)
        .run();
    }
    return (row?.count ?? 0) <= limit;
  } catch {
    // A limiter outage must not take a billable feature down with it — but the
    // pairing endpoint passes `false`, because there the limiter IS the
    // protection.
    return allowOnError;
  }
}

async function speakText(request: Request, env: Env): Promise<Response> {
  if (!env.ELEVENLABS_API_KEY) {
    return json(request, { error: "Voice is not configured." }, 503);
  }
  let text = "";
  try {
    const payload = (await request.json()) as { text?: unknown };
    text = typeof payload?.text === "string" ? payload.text.trim() : "";
  } catch {
    return json(request, { error: "Send JSON with a text field." }, 400);
  }
  if (!text) return json(request, { error: "Nothing to say." }, 400);
  if (text.length > MAX_TTS_CHARS) {
    return json(request, { error: "That line is too long to speak." }, 413);
  }
  if (!(await withinVoiceRateLimit(request, env))) {
    return json(request, { error: "Voice is busy. Try again in a moment." }, 429);
  }

  const voiceId = env.ELEVENLABS_VOICE_ID || ELEVEN_DEFAULT_VOICE;
  const upstream = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_64`,
    {
      method: "POST",
      headers: {
        "xi-api-key": env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({ text, model_id: ELEVEN_TTS_MODEL }),
    },
  );

  if (!upstream.ok) {
    // Never surface the upstream body — it can echo account detail.
    return json(request, { error: "Voice service is unavailable." }, 502);
  }

  const headers = corsHeaders(request);
  headers.set("Content-Type", "audio/mpeg");
  headers.set("Cache-Control", "no-store");
  return new Response(upstream.body, { status: 200, headers });
}

async function transcribeAudio(request: Request, env: Env): Promise<Response> {
  if (!env.ELEVENLABS_API_KEY) {
    return json(request, { error: "Voice is not configured." }, 503);
  }
  const audio = await request.arrayBuffer();
  if (!audio.byteLength) return json(request, { error: "No audio received." }, 400);
  if (audio.byteLength > MAX_STT_BYTES) {
    return json(request, { error: "That clip is too long." }, 413);
  }
  if (!(await withinVoiceRateLimit(request, env))) {
    return json(request, { error: "Voice is busy. Try again in a moment." }, 429);
  }

  const mimeType = request.headers.get("Content-Type") || "audio/webm";
  const form = new FormData();
  form.append("file", new Blob([audio], { type: mimeType }), "speech");
  form.append("model_id", ELEVEN_STT_MODEL);

  const upstream = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
    body: form,
  });

  if (!upstream.ok) {
    return json(request, { error: "Voice service is unavailable." }, 502);
  }

  const result = (await upstream.json()) as { text?: unknown };
  return json(request, { text: typeof result?.text === "string" ? result.text : "" });
}

async function runAssistant(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response> {
  if (!env.ANTHROPIC_API_KEY) {
    return json(request, { error: "The shop agent is not configured." }, 503);
  }
  if (!(await withinAssistantRateLimit(request, env))) {
    return json(request, { error: "The agent is busy. Give it a minute." }, 429);
  }

  const body = await request.text();
  if (body.length > MAX_ASSISTANT_BODY_BYTES) {
    return json(request, { error: "That conversation is too long to send." }, 413);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return json(request, { error: "Bad request." }, 400);
  }

  try {
    const result =
      pathname === "/api/assistant/invoice"
        ? await invoiceTurn(env, payload)
        : pathname === "/api/assistant/chat"
          ? await chatTurn(env, payload)
          : pathname === "/api/assistant/estimate"
            ? await estimateTurn(env, payload)
            : null;
    if (!result) return json(request, { error: "Not found." }, 404);
    return json(request, result.body, result.status);
  } catch (error) {
    // Never surface the upstream error text — it can carry request detail, and
    // on a phone in a driveway an actionable sentence beats a stack trace.
    console.error("assistant failure", error);
    return json(request, { error: "The agent could not answer. Try again." }, 502);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (request.headers.get("Origin") && !allowedOrigin(request)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json(request, {
        ok: true,
        service: "gold-mobile-mechanic-sync",
        voice: Boolean(env.ELEVENLABS_API_KEY),
        assistant: Boolean(env.ANTHROPIC_API_KEY),
        // Not a secret, and the fastest way to catch a deploy that shipped the
        // code without the secret it depends on.
        locked: Boolean(env.OWNER_PIN),
        signIn: env.OWNER_EMAIL ? "email" : "pin",
        // Reports the key is SET, not that Stripe accepts it — the first real
        // link is the test of that.
        cardPayments: Boolean(env.STRIPE_SECRET_KEY),
        // Proves the deploy carried the booking-email code and its var; the
        // first real booking is the test of delivery.
        bookingEmail: Boolean(env.BOOKING_NOTIFY_URL),
      });
    }

    if (url.pathname === "/api/public/availability" && request.method === "GET") {
      return websiteAvailability(request, env);
    }
    if (url.pathname === "/api/public/bookings" && request.method === "POST") {
      // Browsers must be the GitHub Pages site or localhost; server tools such
      // as ElevenLabs do not send an Origin header and are rate-limited below.
      if (request.headers.get("Origin") && !allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      return bookWebsiteDay(request, env, ctx);
    }

    if (url.pathname === "/api/portal/customers" && request.method === "GET") {
      if (request.headers.get("Origin") && !allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      return portalDirectory(request, env);
    }

    const portalProfile = /^\/api\/portal\/customers\/([^/]+)$/.exec(url.pathname);
    if (portalProfile && request.method === "GET") {
      if (request.headers.get("Origin") && !allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      return portalCustomer(request, env, decodeURIComponent(portalProfile[1]));
    }

    const estimateRoute = /^\/api\/portal\/estimates\/([^/]+)(\/decision)?$/.exec(url.pathname);
    if (estimateRoute) {
      if (request.headers.get("Origin") && !allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      const token = decodeURIComponent(estimateRoute[1]);
      if (!estimateRoute[2] && request.method === "GET") return portalEstimate(request, env, token);
      if (estimateRoute[2] && request.method === "POST") return decideEstimate(request, env, token);
      return json(request, { error: "Not found." }, 404);
    }

    // Pairing is the door itself, so it cannot sit behind the lock. It is a
    // browser-only route: nothing but the app has any business calling it.
    if (url.pathname === "/api/pair" && request.method === "POST") {
      if (!allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      return pairDevice(request, env);
    }

    // ------------------------------------------------------------- the gate
    //
    // Everything ABOVE this line is public on purpose: the health probe, the
    // website's booking form, the customer invoice portal (which publishes
    // filed bills only — never a phone number, a cost basis or an open job),
    // and estimate links, the one exception for an open job: reachable only by
    // an unguessable token, showing first name, vehicle and priced lines.
    //
    // Everything BELOW it is the shop's own records and the two routes that
    // spend money on Thomas's accounts. New routes land below by default, and
    // that is the point: the previous version of this file lost its gate and
    // nothing about adding a route ever said so.
    if (!(await operatorAuthorized(request, env))) {
      return json(request, { error: "Pair this device to use the app." }, 401);
    }

    // The voice routes spend real ElevenLabs credit, so on top of the operator
    // gate they refuse anything that is not the app's own origin.
    if (url.pathname.startsWith("/api/voice/")) {
      if (!allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      if (url.pathname === "/api/voice/tts" && request.method === "POST") {
        return speakText(request, env);
      }
      if (url.pathname === "/api/voice/stt" && request.method === "POST") {
        return transcribeAudio(request, env);
      }
      return json(request, { error: "Not found." }, 404);
    }

    // The shop agent spends Anthropic credit on every call, so like the voice
    // routes it refuses anything that is not the app's own origin.
    if (url.pathname.startsWith("/api/assistant/")) {
      if (!allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      if (request.method !== "POST") {
        return json(request, { error: "Not found." }, 404);
      }
      return runAssistant(request, env, url.pathname);
    }

    if (url.pathname === "/api/jobs" && request.method === "GET") {
      return listJobs(request, env);
    }

    const receipt = receiptPath(url.pathname);
    if (receipt && request.method === "PUT") {
      return putReceipt(request, env, receipt.jobId, receipt.receiptId);
    }
    if (receipt && request.method === "GET") {
      return getReceipt(request, env, receipt.jobId, receipt.receiptId);
    }

    // Writes to Thomas's live Stripe account, so app-origin only, like the
    // other routes that act on a paid account.
    const paymentLink = /^\/api\/jobs\/([^/]+)\/payment-link$/.exec(url.pathname);
    if (paymentLink && request.method === "POST") {
      if (!allowedOrigin(request)) {
        return json(request, { error: "Forbidden." }, 403);
      }
      return createPaymentLink(request, env, decodeURIComponent(paymentLink[1]));
    }

    const jobEvent = jobEventsPath(url.pathname);
    if (jobEvent && request.method === "POST") {
      return putJobEvent(request, env, jobEvent.jobId);
    }

    const job = jobPath(url.pathname);
    if (job && request.method === "PUT") {
      return putJob(request, env, job.jobId);
    }
    if (job && request.method === "DELETE") {
      return deleteJob(request, env, job.jobId);
    }

    return json(request, { error: "Not found." }, 404);
  },
} satisfies ExportedHandler<Env>;
