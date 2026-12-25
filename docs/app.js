(() => {
  "use strict";

  const STORAGE_KEY = "gold-mobile-mechanic-phone-v1";
  const NEW_JOB_DRAFT_STORAGE = "gold-mobile-mechanic-new-job-draft-v1";
  const RECEIPT_DB = "gold-mobile-mechanic-receipts";
  const RECEIPT_STORE = "receipts";
  // Where customers look their own invoices up. Same GitHub Pages site.
  const PORTAL_URL = `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, "")}portal.html`;
  const OCR_BASE = "./vendor/tesseract";
  const PENDING_JOBS_STORAGE = "gold-mobile-mechanic-pending-jobs-v1";
  const PENDING_RECEIPTS_STORAGE = "gold-mobile-mechanic-pending-receipts-v1";
  const PENDING_DELETES_STORAGE = "gold-mobile-mechanic-pending-deletes-v1";
  const PENDING_EVENTS_STORAGE = "gold-mobile-mechanic-pending-events-v1";
  const STATUS_COPY = {
    draft: "Ready",
    in_progress: "On the clock",
    clocked_out: "Off the clock",
    completed: "Finished job",
    invoiced: "Invoice ready",
    archived: "Archived"
  };

  const BRAND = (() => {
    const source = window.SHOP_BRAND && typeof window.SHOP_BRAND === "object" ? window.SHOP_BRAND : {};
    const text = (value, fallback) => {
      const cleaned = String(value ?? "").trim();
      return cleaned || fallback;
    };
    const hex = (value, fallback) => (/^#[0-9a-fA-F]{6}$/.test(String(value || "")) ? String(value) : fallback);
    const prefix = text(source.idPrefix, "GMM").replace(/[^A-Za-z0-9]/g, "") || "GMM";
    const filename = text(source.backupFilename, "gold-mobile-mechanic-backup").replace(/[^a-z0-9-]/gi, "");
    return {
      name: text(source.name, "Gold Mobile Mechanic"),
      shortName: text(source.shortName, "Gold Mobile"),
      monogram: text(source.monogram, "G").slice(0, 2),
      deskLabel: text(source.deskLabel, "Mechanic field desk"),
      laborLine: text(source.laborLine, "Mobile mechanic labor"),
      phoneDisplay: String(source.phoneDisplay || "").trim(),
      phoneTel: /^\+[0-9]{10,15}$/.test(String(source.phoneTel || "")) ? String(source.phoneTel) : "",
      tagline: String(source.tagline || "").trim(),
      invoiceAccent: hex(source.invoiceAccent, "#b48624"),
      invoiceGold: hex(source.invoiceGold, "#9d7219"),
      invoiceInk: hex(source.invoiceInk, "#171717"),
      idPrefix: prefix,
      backupAppId: text(source.backupAppId, "Gold Mobile Mechanic"),
      backupFilename: filename || "gold-mobile-mechanic-backup"
    };
  })();

  // Inspection, discount, payments, reminders and the invoice QR live in
  // docs/shop-extras.js. Optional on purpose: a page or test harness that
  // loads only app.js keeps working, it just shows none of those cards.
  const EXTRAS = window.ShopExtras || null;
  const extra = (name, ...args) => (EXTRAS && typeof EXTRAS[name] === "function" ? EXTRAS[name](...args) : "");

  // The gear's pricing settings, the guided New Job steps, inspection
  // recommendations and the Estimate ⇄ Invoice switch live in
  // docs/job-flow.js. Optional like EXTRAS: without it the work order still
  // renders, minus those controls.
  const FLOW = window.JobFlow || null;
  const SHOP_SETTINGS_STORAGE = "gold-mobile-mechanic-shop-settings-v1";
  const PAYMENT_URL_KEY = "gold-mobile-mechanic-payment-account-url";
  // Where Birdie's copy kept the payment link before the two apps shared
  // code ("bfs-payment-account-url"). Built from this brand's own prefix so
  // one shop never picks up a link another shop saved on the same phone.
  const PAYMENT_URL_LEGACY_KEY = `${String(BRAND.idPrefix || "shop").toLowerCase()}-payment-account-url`;

  function applyBrandChrome() {
    const brandButton = document.querySelector(".brand");
    if (brandButton) {
      const home = brandButton.id === "homeButton";
      brandButton.setAttribute("aria-label", home ? `${BRAND.name} home` : BRAND.name);
      const mark = brandButton.querySelector(".brand-mark span");
      if (mark) mark.textContent = BRAND.monogram;
      const strong = brandButton.querySelector("strong");
      if (strong) strong.textContent = BRAND.shortName;
      const desk = brandButton.querySelector("small");
      if (desk && home) desk.textContent = BRAND.deskLabel;
    }
    if (!document.body?.classList.contains("portal-body")) document.title = BRAND.name;
    const boardTitle = document.querySelector("#boardView h2");
    if (boardTitle) boardTitle.textContent = `Jobs saved with ${BRAND.name}`;
  }

  function withPrefix(id, kind) {
    const pattern = new RegExp(`^${BRAND.idPrefix}-`);
    return pattern.test(String(id || ""))
      ? String(id).replace(pattern, `${BRAND.idPrefix}-${kind}-`)
      : String(id || "");
  }

  applyBrandChrome();

  const $ = (id) => document.getElementById(id);
  const boardView = $("boardView");
  const jobView = $("jobView");
  const jobDialog = $("jobDialog");
  const jobForm = $("jobForm");
  const receiptDialog = $("receiptDialog");
  const receiptForm = $("receiptForm");
  const materialRows = $("materialRows");
  const toastElement = $("toast");

  let selectedJobId = null;
  let boardReturn = null;
  let renderVersion = 0;
  // The open work order's id while its boxes were drawn from a copy the cloud
  // has since replaced. Its autosave holds off until the redraw (see
  // syncFromCloud): saving those boxes would put the old values back.
  let staleWorkOrder = null;
  // He typed or picked something on the open work order since it was drawn.
  // Only then does a cloud sync save the boxes first: reading back a page he
  // never touched can still tidy a field (a book-time line gains its
  // adjustment), and that alone must not count as his newer change.
  let workOrderTyped = false;
  // He typed in the customer & vehicle boxes of the open work order. On a filed
  // invoice that is the only thing an autosave may write (2026-12-24): reading
  // an untouched editor back tidies fields (a plate goes upper case), and the
  // cloud merge keeps `payments` from whichever copy is newer, so a save nobody
  // asked for could drop a payment another phone recorded.
  let detailsTyped = false;
  // The cloud has answered (or failed to) at least once since the app opened.
  let firstSyncDone = false;
  // Pending forms are private to this tab and work order. Never put a payment
  // into the ledger just because the user switched cards or pressed Back.
  const workOrderDrafts = new Map();
  const jobVersions = new WeakMap();
  let receiptJobId = null;
  let receiptPreviewUrl = null;
  let pendingCapture = null;
  let draftReceipts = [];
  let activeObjectUrls = [];
  let toastTimer = null;
  let syncInFlight = null;
  let syncQueueDirty = false;
  let ocrWorkerPromise = null;
  let pendingScan = { vendor: "", amount: 0, orderId: "", receiptParts: "" };

  function arrayFromStorage(key) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  function writeStorageArray(key, values) {
    localStorage.setItem(key, JSON.stringify(values));
  }

  /**
   * Rebuilds a clock ledger for a job saved before events were recorded. Breaks
   * no longer exist, so a job only ever has billable work spans: each one opens
   * with a clock in and closes with a clock out. A legacy break entry is simply
   * the gap between two of those spans and needs no event of its own.
   */
  function derivedEventHistory(job) {
    const events = [];
    [...(job.timeEntries || [])]
      .filter((entry) => entry.kind === "work" && !entry.voided)
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
      .forEach((entry) => {
        events.push({
          id: `legacy-${job.id}-clock_in-${entry.startedAt}`,
          action: "clock_in",
          occurredAt: entry.startedAt
        });
        if (entry.endedAt) {
          events.push({
            id: `legacy-${job.id}-clock_out-${entry.endedAt}`,
            action: "clock_out",
            occurredAt: entry.endedAt
          });
        }
      });
    return events;
  }

  function normalizeJob(job) {
    const normalized = {
      ...job,
      archived: Boolean(job.archived),
      materials: Array.isArray(job.materials) ? job.materials : [],
      // Estimate fields are optional, so they are only shaped when present: a
      // job with no estimate must not grow an empty one on every sync.
      ...(job.estimate && typeof job.estimate === "object" ? {
        estimate: {
          ...job.estimate,
          lines: (Array.isArray(job.estimate.lines) ? job.estimate.lines : [])
            .filter((line) => line && typeof line === "object")
        }
      } : {}),
      ...(job.quotedLines !== undefined ? {
        quotedLines: (Array.isArray(job.quotedLines) ? job.quotedLines : [])
          .filter((line) => line && typeof line === "object")
      } : {}),
      timeEntries: (Array.isArray(job.timeEntries) ? job.timeEntries : []).map((entry) => ({
        ...entry,
        // Every span has to be addressable to be correctable on the time sheet.
        // A row with no id is dropped by the cloud merge anyway, so stamping
        // one here can only rescue a local row, never duplicate a synced one.
        id: entry?.id || uid(),
        // A tombstone has to survive every reload and every merge, so it is
        // normalized like any other field rather than left undefined.
        voided: Boolean(entry && entry.voided)
      })),
      receipts: (Array.isArray(job.receipts) ? job.receipts : []).map((receipt) => {
        const addCents = Number.isFinite(Number(receipt.addCents)) ? Math.max(0, Math.round(Number(receipt.addCents))) : 0;
        const subtractCents = Number.isFinite(Number(receipt.subtractCents)) ? Math.max(0, Math.round(Number(receipt.subtractCents))) : 0;
        let adjustCents = Number.isFinite(Number(receipt.adjustCents)) ? Math.max(0, Math.round(Number(receipt.adjustCents))) : 0;
        let adjustSign = Number(receipt.adjustSign) < 0 ? -1 : 1;
        if (!adjustCents && (addCents || subtractCents)) {
          if (subtractCents && !addCents) {
            adjustCents = subtractCents;
            adjustSign = -1;
          } else if (addCents) {
            adjustCents = addCents;
            adjustSign = 1;
          }
        }
        return {
          ...receipt,
          orderId: receipt.orderId || "",
          receiptParts: String(receipt.receiptParts || receipt.orderId || "").trim(),
          addCents,
          subtractCents,
          adjustCents,
          adjustSign
        };
      }),
      manualWorkSeconds: Number.isFinite(Number(job.manualWorkSeconds))
        ? Math.max(0, Math.round(Number(job.manualWorkSeconds)))
        : 0,
      manualWorkSign: Number(job.manualWorkSign) < 0 ? -1 : 1,
      laborAmountCents: job.laborAmountCents === null || job.laborAmountCents === undefined || job.laborAmountCents === ""
        ? null
        : (Number.isFinite(Number(job.laborAmountCents))
          ? Math.max(0, Math.round(Number(job.laborAmountCents)))
          : null),
      laborAdjustmentCents: Number.isFinite(Number(job.laborAdjustmentCents))
        ? Math.round(Number(job.laborAdjustmentCents))
        : 0,
      laborAdjustSign: Number(job.laborAdjustSign) < 0 ? -1 : 1,
      difficultyLevel: String(job.difficultyLevel || "Standard"),
      customerPhone: String(job.customerPhone || ""),
      // "on_break" cannot occur any more; a job saved mid-break reopens simply
      // off the clock, which is exactly what a break was.
      status: job.status === "on_break" ? "clocked_out" : job.status,
      eventHistory: Array.isArray(job.eventHistory) && job.eventHistory.length
        ? job.eventHistory
        : derivedEventHistory(job)
    };
    normalized.updatedAt = normalized.updatedAt || normalized.createdAt || new Date().toISOString();
    return normalized;
  }

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && saved.version === 1 && Array.isArray(saved.jobs)) {
        return { ...saved, jobs: saved.jobs.map(normalizeJob) };
      }
    } catch {
      // A malformed local value should never prevent the app from opening.
    }
    return { version: 1, jobs: [] };
  }

  let state = loadState();

  async function ensureCloudSync() {
    try {
      await syncFromCloud();
      return true;
    } catch (error) {
      setSyncStatus("error");
      notify(error instanceof Error ? error.message : "Cloud sync could not connect.", true);
      return false;
    }
  }

  function pendingJobIds() {
    return arrayFromStorage(PENDING_JOBS_STORAGE).filter((id) => typeof id === "string");
  }

  function pendingReceipts() {
    return arrayFromStorage(PENDING_RECEIPTS_STORAGE)
      .filter((item) => item && typeof item.jobId === "string" && typeof item.receiptId === "string");
  }

  function setSyncStatus(mode, detail) {
    const label = $("storageLabel");
    const dot = $("syncDot");
    if (!label || !dot) return;
    const count = `${state.jobs.length} job${state.jobs.length === 1 ? "" : "s"}`;
    const copy = {
      synced: `Cloud synced · ${count}`,
      syncing: `Syncing · ${count}`,
      pending: `Saved offline · ${count}`,
      disconnected: `Cloud not connected · ${count}`,
      error: `Sync needs attention · ${count}`
    };
    label.textContent = detail || copy[mode] || copy.disconnected;
    dot.dataset.sync = mode;
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (error) {
      const message = String(error?.message || error || "");
      throw new Error(/quota|storage/i.test(message)
        ? "Job list storage is full on this phone browser. Receipt photos may still be saved — free Safari/Chrome site data and retry File All."
        : `Could not save job list: ${message || "unknown error"}`);
    }
    if (
      pendingJobIds().length ||
      pendingReceipts().length ||
      pendingDeletes().length ||
      pendingClockEvents().length
    ) {
      setSyncStatus(navigator.onLine ? "syncing" : "pending");
    }
  }

  /**
   * Folds a job from the cloud into local state IN PLACE. Swapping in a fresh
   * object instead would silently orphan every reference already handed out —
   * the rendered job page holds the record its buttons mutate, so after one
   * background sync a clock in or clock out would update a detached copy,
   * toast "Clocked out", and persist nothing.
   */
  function replaceJob(job) {
    const normalized = normalizeJob(job);
    const existing = state.jobs.find((item) => item.id === normalized.id);
    if (!existing) {
      state.jobs.push(normalized);
      return;
    }
    for (const key of Object.keys(existing)) {
      if (!(key in normalized)) delete existing[key];
    }
    Object.assign(existing, normalized);
  }

  function pendingDeletes() {
    return arrayFromStorage(PENDING_DELETES_STORAGE).filter((id) => typeof id === "string");
  }

  function pendingClockEvents() {
    return arrayFromStorage(PENDING_EVENTS_STORAGE).filter(
      (item) => item && typeof item.jobId === "string" && typeof item.id === "string"
    );
  }

  function dropPendingClockEvent(eventId) {
    writeStorageArray(
      PENDING_EVENTS_STORAGE,
      pendingClockEvents().filter((item) => item.id !== eventId)
    );
  }

  // Ids currently being posted. The tap fires its own request straight away and
  // the queue flush runs moments later off the same job sync, so without this
  // every clock event would go up twice.
  const clockEventsInFlight = new Set();

  async function pushClockEvent(item) {
    if (clockEventsInFlight.has(item.id)) return;
    clockEventsInFlight.add(item.id);
    try {
      await cloudFetch(`/api/jobs/${encodeURIComponent(item.jobId)}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, action: item.action, occurredAt: item.occurredAt })
      });
      dropPendingClockEvent(item.id);
    } finally {
      clockEventsInFlight.delete(item.id);
    }
  }

  /**
   * Records one clock in or clock out and makes it durable on its own, right
   * now. The event is written to this phone's storage and posted to its own
   * cloud endpoint the instant it is tapped — it is never left waiting on a
   * profile save, a batch, or the whole-job sync that follows it. If the post
   * fails the event stays queued and is replayed on the next flush, so the
   * timestamp is the moment of the tap either way.
   */
  function logClockEvent(job, action, occurredAt) {
    const event = { id: uid(), action, occurredAt };
    job.eventHistory = Array.isArray(job.eventHistory) ? job.eventHistory : [];
    job.eventHistory.push(event);

    const queued = pendingClockEvents();
    queued.push({ ...event, jobId: job.id });
    writeStorageArray(PENDING_EVENTS_STORAGE, queued);
    // Straight to disk before anything else can throw or navigate away.
    saveState();

    // Deliberately not routed through flushSyncQueue: that call holds a single
    // in-flight lock behind receipt uploads and job bodies, and a clock event
    // must not wait in line behind a 900 KB photo.
    if (navigator.onLine) {
      void pushClockEvent({ ...event, jobId: job.id }).catch(() => {
        // Still queued; flushSyncQueue will replay it.
      });
    }
    return event;
  }

  function queueJobDelete(jobIdValue) {
    const pending = new Set(pendingDeletes());
    pending.add(jobIdValue);
    writeStorageArray(PENDING_DELETES_STORAGE, [...pending]);
    const jobsPending = pendingJobIds().filter((id) => id !== jobIdValue);
    writeStorageArray(PENDING_JOBS_STORAGE, jobsPending);
    const receipts = pendingReceipts().filter((item) => item.jobId !== jobIdValue);
    writeStorageArray(PENDING_RECEIPTS_STORAGE, receipts);
  }

  async function deleteJobEverywhere(jobIdValue) {
    state.jobs = state.jobs.filter((job) => job.id !== jobIdValue);
    queueJobDelete(jobIdValue);
    saveState();
    try {
      if (navigator.onLine) {
        await cloudFetch(`/api/jobs/${encodeURIComponent(jobIdValue)}`, { method: "DELETE" });
        writeStorageArray(PENDING_DELETES_STORAGE, pendingDeletes().filter((id) => id !== jobIdValue));
      }
    } catch {
      // Keep the delete queued for the next successful sync.
    }
    void flushSyncQueue().catch(() => {});
  }

  function queueJobSync(job) {
    jobVersions.set(job, (jobVersions.get(job) || 0) + 1);
    job.updatedAt = new Date().toISOString();
    const ids = new Set(pendingJobIds());
    ids.add(job.id);
    writeStorageArray(PENDING_JOBS_STORAGE, [...ids]);
    saveState();
    void flushSyncQueue().catch(() => {});
  }

  function archiveJob(jobIdValue) {
    const job = findJob(jobIdValue);
    if (!job) return;
    job.archived = true;
    queueJobSync(job);
  }

  function unarchiveJob(jobIdValue) {
    const job = findJob(jobIdValue);
    if (!job) return;
    job.archived = false;
    queueJobSync(job);
  }

  function queueReceiptSync(jobIdValue, receiptId) {
    const pending = pendingReceipts();
    if (!pending.some((item) => item.jobId === jobIdValue && item.receiptId === receiptId)) {
      pending.push({ jobId: jobIdValue, receiptId });
      writeStorageArray(PENDING_RECEIPTS_STORAGE, pending);
    }
    saveState();
    void flushSyncQueue().catch(() => {});
  }

  /**
   * Every call that touches the shop's own records. The Authorization header,
   * the one-time PIN prompt and the retry after a 401 all live in
   * `sync-auth.js`; this wrapper only turns a failure into a sentence.
   *
   * The `GMMAuth` guard is not defensive padding. A phone running a stale
   * service-worker shell can have `app.js` without the newer file beside it,
   * and an app that throws at boot over a missing helper is worse than one
   * that runs and reports that sync is unavailable.
   */
  async function cloudFetch(path, options = {}) {
    if (!window.GMMAuth) throw new Error("This app needs to finish updating. Close it and reopen.");
    const response = await window.GMMAuth.request(path, options);
    if (response.status === 401) {
      throw new Error("This phone isn't paired yet. Enter your PIN to sync.");
    }
    if (!response.ok) {
      let message = `Cloud sync failed (${response.status}).`;
      try {
        const payload = await response.json();
        if (payload?.error) message = payload.error;
      } catch {
        // Keep the status-based message when the response is not JSON.
      }
      throw new Error(message);
    }
    return response;
  }

  /**
   * Drains everything waiting to reach the cloud: deletes, clock events, job
   * bodies, then receipt files.
   *
   * Two things here look fussy and are not. First, the in-flight lock is
   * claimed BEFORE the body is allowed to finish. An empty queue drains
   * without ever hitting an await, so the body used to run start to finish —
   * clearing `syncInFlight` in its own `finally` — before the assignment that
   * installs it had even executed. The assignment then re-installed an
   * already-settled promise and every later flush returned it instantly
   * without doing any work. On a phone that is one line: the first sync at
   * boot has nothing to send, so nothing the mechanic entered afterwards ever
   * uploaded. The job lived only in this phone's storage until Safari evicted
   * it, which is exactly what "I made the customer, clocked in, and it deleted
   * itself" looks like from the driveway.
   *
   * Second, work queued while a pass is already running is retried by that
   * pass rather than dropped. `pendingJobIds()` is read once per pass, so a
   * job saved a moment after the pass started would otherwise sit in the queue
   * with nothing left to trigger it.
   */
  async function flushSyncQueue() {
    if (syncInFlight) {
      syncQueueDirty = true;
      return syncInFlight;
    }
    if (!navigator.onLine) {
      setSyncStatus("pending");
      return;
    }

    const run = (async () => {
      // Yields so the assignment below lands before this body can clear it.
      await Promise.resolve();
      setSyncStatus("syncing");
      try {
        do {
          syncQueueDirty = false;
          let deleteIds = pendingDeletes();
          for (const id of deleteIds) {
            await cloudFetch(`/api/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
            deleteIds = pendingDeletes().filter((value) => value !== id);
            writeStorageArray(PENDING_DELETES_STORAGE, deleteIds);
          }

          // Clock events go before job bodies and receipts: they are the
          // smallest, most time-sensitive writes in the queue.
          for (const item of pendingClockEvents()) {
            await pushClockEvent(item);
          }

          let jobIds = pendingJobIds();
          for (const id of jobIds) {
            const job = findJob(id);
            if (!job) continue;
            const version = jobVersions.get(job);
            const response = await cloudFetch(`/api/jobs/${encodeURIComponent(id)}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(job)
            });
            const payload = await response.json();
            // A job the mechanic touched while this request was in the air is
            // newer than the answer coming back. Clock in and clock out are one
            // tap each and can easily land inside that window, so a stale echo
            // must never be allowed to undo them.
            const local = findJob(id);
            // A newer save (even within the same millisecond) still needs
            // its own PUT. Do not remove it or other jobs from the live queue.
            if (local !== job || jobVersions.get(job) !== version) continue;
            const localTime = Date.parse(String(local?.updatedAt || 0));
            const remoteTime = Date.parse(String(payload.job?.updatedAt || 0));
            if (!Number.isFinite(localTime) || !Number.isFinite(remoteTime) || remoteTime >= localTime) {
              replaceJob(payload.job);
            }
            jobIds = pendingJobIds().filter((value) => value !== id);
            writeStorageArray(PENDING_JOBS_STORAGE, jobIds);
            saveState();
          }

          let receipts = pendingReceipts();
          for (const item of receipts) {
            const stored = await getReceipt(item.receiptId).catch(() => null);
            if (stored?.blob) {
              await cloudFetch(
                `/api/jobs/${encodeURIComponent(item.jobId)}/receipts/${encodeURIComponent(item.receiptId)}`,
                {
                  method: "PUT",
                  headers: { "Content-Type": stored.blob.type || "image/jpeg" },
                  body: stored.blob
                }
              );
            }
            receipts = pendingReceipts().filter(
              (value) => value.jobId !== item.jobId || value.receiptId !== item.receiptId
            );
            writeStorageArray(PENDING_RECEIPTS_STORAGE, receipts);
          }
          localStorage.setItem("gold-mobile-mechanic-last-sync", new Date().toISOString());
          saveState();
        } while (syncQueueDirty);
        setSyncStatus("synced");
      } catch (error) {
        setSyncStatus(navigator.onLine ? "error" : "pending");
        throw error;
      } finally {
        syncInFlight = null;
      }
    })();

    syncInFlight = run;
    return run;
  }

  /** Resolves true when the cloud brought anything this phone did not have. */
  async function syncFromCloud() {
    if (!navigator.onLine) {
      setSyncStatus("pending");
      return false;
    }

    setSyncStatus("syncing");
    const response = await cloudFetch("/api/jobs");
    const payload = await response.json();
    const remoteJobs = Array.isArray(payload.jobs) ? payload.jobs.map(normalizeJob) : [];
    const remoteIds = new Set(remoteJobs.map((job) => job.id));
    // Whatever he typed on the open job while this request was in the air is
    // his newest change. Saving it now queues the job, so the cloud copy below
    // cannot overwrite it: the same rule as any change made without signal.
    if (workOrderTyped) flushOpenJobAutosave?.();
    const pendingIds = new Set(pendingJobIds());
    const deleteIds = new Set(pendingDeletes());
    let changed = false;

    remoteJobs.forEach((remote) => {
      if (deleteIds.has(remote.id)) return;
      const local = findJob(remote.id);
      if (local && pendingIds.has(remote.id)) return;
      const before = local ? JSON.stringify(local) : "";
      replaceJob(remote);
      if (JSON.stringify(findJob(remote.id)) === before) return;
      changed = true;
      if (remote.id === selectedJobId) staleWorkOrder = remote.id;
    });
    // The open work order was drawn from the old copy, and its autosave
    // compares the boxes with the record: one scroll would write the old
    // values back over the newer copy. Redraw it from the new copy now.
    if (staleWorkOrder && staleWorkOrder === selectedJobId) void renderJob();

    state.jobs.forEach((local) => {
      if (deleteIds.has(local.id)) return;
      if (!remoteIds.has(local.id)) {
        const ids = new Set(pendingJobIds());
        ids.add(local.id);
        writeStorageArray(PENDING_JOBS_STORAGE, [...ids]);
        local.receipts.forEach((receipt) => queueReceiptSync(local.id, receipt.id));
      }
    });

    saveState();
    await flushSyncQueue();
    setSyncStatus("synced");
    return changed;
  }

  function uid() {
    return crypto.randomUUID();
  }

  function jobId() {
    const now = new Date();
    const day = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    ].join("");
    const token = crypto.randomUUID().replaceAll("-", "").slice(0, 4).toUpperCase();
    return `${BRAND.idPrefix}-${day}-${token}`;
  }

  function parseCents(value) {
    const amount = Number.parseFloat(String(value || "").replaceAll(",", ""));
    return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100)) : 0;
  }

  function parseSignedCents(value) {
    const amount = Number.parseFloat(String(value || "").replaceAll(",", ""));
    return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
  }

  function money(cents) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD"
    }).format((Number(cents) || 0) / 100);
  }

  function duration(seconds) {
    const safe = Math.max(0, Math.floor(seconds || 0));
    const hours = Math.floor(safe / 3600);
    const minutes = Math.floor((safe % 3600) / 60);
    const remaining = safe % 60;
    return [hours, minutes, remaining]
      .map((part) => String(part).padStart(2, "0"))
      .join(":");
  }

  function clockTime(value) {
    if (!value) return "—";
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit"
    }).format(new Date(value));
  }

  function calendarDate(value) {
    if (!value) return "—";
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric"
    }).format(new Date(value));
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    })[character]);
  }

  function vehicleName(job) {
    return [job.vehicleYear, job.vehicleMake, job.vehicleModel].filter(Boolean).join(" ");
  }

  function elapsedSeconds(job, kind, now = Date.now()) {
    return (job.timeEntries || [])
      // A removed session is tombstoned, never spliced out: the cloud merges
      // timeEntries as a union of ids, so a spliced entry comes straight back
      // on the next sync and bills the customer for it again.
      .filter((entry) => entry.kind === kind && !entry.voided)
      .reduce((total, entry) => {
        const start = Date.parse(entry.startedAt);
        const end = entry.endedAt ? Date.parse(entry.endedAt) : now;
        return total + Math.max(0, Math.floor((end - start) / 1000));
      }, 0);
  }

  /** Every session that still counts, oldest first. */
  function workSessions(job) {
    return (job.timeEntries || [])
      .filter((entry) => entry.kind === "work" && !entry.voided)
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  }

  function toDateInputValue(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const pad = (part) => String(part).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function toTimeInputValue(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const pad = (part) => String(part).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  /**
   * A phone's date picker and time picker, read together as one local moment.
   * Built field by field rather than by parsing a string, because "2026-09-24
   * 08:00" is read as UTC by some engines and as local time by others — a five
   * or seven hour swing straight onto a customer's invoice.
   */
  function fromDateAndTime(dateValue, timeValue) {
    const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateValue || ""));
    const timeParts = /^(\d{2}):(\d{2})/.exec(String(timeValue || ""));
    if (!dateParts || !timeParts) return null;
    const date = new Date(
      Number(dateParts[1]), Number(dateParts[2]) - 1, Number(dateParts[3]),
      Number(timeParts[1]), Number(timeParts[2]), 0, 0
    );
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function spokenSpan(startIso, endIso) {
    return `${calendarDate(startIso)} · ${clockTime(startIso)} – ${clockTime(endIso)}`;
  }

  function manualWorkSeconds(job) {
    const value = Number(job?.manualWorkSeconds);
    return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  }

  function manualWorkSignValue(job) {
    return Number(job?.manualWorkSign) < 0 ? -1 : 1;
  }

  function manualWorkSignedSeconds(job) {
    return manualWorkSignValue(job) * manualWorkSeconds(job);
  }

  function billableSeconds(job, now = Date.now()) {
    return Math.max(0, elapsedSeconds(job, "work", now) + manualWorkSignedSeconds(job));
  }

  function hoursMinutes(seconds) {
    const total = Math.max(0, Math.round(seconds / 60));
    return { hours: Math.floor(total / 60), minutes: total % 60 };
  }

  function materialTotal(_job) {
    // Approved materials are a checklist only. Money comes from receipt capture.
    return 0;
  }

  function receiptEffectiveCents(receipt) {
    const base = Number(receipt.amountCents || 0);
    const adjust = Math.max(0, Number(receipt.adjustCents || 0));
    if (adjust) {
      const sign = Number(receipt.adjustSign) < 0 ? -1 : 1;
      return base + sign * adjust;
    }
    return base
      + Math.max(0, Number(receipt.addCents || 0))
      - Math.max(0, Number(receipt.subtractCents || 0));
  }

  function receiptTotal(job) {
    return (job.receipts || []).reduce(
      (total, receipt) => total + receiptEffectiveCents(receipt),
      0
    );
  }

  function partsTotal(job) {
    return receiptTotal(job);
  }

  function laborAdjustMagnitude(job) {
    const signed = Number(job.laborAdjustmentCents || 0);
    if (signed) return Math.abs(signed);
    return 0;
  }

  function laborAdjustSignValue(job) {
    if (Number(job.laborAdjustmentCents || 0) < 0) return -1;
    if (Number(job.laborAdjustSign) < 0) return -1;
    return 1;
  }

  function invoiceDraft(job) {
    const workSeconds = billableSeconds(job);
    const timedLaborCents = Math.round((workSeconds / 3600) * job.laborRateCents);
    const hasOwnLabor = job.laborAmountCents !== null && job.laborAmountCents !== undefined
      && Number.isFinite(Number(job.laborAmountCents));
    const baseLaborCents = hasOwnLabor
      ? Math.max(0, Math.round(Number(job.laborAmountCents)))
      : timedLaborCents;
    const magnitude = laborAdjustMagnitude(job);
    const sign = laborAdjustSignValue(job);
    const laborAdjustmentCents = sign * magnitude;
    const laborCents = Math.max(0, baseLaborCents + laborAdjustmentCents);
    const materialsCents = partsTotal(job);
    // Parts and fees the customer approved on the estimate. Labor lines from
    // the estimate are not here: converting sets them as the flat labor charge.
    const quotedCents = (Array.isArray(job.quotedLines) ? job.quotedLines : [])
      .reduce((sum, line) => sum + estimateLineCents(line), 0);
    const shopSuppliesCents = Math.round(laborCents * percentOf(job.shopSuppliesPct) / 100);
    const subtotalCents = laborCents + materialsCents + quotedCents + shopSuppliesCents;
    // A discount comes off before tax, and never below zero.
    const discountCents = EXTRAS ? EXTRAS.discountCents(subtotalCents, job.discount) : 0;
    const taxCents = Math.round((subtotalCents - discountCents) * percentOf(job.taxRatePct) / 100);
    const totalCents = subtotalCents - discountCents + taxCents;
    const depositCents = Math.max(0, Math.round(Number(job.depositCents || 0)));
    return {
      invoiceNumber: withPrefix(job.id, "INV"),
      createdAt: job.invoice?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      workSeconds,
      timedLaborCents,
      baseLaborCents,
      laborAdjustmentCents,
      laborCents,
      materialsCents,
      quotedCents,
      quotedLines: (Array.isArray(job.quotedLines) ? job.quotedLines : []).map((line) => ({
        description: String(line.description || ""), kind: String(line.kind || "part"),
        quantity: Number(line.quantity || 0), unitCents: Math.round(Number(line.unitCents || 0)),
        amountCents: estimateLineCents(line)
      })),
      flatLabor: Boolean(job.flatLaborFromEstimate) && hasOwnLabor,
      shopSuppliesCents,
      discountCents,
      taxCents,
      totalCents,
      depositCents,
      balanceDueCents: Math.max(0, totalCents - depositCents),
      difficultyLevel: String(job.difficultyLevel || "Standard"),
      // Re-drafting after an edit keeps the header and fine print the bill
      // was filed with (upsertInvoice snapshots them from the gear).
      ...(typeof job.invoice?.finePrint === "string" ? { finePrint: job.invoice.finePrint } : {}),
      ...(typeof job.invoice?.docHeader === "string" ? { docHeader: job.invoice.docHeader } : {})
    };
  }

  function percentOf(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  }

  function estimateLineCents(line) {
    return Math.max(0, Math.round(Number(line?.quantity || 0) * Math.round(Number(line?.unitCents || 0))));
  }

  function requiredStar(label) {
    return `${escapeHtml(label)} <span class="req-star" aria-hidden="true">*</span>`;
  }

  function jobReadyForInvoice(job) {
    if (!Number(job.laborRateCents || 0)) {
      return "Enter the hourly labor rate before Finish invoice.";
    }
    for (const receipt of job.receipts || []) {
      if (!String(receipt.vendor || "").trim()) return "Every receipt needs a vendor before Finish invoice.";
      if (!String(receipt.receiptParts || receipt.orderId || "").trim()) {
        return "Every receipt needs receipt parts before Finish invoice.";
      }
      if (!Number(receipt.amountCents || 0)) return "Every receipt needs a total amount before Finish invoice.";
    }
    return "";
  }

  /**
   * Anya's finish check, computed on the phone rather than guessed by the model
   * — the same principle as the Worker overruling `ready`. Returns the boxes
   * that MUST be filled before this can be a real invoice, the ones worth having
   * but not required, the next workflow step, and a plain-English history of
   * this exact job so she can double-check it the way a person would before
   * filing.
   */
  function buildInvoiceReview(job) {
    const has = (value) => String(value ?? "").trim().length > 0;

    const blocking = [];
    if (!has(job.customerName)) blocking.push("the customer's name");
    if (!has(job.vehicleMake)) blocking.push("the vehicle make");
    if (!has(job.vehicleModel)) blocking.push("the vehicle model");
    if (!has(job.agreedWork)) blocking.push("the agreed work the invoice bills against");
    if (!Number(job.laborRateCents || 0)) blocking.push("the hourly labor rate");
    (job.receipts || []).forEach((receipt, index) => {
      const label = `receipt ${index + 1}`;
      if (!has(receipt.vendor)) blocking.push(`${label} is missing its vendor`);
      if (!has(receipt.receiptParts || receipt.orderId)) blocking.push(`${label} is missing its parts`);
      if (!Number(receipt.amountCents || 0)) blocking.push(`${label} is missing its total amount`);
    });

    const recommended = [];
    if (!has(job.customerPhone)) recommended.push("a phone number");
    if (!has(job.customerEmail)) recommended.push("an email to send the invoice to");
    if (!has(job.vehicleYear)) recommended.push("the vehicle year");
    if (!has(job.vehiclePlate)) recommended.push("the license plate");
    if (!has(job.suggestions)) recommended.push("any notes or recommendations to print on the invoice");

    // The workflow step still owed, kept apart from missing data so she doesn't
    // report "clock out" as if it were a blank field.
    let nextStep = "";
    if (job.status === "in_progress") nextStep = "He's still on the clock — Finish invoice closes the timer and files it.";
    else if (job.status === "clocked_out") nextStep = "Clocked out — Finish invoice files the invoice.";
    else if (job.status === "draft") nextStep = "Not clocked in yet, so there's no billable time on it.";
    else if (job.status === "completed") nextStep = "Timer's closed — Create & share invoice files it.";
    else if (job.status === "invoiced") nextStep = "Already filed. Unsubmit it first to change the work or the money; the customer and vehicle can still be corrected as it is.";

    const draft = invoiceDraft(job);

    // Estimate state is a fact to report before filing, never a blocker: plenty
    // of jobs are billed with no estimate at all.
    const estimate = job.estimate;
    let estimateNote = "";
    if (estimate?.status === "sent") {
      estimateNote = "The estimate was sent but the customer hasn't approved it yet.";
    } else if (estimate?.status === "responded" && !estimate.convertedAt && estimateTotals(estimate).approved.total > 0) {
      estimateNote = "The customer approved estimate work that isn't on the invoice yet. Tap Put approved work on the invoice first.";
    } else if (draft.flatLabor) {
      estimateNote = `Labor is the flat ${money(draft.baseLaborCents)} the customer approved on the estimate, not hours times rate.`;
    }

    return {
      ready: blocking.length === 0,
      blocking,
      recommended,
      nextStep,
      estimateNote,
      balanceDue: draft.depositCents ? money(draft.balanceDueCents) : "",
      billedMinutes: Math.round((draft.workSeconds || 0) / 60),
      laborRate: job.laborRateCents ? money(job.laborRateCents) : "",
      total: money(draft.totalCents),
      history: summarizeJobHistory(job)
    };
  }

  /** A compact, spoken-friendly log of the clock events on this exact job. */
  function summarizeJobHistory(job) {
    const label = {
      clock_in: "clocked in", clock_out: "clocked out",
      finished: "finished", invoice_reopened: "invoice reopened",
      time_added: "worked time added by hand", time_edited: "worked time corrected by hand",
      time_removed: "worked time removed by hand"
    };
    const parts = (Array.isArray(job.eventHistory) ? job.eventHistory : [])
      .map((event) => {
        const name = label[event.action] || String(event.action || "").replace(/_/g, " ");
        const at = clockTime(event.occurredAt);
        return at ? `${name} ${at}` : name;
      })
      .filter(Boolean);
    return parts.length ? parts.join(", ") : "no clock events recorded yet";
  }

  function laborAdjustmentNote(job, draft = invoiceDraft(job)) {
    const magnitude = Math.abs(Number(draft.laborAdjustmentCents || 0));
    if (!magnitude) return "No labor adjustment.";
    const sign = Number(draft.laborAdjustmentCents) < 0 ? "−" : "+";
    return `Adjusted by ${sign}${money(magnitude)} · original ${money(draft.baseLaborCents)} → new ${money(draft.laborCents)}`;
  }

  function receiptAdjustmentNote(receipt) {
    const adjust = Math.max(0, Number(receipt.adjustCents || 0));
    if (!adjust) {
      const legacy = Math.max(0, Number(receipt.addCents || 0)) + Math.max(0, Number(receipt.subtractCents || 0));
      if (!legacy) return "No receipt adjustment.";
    }
    const effective = receiptEffectiveCents(receipt);
    const base = Number(receipt.amountCents || 0);
    const delta = effective - base;
    if (!delta) return "No receipt adjustment.";
    const sign = delta < 0 ? "−" : "+";
    return `Adjusted by ${sign}${money(Math.abs(delta))} · original ${money(base)} → new ${money(effective)}`;
  }

  function upsertInvoice(job) {
    job.receiptReview = true;
    job.invoice = invoiceDraft(job);
    // The header and fine print it was filed with, so a later edit in the
    // gear never rewrites a bill the customer already has.
    const settings = shopSettings();
    if (settings) {
      job.invoice.finePrint = String(settings.invoiceFinePrint || "").trim() ? settings.invoiceFinePrint : settings.finePrint;
      job.invoice.docHeader = settings.docHeader;
    }
    job.status = "invoiced";
    queueJobSync(job);
    return job.invoice;
  }

  // The customer portal groups a customer's filed invoices under an opaque id
  // that is a hash of their name and phone. The worker computes it in
  // sync-worker/index.ts (customerKey); this is the identical function so the
  // phone can build a customer's own portal link offline, without asking the
  // server for it.
  function portalPhoneDigits(value) {
    const digits = String(value ?? "").replace(/\D/g, "");
    return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  }

  function customerPortalId(job) {
    const normalizedName = String(job.customerName ?? "")
      .trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    let hash = 0x811c9dc5;
    for (const character of `${normalizedName}|${portalPhoneDigits(job.customerPhone)}`) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36).padStart(7, "0");
  }

  // The permanent link to hand one customer: it opens the portal straight to
  // that customer's own filed invoices. Stable as long as their name and phone
  // stay the same — correcting either one after the fact mints a new link.
  function customerPortalLink(job) {
    if (!String(job.customerName || "").trim()) return "";
    return `${PORTAL_URL}#customer/${customerPortalId(job)}`;
  }

  // The exact reverse of the "finish" action. The timer reopens clocked out, the
  // filed invoice is withdrawn (so it leaves the customer portal), and every
  // field unlocks for editing again. Billable time, intervals, receipts, and the
  // clock-history ledger are all left untouched — this only undoes the filing.
  function reopenInvoice(job) {
    if (job.status !== "invoiced") return;
    const now = new Date().toISOString();
    job.status = "clocked_out";
    job.endedAt = null;
    job.invoice = null;
    // The old card link is for the old total. The Worker switches it off at
    // Stripe the moment a link for the refiled bill is made.
    job.paymentLink = null;
    job.eventHistory = Array.isArray(job.eventHistory) ? job.eventHistory : [];
    job.eventHistory.push({ id: uid(), action: "invoice_reopened", occurredAt: now });
    // A real clock-out event with the current timestamp so the cloud merge
    // resolves this job to "clocked out" no matter whose history it lands beside.
    logClockEvent(job, "clock_out", now);
    queueJobSync(job);
    renderJob();
    notify("Invoice reopened. Fix anything, then Finish invoice to file it again.");
  }

  // ------------------------------------------------------------ estimates
  //
  // Estimate → customer approval → invoice. The customer opens an unguessable
  // link (portal.html#estimate/TOKEN), approves or declines each line, and
  // signs with their typed name. The Worker writes the answer; this phone only
  // ever reads it back. Converting copies the approved lines onto the job:
  // labor lines become the flat labor charge, parts and fees bill as quoted
  // lines, and receipts still add on top for anything bought beyond the quote.

  const SAVED_JOBS_STORAGE = "gold-mobile-mechanic-saved-jobs-v1";
  const ESTIMATE_KINDS = { labor: "Labor (hours)", part: "Part", fee: "Fee" };

  /** The newest rate he has actually billed: where the settings start. */
  function latestRateCents() {
    const newest = [...state.jobs].filter((job) => Number(job.laborRateCents) > 0)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    return newest ? Math.round(Number(newest.laborRateCents)) : 0;
  }

  function shopSettings() {
    return FLOW ? FLOW.loadSettings(SHOP_SETTINGS_STORAGE, latestRateCents(), window.SHOP_BRAND?.settingsDefaults || null) : null;
  }

  function estimatePricing() {
    return FLOW ? FLOW.pricingFrom(shopSettings()) : { laborPct: 0, partsMarkupPct: 0 };
  }

  /** The gear: his labor rates, labor %, parts markup and fine print. */
  function openSettings() {
    const dialog = $("settingsDialog");
    const body = $("settingsBody");
    if (!FLOW || !dialog || !body) return;
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    body.innerHTML = FLOW.settingsFormHtml(shopSettings());
    delete body.dataset.bound;
    FLOW.bindSettingsForm(body);
    if (!dialog.open) dialog.showModal?.();
  }

  function saveSettingsSheet() {
    const dialog = $("settingsDialog");
    const body = $("settingsBody");
    if (!FLOW || !body) return;
    const saved = FLOW.saveSettings(SHOP_SETTINGS_STORAGE, FLOW.readSettingsForm(body, shopSettings()));
    dialog?.close();
    // A draft he has open takes the new numbers; a sent estimate keeps its own.
    const job = selectedJobId ? findJob(selectedJobId) : null;
    if (job?.estimate && (job.estimate.status || "draft") === "draft" && !job.estimate.convertedAt) {
      job.estimate.pricing = FLOW.pricingFrom(saved);
      FLOW.repriceEstimate(job.estimate, job.laborRateCents);
      queueJobSync(job);
    }
    notify("Settings saved on this phone.");
    if (selectedJobId) void renderJob();
  }

  function savedJobs() {
    return arrayFromStorage(SAVED_JOBS_STORAGE)
      .filter((item) => item && typeof item.name === "string" && Array.isArray(item.lines));
  }

  function estimateToken() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function ensureEstimate(job) {
    if (!job.estimate) {
      job.estimate = {
        status: "draft", token: "", lines: [], notes: "",
        taxRatePct: percentOf(job.taxRatePct),
        shopSuppliesPct: percentOf(job.shopSuppliesPct),
        depositCents: 0,
        // His labor % and parts markup at the moment this estimate began.
        // Changing the gear later re-prices only a draft he has open.
        pricing: estimatePricing()
      };
    }
    // Estimates from before the gear existed were priced by hand: 0% keeps
    // every one of their lines exactly as he typed it.
    if (!job.estimate.pricing) job.estimate.pricing = { laborPct: 0, partsMarkupPct: 0 };
    return job.estimate;
  }

  function estimateTotals(estimate) {
    const lines = Array.isArray(estimate?.lines) ? estimate.lines : [];
    const sum = (filter) => lines.filter(filter).reduce((total, line) => total + estimateLineCents(line), 0);
    const totalsFor = (filter) => {
      const labor = sum((line) => line.kind === "labor" && filter(line));
      const other = sum((line) => line.kind !== "labor" && filter(line));
      const supplies = Math.round(labor * percentOf(estimate?.shopSuppliesPct) / 100);
      const tax = Math.round((labor + other + supplies) * percentOf(estimate?.taxRatePct) / 100);
      return { labor, other, supplies, tax, total: labor + other + supplies + tax };
    };
    return {
      all: totalsFor(() => true),
      approved: totalsFor((line) => line.decision === "approved")
    };
  }

  function estimateLink(job) {
    return job.estimate?.token ? `${PORTAL_URL}#estimate/${job.estimate.token}` : "";
  }

  /** "Book 6.0 hr + 25% = 7.5 hr, +1.0 hr adjusted" */
  function bookHoursText(line, pricing = {}) {
    if (!FLOW || !FLOW.hasBookHours(line)) return "";
    const book = Number(line.bookHours || 0);
    const pct = FLOW.pct(pricing.laborPct);
    const padded = FLOW.laborHours(book, pct, 0);
    const adjust = FLOW.round1(line.adjustHours || 0);
    return `Book ${book.toFixed(1)} hr${pct ? ` + ${pct}% = ${padded.toFixed(1)} hr` : ""}${adjust
      ? `, ${adjust > 0 ? "+" : "−"}${Math.abs(adjust).toFixed(1)} hr adjusted` : ""}`;
  }

  /** "Customer pays $230.00 each (your cost + 15%)" */
  function partPriceText(line, pricing = {}) {
    if (!FLOW || !FLOW.hasCost(line)) return "";
    const pct = FLOW.pct(pricing.partsMarkupPct);
    return `Customer pays ${money(line.unitCents)} each${pct ? ` (your cost + ${pct}%)` : ""}${line.priceSource === "ai"
      ? " · rough AI price, check it" : ""}`;
  }

  function estimateLineRow(line, editable, pricing = {}) {
    const decision = line.decision && line.decision !== "pending"
      ? `<span class="status-pill ${line.decision === "approved" ? "invoiced" : "archived"}">${line.decision === "approved" ? "Approved" : "Declined"}</span>`
      : "";
    const id = escapeHtml(line.id);
    const aiTag = line.source === "ai" ? ` <span class="ai-tag">${AI_LABEL}</span>` : "";
    const remove = `<button class="text-button" type="button" data-remove-line="${id}" aria-label="Remove ${escapeHtml(line.description || "this line")}">Remove</button>`;
    if (editable && line.kind === "labor") {
      return `
      <div class="estimate-line estimate-line-edit line-box is-labor" data-estimate-line="${id}">
        <label class="field field-wide"><span>Labor</span>
          <input data-line-field="description" value="${escapeHtml(line.description || "")}" placeholder="Replace front brake pads and rotors"></label>
        <div class="field line-hours"><span>Hours</span>
          <span class="stepper">
            <button class="step-button" type="button" data-line-step="-0.5" aria-label="Half an hour less">−</button>
            <input data-line-field="quantity" inputmode="decimal" value="${escapeHtml(String(line.quantity ?? ""))}" aria-label="Hours">
            <button class="step-button" type="button" data-line-step="0.5" aria-label="Half an hour more">+</button>
          </span></div>
        <label class="field"><span>Rate</span>
          <span class="money-input"><b>$</b><input data-line-field="unitCents" inputmode="decimal" value="${(Number(line.unitCents || 0) / 100).toFixed(2)}"></span></label>
        <p class="line-math" data-line-book>${escapeHtml(bookHoursText(line, pricing))}</p>
        <span class="estimate-line-amount">Line total <strong data-line-amount>${money(estimateLineCents(line))}</strong>${aiTag}</span>
        ${remove}
      </div>`;
    }
    if (editable && FLOW && FLOW.hasCost(line)) {
      return `
      <div class="estimate-line estimate-line-edit line-box is-part" data-estimate-line="${id}">
        <label class="field field-wide"><span>Part</span>
          <input data-line-field="description" value="${escapeHtml(line.description || "")}" placeholder="Front pad set"></label>
        <label class="field line-qty"><span>Qty</span>
          <input data-line-field="quantity" inputmode="decimal" value="${escapeHtml(String(line.quantity ?? ""))}"></label>
        <div class="field line-cost"><span>Your cost each</span>
          <span class="stepper">
            <button class="step-button" type="button" data-cost-step="-500" aria-label="Five dollars less">−</button>
            <span class="money-input"><b>$</b><input data-line-field="costCents" inputmode="decimal" value="${(Number(line.costCents || 0) / 100).toFixed(2)}"></span>
            <button class="step-button" type="button" data-cost-step="500" aria-label="Five dollars more">+</button>
          </span></div>
        <p class="line-math" data-line-price>${escapeHtml(partPriceText(line, pricing))}</p>
        <span class="estimate-line-amount">Line total <strong data-line-amount>${money(estimateLineCents(line))}</strong>${aiTag}</span>
        ${remove}
      </div>`;
    }
    if (!editable) {
      return `
        <div class="estimate-line">
          <div><strong>${escapeHtml(line.description || "Untitled line")}</strong>
            <span class="time-edit-note">${escapeHtml(ESTIMATE_KINDS[line.kind] || "Line")} · ${escapeHtml(String(line.quantity))} × ${money(line.unitCents)}</span></div>
          <div class="estimate-line-end"><strong>${money(estimateLineCents(line))}</strong>${decision}</div>
        </div>`;
    }
    return `
      <div class="estimate-line estimate-line-edit line-box" data-estimate-line="${escapeHtml(line.id)}">
        <label class="field field-wide"><span>${escapeHtml(ESTIMATE_KINDS[line.kind] || "Line")}</span>
          <input data-line-field="description" value="${escapeHtml(line.description || "")}" placeholder="${line.kind === "labor" ? "Replace front brake pads and rotors" : line.kind === "fee" ? "Diagnostic fee" : "Front pad set"}"></label>
        <label class="field"><span>${line.kind === "labor" ? "Hours" : "Qty"}</span>
          <input data-line-field="quantity" inputmode="decimal" value="${escapeHtml(String(line.quantity ?? ""))}"></label>
        <label class="field"><span>${line.kind === "labor" ? "Rate" : "Price each"}</span>
          <span class="money-input"><b>$</b><input data-line-field="unitCents" inputmode="decimal" value="${(Number(line.unitCents || 0) / 100).toFixed(2)}"></span></label>
        <span class="estimate-line-amount">Line total <strong data-line-amount>${money(estimateLineCents(line))}</strong>${line.source === "ai" ? ` <span class="ai-tag">${AI_LABEL}</span>` : ""}</span>
        <button class="text-button" type="button" data-remove-line="${escapeHtml(line.id)}" aria-label="Remove ${escapeHtml(line.description || "this line")}">Remove</button>
      </div>`;
  }

  function estimateTotalsMarkup(estimate) {
    const lines = Array.isArray(estimate?.lines) ? estimate.lines : [];
    if (!lines.length) return "";
    const totals = estimateTotals(estimate);
    const showApproved = estimate.status === "responded";
    const shown = showApproved ? totals.approved : totals.all;
    return `
      <div class="invoice-meta">
        <span>Labor · ${money(shown.labor)}</span>
        <span>Parts &amp; fees · ${money(shown.other)}</span>
        ${shown.supplies ? `<span>Supplies · ${money(shown.supplies)}</span>` : ""}
        ${shown.tax ? `<span>Tax · ${money(shown.tax)}</span>` : ""}
      </div>
      <div class="invoice-total"><span>${showApproved ? "Approved total" : "Estimate total"}</span><strong>${money(shown.total)}</strong></div>
      ${showApproved && totals.approved.total !== totals.all.total ? `<p class="time-edit-note">Declined work: ${money(totals.all.total - totals.approved.total)}. Worth a follow-up later.</p>` : ""}`;
  }

  function estimateMarkup(job, locked) {
    const estimate = job.estimate;
    // A filed job that never had an estimate has nothing to show here.
    if (locked && !estimate) return "";
    const status = estimate?.status || "none";
    const editable = !locked && (status === "none" || status === "draft");
    const lines = Array.isArray(estimate?.lines) ? estimate.lines : [];
    const totals = estimateTotals(estimate || {});
    const saved = savedJobs();
    const link = estimateLink(job);
    const heading = {
      none: "No estimate yet", draft: "Draft estimate", sent: "Waiting on the customer",
      responded: estimate?.convertedAt ? "Approved and on the invoice" : "Customer answered"
    }[status] || "Estimate";

    return `
      <article class="content-card estimate-card" id="estimateCard">
        <div class="card-heading">
          <div>
            <p class="eyebrow">Estimate &amp; approval</p>
            <h2>${heading}</h2>
            <p>${status === "sent" ? `Sent ${calendarDate(estimate.sentAt)}. They approve or decline each line and sign on their phone.`
              : status === "responded" ? `Signed by ${escapeHtml(estimate.signatureName || "the customer")} · ${calendarDate(estimate.respondedAt)} ${clockTime(estimate.respondedAt)}`
              : "Price the job line by line, then send the customer a link to approve it before you start."}</p>
          </div>
        </div>
        ${editable && FLOW ? estimatePricingRow(job) : ""}
        <div class="estimate-lines">
          ${lines.length ? lines.map((line) => estimateLineRow(line, editable, estimate?.pricing)).join("")
            : `<p class="history-empty">No lines yet. Add labor, parts or fees${editable && saved.length ? ", or start from a saved job" : ""}.</p>`}
        </div>
        ${aiEstimatePanel(job, editable)}
        ${editable ? `
          <div class="save-row estimate-add">
            <button class="button button-quiet" type="button" data-add-line="labor">+ Labor</button>
            <button class="button button-quiet" type="button" data-add-line="part">+ Part</button>
          </div>
          ${saved.length ? `
            <label class="field field-wide"><span>Add a saved job</span>
              <select id="savedJobSelect"><option value="">Choose a saved job…</option>
                ${saved.map((item, index) => `<option value="${index}">${escapeHtml(item.name)} (${item.lines.length} line${item.lines.length === 1 ? "" : "s"})</option>`).join("")}
              </select></label>
            <details class="saved-jobs-manage">
              <summary>Manage saved jobs</summary>
              ${saved.map((item, index) => `
                <div class="saved-job-row"><span>${escapeHtml(item.name)}</span>
                  <button class="text-button" type="button" data-remove-saved="${index}" aria-label="Remove the saved job ${escapeHtml(item.name)}">Remove</button></div>`).join("")}
            </details>` : ""}
          <details class="estimate-extras">
            <summary>Fees, tax and deposit (optional)</summary>
            <div class="save-row"><button class="button button-quiet" type="button" data-add-line="fee">+ Fee</button></div>
            ${lines.length ? `
            <div class="form-grid estimate-settings">
              <label class="field"><span>Sales tax %</span><input id="estimateTaxInput" inputmode="decimal" value="${escapeHtml(String(percentOf(estimate.taxRatePct)))}"></label>
              <label class="field"><span>Shop supplies % of labor</span><input id="estimateSuppliesInput" inputmode="decimal" value="${escapeHtml(String(percentOf(estimate.shopSuppliesPct)))}"></label>
              <label class="field"><span>Deposit to ask for</span><span class="money-input"><b>$</b><input id="estimateDepositInput" inputmode="decimal" value="${(Number(estimate.depositCents || 0) / 100).toFixed(2)}"></span></label>
            </div>` : ""}
          </details>
          ${lines.length ? `
            <label class="field field-wide"><span>Note to the customer</span>
              <textarea class="suggestions" id="estimateNotesInput" rows="2" placeholder="Price good for 14 days. Parts may change if we find more once it's apart.">${escapeHtml(estimate.notes || "")}</textarea></label>
            <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>` : ""}
        ` : estimate?.notes ? `<p class="work-copy">${escapeHtml(estimate.notes)}</p>` : ""}
        <div id="estimateTotalsLive">${estimateTotalsMarkup(estimate)}</div>
        ${estimateProfitMarkup(estimate)}
        ${(status === "sent" || status === "responded") && link ? `
          <div class="customer-link-row">
            <span class="detail-label">Customer's estimate link</span>
            <code class="customer-link-url">${escapeHtml(link)}</code>
            <button class="button button-quiet button-compact" id="copyEstimateLinkButton" type="button">Copy link</button>
          </div>` : ""}
        ${locked ? "" : `<div class="save-row estimate-actions">
          ${lines.length ? `<button class="button button-quiet" type="button" id="estimateDocButton">Estimate document</button>` : ""}
          ${editable && lines.length ? `<button class="button button-quiet" type="button" id="saveAsJobButton">Save as a saved job</button>
            <button class="button button-gold" type="button" id="sendEstimateButton">Send for approval</button>` : ""}
          ${status === "sent" ? `<button class="button button-dark" type="button" id="shareEstimateButton">Share link</button>
            <button class="button button-quiet" type="button" id="refreshEstimateButton">Check for answer</button>
            <button class="button button-quiet" type="button" id="editEstimateButton">Pull back to edit</button>` : ""}
          ${status === "responded" && !estimate.convertedAt && totals.approved.total > 0 ? `<button class="button button-gold" type="button" id="convertEstimateButton">Start work: put approved work on the invoice</button>` : ""}
          ${status === "responded" ? `<button class="button button-quiet" type="button" id="editEstimateButton">Change &amp; resend</button>` : ""}
        </div>
        <div class="estimate-deposit">
          <label class="field"><span>Deposit received</span><span class="money-input"><b>$</b><input id="depositReceivedInput" inputmode="decimal" value="${(Number(job.depositCents || 0) / 100).toFixed(2)}"></span></label>
          <p class="time-edit-note">Cash or card you already took. It comes off the balance due and the card link.</p>
        </div>`}
      </article>`;
  }

  /** Rate chips from the gear plus the percentages this estimate uses. */
  function estimatePricingRow(job) {
    const settings = shopSettings();
    if (!settings) return "";
    const pricing = job.estimate?.pricing || estimatePricing();
    const current = FLOW.rateForCents(settings, job.laborRateCents);
    return `
      <div class="estimate-pricing" id="estimatePricing">
        <div class="rate-chips" role="group" aria-label="Labor rate for this job">
          ${settings.rates.map((rate) => {
            const on = Boolean(current && current.id === rate.id);
            return `<button type="button" class="rate-chip${on ? " is-on" : ""}" data-rate-pick="${escapeHtml(rate.id)}" aria-pressed="${on}">${escapeHtml(rate.name)}${rate.cents ? ` · ${money(rate.cents)}/hr` : " · set amount"}</button>`;
          }).join("")}
        </div>
        <p class="time-edit-note">This job: ${money(job.laborRateCents)}/hr · book time +${FLOW.pct(pricing.laborPct)}% · parts +${FLOW.pct(pricing.partsMarkupPct)}% markup.
          <button class="text-button" type="button" data-open-settings>Change in settings</button></p>
      </div>`;
  }

  function estimateProfitBody(estimate) {
    const responded = estimate.status === "responded";
    const lines = responded ? estimate.lines.filter((line) => line.decision === "approved") : estimate.lines;
    const totals = estimateTotals(estimate);
    const p = FLOW.estimateProfit(lines, (responded ? totals.approved : totals.all).supplies);
    return `
      <div class="invoice-meta">
        <span>Labor · ${money(p.laborCents)}</span>
        <span>Parts billed · ${money(p.partsPriceCents)}</span>
        <span>Parts cost · ${money(p.partsCostCents)}</span>
        <span>Parts markup · ${money(p.partsMarkupCents)}</span>
        ${p.feesCents ? `<span>Fees · ${money(p.feesCents)}</span>` : ""}
        ${p.suppliesCents ? `<span>Supplies · ${money(p.suppliesCents)}</span>` : ""}
      </div>
      <div class="invoice-total"><span>You make before tax</span><strong>${money(p.makeCents)}</strong></div>
      <p class="time-edit-note">Never shown to the customer.${p.noCostParts ? ` ${p.noCostParts} part line${p.noCostParts === 1 ? " has" : "s have"} no cost entered, so ${p.noCostParts === 1 ? "it counts" : "they count"} at full price.` : ""}</p>`;
  }

  /** Owner-only: what the estimate makes him, part by part. */
  function estimateProfitMarkup(estimate) {
    if (!FLOW || !Array.isArray(estimate?.lines) || !estimate.lines.length) return "";
    return `
      <details class="profit-toggle estimate-profit">
        <summary>Owner view: what you make</summary>
        <div id="estimateProfitBody">${estimateProfitBody(estimate)}</div>
      </details>`;
  }

  /** Reads the draft estimate's inputs into `estimate` (the job's, or a scratch copy). */
  function readEstimateForm(estimate) {
    if (!estimate || estimate.status !== "draft") return;
    document.querySelectorAll("[data-estimate-line]").forEach((row) => {
      const line = estimate.lines.find((item) => item.id === row.dataset.estimateLine);
      if (!line) return;
      line.description = String(row.querySelector('[data-line-field="description"]')?.value || "").trim();
      const quantity = Number.parseFloat(row.querySelector('[data-line-field="quantity"]')?.value || "0");
      const typed = Number.isFinite(quantity) ? Math.max(0, quantity) : 0;
      // Book-time lines keep his change as an adjustment on top of book time
      // + labor %, so a later change of the % never undoes "rusted, +1 hr".
      if (FLOW && FLOW.hasBookHours(line)) {
        line.adjustHours = FLOW.round1(typed - FLOW.laborHours(line.bookHours, estimate.pricing?.laborPct, 0));
      }
      line.quantity = typed;
      const unitInput = row.querySelector('[data-line-field="unitCents"]');
      if (unitInput) {
        const next = parseCents(unitInput.value);
        // A rate typed on the line itself stops following the job's rate chip.
        if (line.kind === "labor" && line.rateFromJob && next !== Number(line.unitCents || 0)) line.rateFromJob = false;
        line.unitCents = next;
      }
      const costInput = row.querySelector('[data-line-field="costCents"]');
      if (costInput) {
        const cost = parseCents(costInput.value);
        if (cost !== Number(line.costCents || 0)) line.priceSource = "mechanic";
        line.costCents = cost;
      }
      if (FLOW) FLOW.repriceLine(line, estimate.pricing || {}, 0);
    });
    const pct = (id) => percentOf(Number.parseFloat($(id)?.value || "0"));
    if ($("estimateTaxInput")) estimate.taxRatePct = pct("estimateTaxInput");
    if ($("estimateSuppliesInput")) estimate.shopSuppliesPct = pct("estimateSuppliesInput");
    if ($("estimateDepositInput")) estimate.depositCents = parseCents($("estimateDepositInput").value);
    if ($("estimateNotesInput")) estimate.notes = $("estimateNotesInput").value.trim();
  }

  /** Repaints the line totals and the estimate total without a full render. */
  function refreshEstimateTotals(estimate) {
    const box = $("estimateTotalsLive");
    if (box) box.innerHTML = estimateTotalsMarkup(estimate);
    document.querySelectorAll("[data-estimate-line]").forEach((row) => {
      const line = estimate?.lines?.find((item) => item.id === row.dataset.estimateLine);
      const amount = row.querySelector("[data-line-amount]");
      if (line && amount) amount.textContent = money(estimateLineCents(line));
      const book = row.querySelector("[data-line-book]");
      if (line && book) book.textContent = bookHoursText(line, estimate.pricing);
      const price = row.querySelector("[data-line-price]");
      if (line && price) price.textContent = partPriceText(line, estimate.pricing);
    });
    const profit = $("estimateProfitBody");
    if (profit && FLOW && estimate?.lines?.length) profit.innerHTML = estimateProfitBody(estimate);
  }

  /** Autosave for the draft estimate, in the same chain as every other card. */
  function persistEstimate(job) {
    const estimate = job.estimate;
    if (!estimate || estimate.status !== "draft" || !$("estimateCard")) return false;
    const before = JSON.stringify(estimate);
    readEstimateForm(estimate);
    if (JSON.stringify(estimate) === before) return false;
    queueJobSync(job);
    return true;
  }

  function persistDeposit(job) {
    const input = $("depositReceivedInput");
    if (!input) return false;
    const cents = parseCents(input.value);
    if (cents === Math.max(0, Math.round(Number(job.depositCents || 0)))) return false;
    job.depositCents = cents;
    queueJobSync(job);
    refreshRunningInvoice(job);
    return true;
  }

  function persistInvoiceTerms(job) {
    const supplies = $("invoiceSuppliesInput");
    const tax = $("invoiceTaxInput");
    const discount = EXTRAS ? EXTRAS.readDiscount() : null;
    if (!supplies && !tax && !discount) return false;
    const read = (input, current) => (input ? percentOf(Number.parseFloat(input.value || "0")) : percentOf(current));
    const nextSupplies = read(supplies, job.shopSuppliesPct);
    const nextTax = read(tax, job.taxRatePct);
    const priorDiscount = EXTRAS ? EXTRAS.normalizeDiscount(job.discount) : null;
    const discountChanged = Boolean(discount && priorDiscount
      && (discount.kind !== priorDiscount.kind || discount.value !== priorDiscount.value));
    if (nextSupplies === percentOf(job.shopSuppliesPct) && nextTax === percentOf(job.taxRatePct) && !discountChanged) return false;
    job.shopSuppliesPct = nextSupplies;
    job.taxRatePct = nextTax;
    if (discountChanged) job.discount = discount;
    queueJobSync(job);
    refreshRunningInvoice(job);
    return true;
  }

  function runningInvoiceFigures(job, draft) {
    return `
      <div class="invoice-meta">
        <span>Labor · ${money(draft.laborCents)}</span>
        <span>Parts · ${money(draft.materialsCents)}</span>
        ${draft.quotedCents ? `<span>Quoted parts &amp; fees · ${money(draft.quotedCents)}</span>` : ""}
        ${draft.shopSuppliesCents ? `<span>Supplies · ${money(draft.shopSuppliesCents)}</span>` : ""}
        ${draft.discountCents ? `<span>Discount · −${money(draft.discountCents)}</span>` : ""}
        ${draft.taxCents ? `<span>Tax · ${money(draft.taxCents)}</span>` : ""}
        <span>${job.receipts.length} receipt${job.receipts.length === 1 ? "" : "s"}</span>
      </div>
      <div class="invoice-total"><span>Total so far</span><strong>${money(draft.totalCents)}</strong></div>
      ${draft.depositCents ? `<div class="invoice-total"><span>Balance after deposit</span><strong>${money(draft.balanceDueCents)}</strong></div>` : ""}`;
  }

  function refreshRunningInvoice(job) {
    const box = $("runningInvoiceFigures");
    if (box) box.innerHTML = runningInvoiceFigures(job, invoiceDraft(job));
  }

  function convertEstimate(job, { allLines = false } = {}) {
    const estimate = job.estimate;
    // allLines: he converted it himself (agreed in person, or no link sent),
    // so every line is the work. Otherwise only what the customer approved.
    const approved = (estimate?.lines || []).filter((line) => allLines || line.decision === "approved");
    if (!approved.length) return false;
    const labor = approved.filter((line) => line.kind === "labor");
    if (labor.length) {
      job.laborAmountCents = labor.reduce((sum, line) => sum + estimateLineCents(line), 0);
      job.flatLaborFromEstimate = true;
      job.laborAdjustmentCents = 0;
      job.laborAdjustSign = 1;
    } else if (job.flatLaborFromEstimate) {
      // An earlier approval set flat labor and this one approved none: the
      // timer bills labor again rather than a quote the customer took back.
      job.laborAmountCents = null;
      job.flatLaborFromEstimate = false;
    }
    job.quotedLines = approved
      .filter((line) => line.kind !== "labor")
      .map(({ id, kind, description, quantity, unitCents }) => ({ id, kind, description, quantity, unitCents }));
    job.taxRatePct = percentOf(estimate.taxRatePct);
    job.shopSuppliesPct = percentOf(estimate.shopSuppliesPct);
    // The approved scope lands on the agreed work once. Approving a changed
    // estimate replaces the earlier approval's text instead of stacking it.
    const scope = approved.map((line) => line.description).filter(Boolean).join("; ");
    if (scope) {
      let base = String(job.agreedWork || "");
      const previous = String(estimate.appliedScope || "");
      if (previous && base.includes(previous)) base = base.replace(previous, "");
      base = base.replace(/\n{2,}/g, "\n").trim();
      const block = base ? `Approved estimate: ${scope}` : scope;
      job.agreedWork = base ? `${base}\n${block}` : block;
      estimate.appliedScope = block;
    }
    estimate.convertedAt = new Date().toISOString();
    return true;
  }

  /**
   * The link only opens once the job has reached the cloud. Sharing it from a
   * phone with no signal would hand the customer a dead link, so it waits.
   */
  async function estimateUploaded(job) {
    await flushSyncQueue().catch(() => {});
    if (!pendingJobIds().includes(job.id)) return true;
    notify("This estimate hasn't uploaded yet, so the link won't open for them. Get signal, then share it.", true);
    return false;
  }

  function bindEstimateEvents(job) {
    const save = (message) => {
      queueJobSync(job);
      renderJob();
      if (message) notify(message);
    };

    // Lives in the labor card, not this one, so it is bound before the early return.
    $("useTimerLaborButton")?.addEventListener("click", () => {
      if (!window.confirm("Bill labor by the timer (hours × rate) instead of the flat amount from the estimate?")) return;
      job.laborAmountCents = null;
      job.flatLaborFromEstimate = false;
      save("Labor is back on the timer.");
    });

    const card = $("estimateCard");
    if (!card) return;

    card.querySelectorAll("[data-add-line]").forEach((button) => button.addEventListener("click", () => {
      const estimate = ensureEstimate(job);
      readEstimateForm(estimate);
      const kind = button.dataset.addLine;
      const line = {
        id: uid(), kind, description: "", quantity: 1,
        unitCents: kind === "labor" ? Number(job.laborRateCents || 0) : 0, decision: "pending"
      };
      if (kind === "labor") line.rateFromJob = true;
      // A part he adds is priced as his cost; the markup makes the price.
      if (kind === "part" && FLOW) line.costCents = 0;
      estimate.lines.push(line);
      save();
    }));

    card.querySelectorAll("[data-line-step]").forEach((button) => button.addEventListener("click", () => {
      const input = button.closest("[data-estimate-line]")?.querySelector('[data-line-field="quantity"]');
      if (!input || !job.estimate || job.estimate.status !== "draft") return;
      const next = Math.max(0, Math.round(((Number.parseFloat(input.value) || 0) + Number(button.dataset.lineStep)) * 10) / 10);
      input.value = String(next);
      if (persistEstimate(job)) refreshEstimateTotals(job.estimate);
    }));

    card.querySelectorAll("[data-cost-step]").forEach((button) => button.addEventListener("click", () => {
      const input = button.closest("[data-estimate-line]")?.querySelector('[data-line-field="costCents"]');
      if (!input || !job.estimate || job.estimate.status !== "draft") return;
      input.value = (Math.max(0, parseCents(input.value) + Number(button.dataset.costStep)) / 100).toFixed(2);
      if (persistEstimate(job)) refreshEstimateTotals(job.estimate);
    }));

    card.querySelectorAll("[data-rate-pick]").forEach((button) => button.addEventListener("click", () => {
      const rate = shopSettings()?.rates.find((item) => item.id === button.dataset.ratePick);
      if (!rate) return;
      if (!rate.cents) {
        notify(`Set the amount for ${rate.name} in settings first.`, true);
        openSettings();
        return;
      }
      readEstimateForm(job.estimate);
      job.laborRateCents = rate.cents;
      job.rateName = rate.name;
      if (job.estimate && job.estimate.status === "draft" && FLOW) FLOW.repriceEstimate(job.estimate, rate.cents);
      save(`${rate.name}: ${money(rate.cents)}/hr on this job.`);
    }));

    card.querySelectorAll("[data-open-settings]").forEach((button) => button.addEventListener("click", () => openSettings()));

    card.querySelectorAll("[data-remove-line]").forEach((button) => button.addEventListener("click", () => {
      readEstimateForm(job.estimate);
      job.estimate.lines = job.estimate.lines.filter((line) => line.id !== button.dataset.removeLine);
      save();
    }));

    $("savedJobSelect")?.addEventListener("change", (event) => {
      const item = savedJobs()[Number(event.target.value)];
      if (!item) return;
      const estimate = ensureEstimate(job);
      readEstimateForm(estimate);
      item.lines.forEach((line) => estimate.lines.push({
        id: uid(),
        kind: ESTIMATE_KINDS[line.kind] ? line.kind : "part",
        description: String(line.description || ""),
        quantity: Number(line.quantity || 0),
        unitCents: Math.max(0, Math.round(Number(line.unitCents || 0))),
        decision: "pending"
      }));
      save(`Added "${item.name}".`);
    });

    card.querySelectorAll("[data-remove-saved]").forEach((button) => button.addEventListener("click", () => {
      const items = savedJobs();
      const index = Number(button.dataset.removeSaved);
      const item = items[index];
      if (!item || !window.confirm(`Remove the saved job "${item.name}"? Estimates already sent keep their lines.`)) return;
      items.splice(index, 1);
      writeStorageArray(SAVED_JOBS_STORAGE, items);
      readEstimateForm(job.estimate);
      save(`Removed "${item.name}".`);
    }));

    $("saveAsJobButton")?.addEventListener("click", () => {
      readEstimateForm(job.estimate);
      const name = String(window.prompt("Name this saved job (for example: Front brakes, pads + rotors)") || "").trim();
      if (!name) return;
      const items = savedJobs().filter((item) => item.name.toLowerCase() !== name.toLowerCase());
      items.push({
        name,
        lines: job.estimate.lines.map(({ kind, description, quantity, unitCents }) => ({ kind, description, quantity, unitCents }))
      });
      writeStorageArray(SAVED_JOBS_STORAGE, items);
      save(`Saved "${name}" for next time.`);
    });

    $("sendEstimateButton")?.addEventListener("click", () => {
      const estimate = job.estimate;
      readEstimateForm(estimate);
      if (!estimate.lines.length) return notify("Add at least one line first.", true);
      const blank = estimate.lines.find((line) => !line.description || !estimateLineCents(line));
      if (blank) return notify("Every line needs a description and a price before you send it.", true);
      if (!String(job.customerName || "").trim()) return notify("Add the customer's name first.", true);
      if (estimate.lines.some((line) => line.source === "ai")
        && !window.confirm("Some hours and part prices came from the AI estimate. Did you check them before the customer sees them?")) return;
      // The terms he set in the gear print on the customer's copy as they
      // stood when he sent it.
      estimate.finePrint = shopSettings()?.finePrint || "";
      estimate.docHeader = shopSettings()?.docHeader || "";
      estimate.token = estimateToken();
      estimate.status = "sent";
      estimate.sentAt = new Date().toISOString();
      estimate.respondedAt = null;
      estimate.signatureName = "";
      estimate.convertedAt = null;
      estimate.lines.forEach((line) => { line.decision = "pending"; });
      save("Estimate link ready. Tap Share link to send it.");
    });

    $("shareEstimateButton")?.addEventListener("click", async () => {
      if (!(await estimateUploaded(job))) return;
      const firstName = String(job.customerName || "").trim().split(/\s+/)[0] || "there";
      const text = `Hi ${firstName}, here's your estimate from ${BRAND.name}. Approve what you'd like done and sign here: ${estimateLink(job)}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: "Your estimate", text });
          return;
        } catch (error) {
          if (error?.name === "AbortError") return;
        }
      }
      try {
        await navigator.clipboard.writeText(text);
        notify("Estimate message copied. Paste it into a text.");
      } catch {
        window.prompt("Copy this message for the customer:", text);
      }
    });

    $("copyEstimateLinkButton")?.addEventListener("click", async () => {
      if (!(await estimateUploaded(job))) return;
      const link = estimateLink(job);
      try {
        await navigator.clipboard.writeText(link);
        notify("Estimate link copied.");
      } catch {
        window.prompt("Copy this link for the customer:", link);
      }
    });

    $("refreshEstimateButton")?.addEventListener("click", async () => {
      if (!navigator.onLine) return notify("You're offline. Check again when you have signal.", true);
      const ok = await ensureCloudSync();
      renderJob();
      if (ok) notify(job.estimate?.status === "responded" ? "The customer answered." : "No answer yet.");
    });

    $("editEstimateButton")?.addEventListener("click", () => {
      if (!window.confirm("This turns off the link you sent. You'll send a new one after your changes. Continue?")) return;
      job.estimate.status = "draft";
      job.estimate.token = "";
      job.estimate.lines.forEach((line) => { line.decision = "pending"; });
      job.estimate.respondedAt = null;
      job.estimate.signatureName = "";
      save("Back to draft. The old link no longer works.");
    });

    $("convertEstimateButton")?.addEventListener("click", () => {
      if (!convertEstimate(job)) return;
      // Approved means start work: the job becomes the invoice and the clock
      // is the next thing he needs, at the top of the work order.
      job.documentMode = "invoice";
      openTabs.set(job.id, "clock");
      save(job.flatLaborFromEstimate
        ? "Approved work is on the invoice. Labor is now the flat quoted amount. Clock in when you start."
        : "Approved work is on the invoice. Clock in when you start.");
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    $("aiEstimateButton")?.addEventListener("click", () => {
      readEstimateForm(job.estimate);
      void requestAiEstimate(job);
    });

    $("depositReceivedInput")?.addEventListener("change", () => {
      if (persistDeposit(job)) notify("Deposit saved.");
    });

    const inDraftForm = (target) => target.closest("[data-estimate-line]")
      || target.closest(".estimate-settings") || target.id === "estimateNotesInput";

    // Totals follow every keystroke on a scratch copy; the job itself is only
    // written on change or autosave, so the autosave dirty check stays honest.
    card.addEventListener("input", (event) => {
      if (!job.estimate || job.estimate.status !== "draft" || !inDraftForm(event.target)) return;
      const preview = JSON.parse(JSON.stringify(job.estimate));
      readEstimateForm(preview);
      refreshEstimateTotals(preview);
    });

    card.addEventListener("change", (event) => {
      if (!inDraftForm(event.target)) return;
      if (persistEstimate(job)) refreshEstimateTotals(job.estimate);
    });
  }

  // ------------------------------------------------------- AI estimate
  //
  // Hours, parts and the consumables people forget, from the Worker's one-call
  // estimate route. Everything it returns is an AI ESTIMATE: tagged, never
  // called book time, and priced by the mechanic before a customer sees it
  // (parts arrive at $0 and the estimate will not send until they are priced).

  const AI_LABEL = "AI estimate — verify";
  let aiEstimateInFlight = null;

  function aiEstimateReady(job) {
    return Boolean(String(job.vehicleMake || "").trim() && String(job.vehicleModel || "").trim()
      && String(job.agreedWork || "").trim());
  }

  function aiEstimatePanel(job, editable) {
    const ai = job.aiEstimate;
    const working = aiEstimateInFlight === job.id;
    const button = editable && aiEstimateReady(job)
      ? `<button class="button button-quiet" type="button" id="aiEstimateButton" ${working ? "disabled" : ""}>${working
        ? "Estimating…" : ai ? "Redo AI estimate" : "AI book time &amp; parts"}</button>`
      : "";
    if (!ai) return button ? `<div class="save-row ai-estimate-actions">${button}</div>` : "";
    const hours = ai.jobs.reduce((sum, item) => sum + Number(item.hours || 0), 0);
    const rate = Number(job.laborRateCents || 0);
    return `
      <div class="ai-estimate" id="aiEstimatePanel">
        <p class="eyebrow">${AI_LABEL}</p>
        <p class="ai-estimate-total"><strong>${hours.toFixed(1)} hr</strong>${rate ? ` · ${money(Math.round(hours * rate))} labor at ${money(rate)}/hr` : ""}</p>
        <ul class="ai-estimate-jobs">${ai.jobs.map((item) => `
          <li><strong>${escapeHtml(item.title)}</strong> · ${Number(item.hours).toFixed(1)} hr${item.note ? `<br><span class="time-edit-note">${escapeHtml(item.note)}</span>` : ""}</li>`).join("")}</ul>
        <p class="time-edit-note">Not official book time. Part prices are the AI's rough high side; check every line before sending.</p>
        ${button ? `<div class="save-row ai-estimate-actions">${button}</div>` : ""}
      </div>`;
  }

  /**
   * Puts the AI's jobs on the draft estimate: one labor line per job at this
   * job's rate, a $0 part line per part and consumable, and the names on the
   * materials checklist. A redo replaces the AI lines it added last time and
   * leaves every line the mechanic typed himself.
   */
  function applyAiEstimate(job, result, batch = "work") {
    job.aiEstimate = { jobs: result.jobs, requestedAt: new Date().toISOString(), batch };
    const estimate = ensureEstimate(job);
    if (estimate.status !== "draft") return;
    // A redo replaces only the AI lines from the same source: re-running the
    // typed work never wipes what the inspection recommended, or the reverse.
    estimate.lines = estimate.lines.filter((line) => line.source !== "ai" || (line.aiBatch || "work") !== batch);
    const pricing = estimate.pricing || {};
    const rate = Number(job.laborRateCents || 0);
    const materials = Array.isArray(job.materials) ? job.materials : [];
    // Matched on the name alone: a checklist entry reads "Coolant × 2", and a
    // redo must recognize it rather than add the same part again.
    const materialKey = (text) => String(text || "").replace(/\s×\s[\d.]+$/, "").trim().toLowerCase();
    const have = new Set(materials.map((item) => materialKey(item.description)));
    result.jobs.forEach((item) => {
      const labor = { id: uid(), kind: "labor", description: item.title, quantity: item.hours,
        unitCents: rate, decision: "pending", source: "ai", aiBatch: batch,
        bookHours: item.hours, adjustHours: 0, rateFromJob: true };
      if (FLOW) FLOW.repriceLine(labor, pricing, rate);
      estimate.lines.push(labor);
      [...item.parts, ...item.consumables].forEach((part) => {
        // His cost is the high side of the AI's rough range; his markup sets
        // the price. No range came back: $0, and the price gate holds it.
        const cost = Math.max(0, Math.round(Number(part.priceHighCents) || 0));
        const line = { id: uid(), kind: "part", description: part.name, quantity: part.quantity,
          unitCents: 0, decision: "pending", source: "ai", aiBatch: batch };
        if (FLOW) {
          line.costCents = cost;
          line.priceSource = cost ? "ai" : "";
          FLOW.repriceLine(line, pricing, rate);
        }
        estimate.lines.push(line);
        const key = materialKey(part.name);
        if (!have.has(key)) {
          have.add(key);
          materials.push({ id: uid(), description: part.quantity === 1 ? part.name : `${part.name} × ${part.quantity}` });
        }
      });
    });
    job.materials = materials;
  }

  async function requestAiEstimate(job, { quiet = false, work = null, batch = "work" } = {}) {
    if (aiEstimateInFlight) return false;
    if (!navigator.onLine) {
      if (!quiet) notify("You're offline. The AI estimate needs signal.", true);
      return false;
    }
    aiEstimateInFlight = job.id;
    if (selectedJobId === job.id) renderJob();
    try {
      const response = await cloudFetch("/api/assistant/estimate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vehicle: { year: job.vehicleYear || "", make: job.vehicleMake || "", model: job.vehicleModel || "" },
          work: work ?? job.agreedWork ?? ""
        })
      });
      const result = await response.json();
      if (!Array.isArray(result?.jobs) || !result.jobs.length) throw new Error("The AI couldn't estimate that work.");
      // A sync while the AI worked can swap in a fresh copy of the job.
      job = findJob(job.id) || job;
      if (job.estimate && job.estimate.status && job.estimate.status !== "draft") throw new Error("The estimate went to the customer while the AI worked. Pull it back to add these.");
      applyAiEstimate(job, result, batch);
      queueJobSync(job);
      notify("AI estimate added. Check the hours and the rough part prices before you send it.");
      return true;
    } catch (error) {
      if (!quiet) notify(error?.message || "The AI estimate didn't come back.", true);
      return false;
    } finally {
      aiEstimateInFlight = null;
      if (selectedJobId === job.id) renderJob();
    }
  }

  /** Once, right after a job is created with the work on it. Silent if it can't. */
  async function autoAiEstimate(job) {
    if (job.aiEstimate || !aiEstimateReady(job)) return;
    const available = await Promise.resolve(window.GMMAgent?.available() ?? false).catch(() => false);
    if (!available) return;
    await requestAiEstimate(job, { quiet: true });
  }

  function findJob(id) {
    return state.jobs.find((job) => job.id === id);
  }

  function notify(message, isError = false) {
    toastElement.textContent = message;
    toastElement.className = `toast${isError ? " error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastElement.classList.add("hidden"), 3600);
  }

  let lastAutosaveToastAt = 0;
  function notifyAutoSaved() {
    const now = Date.now();
    if (now - lastAutosaveToastAt < 900) return;
    lastAutosaveToastAt = now;
    notify("Auto saved");
  }

  function revokeObjectUrls() {
    activeObjectUrls.forEach((url) => URL.revokeObjectURL(url));
    activeObjectUrls = [];
  }

  function openReceiptDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(RECEIPT_DB, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(RECEIPT_STORE)) {
          database.createObjectStore(RECEIPT_STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function receiptDatabaseAction(mode, action) {
    const database = await openReceiptDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(RECEIPT_STORE, mode);
      const store = transaction.objectStore(RECEIPT_STORE);
      let request;
      try {
        request = action(store);
      } catch (error) {
        database.close();
        reject(error);
        return;
      }
      if (request && typeof request === "object" && "onsuccess" in request) {
        request.onsuccess = () => {};
        request.onerror = () => {
          database.close();
          reject(request.error || new Error("Receipt storage request failed."));
        };
      }
      transaction.oncomplete = () => {
        database.close();
        resolve(request && "result" in request ? request.result : request);
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error || new Error("Receipt storage transaction failed."));
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error || new Error("Receipt storage aborted."));
      };
    });
  }

  async function storeReceipt(id, blob) {
    if (!(blob instanceof Blob) || !blob.size) {
      throw new Error("Receipt photo is empty.");
    }
    const type = blob.type || "image/jpeg";
    let buffer;
    try {
      buffer = await blob.arrayBuffer();
    } catch (error) {
      throw new Error(`Could not read receipt bytes: ${error?.message || error}`);
    }
    if (!buffer || !buffer.byteLength) throw new Error("Receipt photo bytes are empty.");
    try {
      await receiptDatabaseAction("readwrite", (store) => store.put({ id, buffer, type }));
    } catch (error) {
      // Safari sometimes rejects ArrayBuffer clones; fall back to a plain JPEG Blob.
      try {
        const fallback = new Blob([buffer], { type });
        await receiptDatabaseAction("readwrite", (store) => store.put({ id, blob: fallback, type }));
      } catch (fallbackError) {
        throw new Error(`Receipt storage failed: ${fallbackError?.message || error?.message || error}`);
      }
    }
  }

  async function getReceipt(id) {
    const row = await receiptDatabaseAction("readonly", (store) => store.get(id));
    if (!row) return null;
    if (row.blob instanceof Blob && row.blob.size) return { id: row.id || id, blob: row.blob };
    if (row.buffer) {
      return {
        id: row.id || id,
        blob: new Blob([row.buffer], { type: row.type || "image/jpeg" })
      };
    }
    return null;
  }

  async function getReceiptForJob(jobIdValue, receiptId) {
    const local = await getReceipt(receiptId).catch(() => null);
    if (local?.blob || !navigator.onLine) return local;
    try {
      const response = await cloudFetch(
        `/api/jobs/${encodeURIComponent(jobIdValue)}/receipts/${encodeURIComponent(receiptId)}`
      );
      const blob = await response.blob();
      await storeReceipt(receiptId, blob);
      return { id: receiptId, blob };
    } catch {
      return null;
    }
  }

  function clearReceiptStore() {
    return receiptDatabaseAction("readwrite", (store) => store.clear());
  }

  function fileToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(value) {
    const [header, encoded] = value.split(",");
    const mime = /data:([^;]+)/.exec(header)?.[1] || "application/octet-stream";
    const bytes = atob(encoded);
    const array = new Uint8Array(bytes.length);
    for (let index = 0; index < bytes.length; index += 1) array[index] = bytes.charCodeAt(index);
    return new Blob([array], { type: mime });
  }

  async function compressReceipt(file) {
    const source = file instanceof Blob ? file : null;
    if (!source || !source.size) throw new Error("No receipt photo to compress.");

    const drawToJpeg = async (bitmapLike) => {
      const width = bitmapLike.width || bitmapLike.naturalWidth || 0;
      const height = bitmapLike.height || bitmapLike.naturalHeight || 0;
      if (!width || !height) throw new Error("Could not read receipt photo size.");
      const limit = 1600;
      const scale = Math.min(1, limit / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Receipt canvas unavailable.");
      context.drawImage(bitmapLike, 0, 0, canvas.width, canvas.height);
      if (typeof bitmapLike.close === "function") bitmapLike.close();
      for (const quality of [0.82, 0.72, 0.62, 0.52, 0.42]) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (blob && blob.size) return blob;
      }
      throw new Error("Could not encode receipt JPEG.");
    };

    try {
      if (typeof createImageBitmap === "function") {
        return await drawToJpeg(await createImageBitmap(source));
      }
    } catch {
      // Fall through to HTMLImageElement path for older/quirky WebKit.
    }

    const objectUrl = URL.createObjectURL(source);
    try {
      const image = await new Promise((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error("Could not open receipt photo."));
        element.src = objectUrl;
      });
      return await drawToJpeg(image);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  function leaveWorkOrder() {
    if (selectedJobId && jobView.dataset.jobId === selectedJobId) {
      flushOpenJobAutosave?.();
      rememberWorkOrder(selectedJobId);
    }
    flushOpenJobAutosave = null;
    renderVersion++;
  }

  function showBoard() {
    leaveWorkOrder();
    selectedJobId = null;
    // Unsaved time-sheet rows belong to the job that was open. Carrying them to
    // the next job would offer to bill one customer for another's hours.
    timeSheetDrafts = [];
    window.location.hash = "";
    jobView.classList.add("hidden");
    boardView.classList.remove("hidden");
    revokeObjectUrls();
    renderBoard();
    const origin = boardReturn;
    boardReturn = null;
    const row = origin && Array.from(boardView.querySelectorAll(origin.selector))
      .find(el => el.closest("[data-job-id]")?.dataset.jobId === origin.id);
    row?.focus?.({ preventScroll: true });
    window.scrollTo({ top: origin?.y || 0, behavior: "instant" });
  }

  function closeOpenSwipes(exceptRow = null) {
    document.querySelectorAll(".job-swipe.is-open").forEach((row) => {
      if (exceptRow && row === exceptRow) return;
      row.classList.remove("is-open");
      const front = row.querySelector(".job-swipe-front");
      if (front) front.style.transform = "";
    });
  }

  function bindJobSwipe(row) {
    const front = row.querySelector(".job-swipe-front");
    if (!front) return;
    const reveal = 148;
    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let tracking = false;
    let horizontal = null;
    let moved = false;
    let suppressClick = false;

    const setOffset = (x) => {
      currentX = Math.max(-reveal, Math.min(0, x));
      front.style.transform = `translateX(${currentX}px)`;
    };

    const finish = () => {
      if (!tracking) return;
      tracking = false;
      front.style.transition = "";
      if (!moved) {
        if (row.classList.contains("is-open")) {
          row.classList.remove("is-open");
          front.style.transform = "";
          suppressClick = true;
          return;
        }
        suppressClick = true;
        openJob(row.dataset.jobId);
        return;
      }
      if (currentX <= -reveal / 2) {
        row.classList.add("is-open");
        front.style.transform = `translateX(${-reveal}px)`;
      } else {
        row.classList.remove("is-open");
        front.style.transform = "";
      }
      suppressClick = true;
    };

    front.addEventListener(
      "touchstart",
      (event) => {
        if (!event.touches.length) return;
        closeOpenSwipes(row);
        tracking = true;
        horizontal = null;
        moved = false;
        startX = event.touches[0].clientX;
        startY = event.touches[0].clientY;
        currentX = row.classList.contains("is-open") ? -reveal : 0;
        front.style.transition = "none";
      },
      { passive: true }
    );

    front.addEventListener(
      "touchmove",
      (event) => {
        if (!tracking || !event.touches.length) return;
        const dx = event.touches[0].clientX - startX;
        const dy = event.touches[0].clientY - startY;
        if (horizontal === null) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          horizontal = Math.abs(dx) > Math.abs(dy);
          if (!horizontal) {
            tracking = false;
            return;
          }
        }
        if (!horizontal) return;
        moved = true;
        event.preventDefault();
        const base = row.classList.contains("is-open") ? -reveal : 0;
        setOffset(base + dx);
      },
      { passive: false }
    );

    front.addEventListener("touchend", finish, { passive: true });
    front.addEventListener("touchcancel", finish, { passive: true });

    front.addEventListener("click", (event) => {
      if (suppressClick) {
        event.preventDefault();
        event.stopPropagation();
        suppressClick = false;
        return;
      }
      if (row.classList.contains("is-open")) {
        event.preventDefault();
        row.classList.remove("is-open");
        front.style.transform = "";
        return;
      }
      openJob(row.dataset.jobId);
    });
  }

  // -------------------------------------------------------------------------
  // Every customer, every job
  //
  // THERE IS NO CUSTOMER TABLE. The live ledger is `jobs(id, data, updated_at)`
  // — one JSON blob per work order — so a customer exists only as a name and a
  // phone number copied onto each job. Nothing below merges, rewrites or
  // deletes a record: the grouping is derived at render time from the jobs
  // already loaded. That is deliberate. It means a wrong grouping is a
  // cosmetic bug that a reload re-derives, never a lost invoice, and it is why
  // this needed no D1 write and no union-merge safety dance.
  //
  // Thomas's rule, verbatim: "if the name is somewhat similar and/or the phone
  // number is the same, put those invoices together because it is obviously
  // the same person."
  // -------------------------------------------------------------------------

  /** Digits only, last ten — so (406) 555-0147 and 4065550147 are one number. */
  function phoneKey(value) {
    const digits = String(value || "").replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : "";
  }

  function nameTokens(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 1);
  }

  /** Plate, then year+make+model — the two ways the same car shows up twice. */
  function vehicleKeys(job) {
    const keys = [];
    const plate = String(job.vehiclePlate || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (plate.length >= 4) keys.push(`plate:${plate}`);
    const parts = [job.vehicleYear, job.vehicleMake, job.vehicleModel]
      .map((part) => String(part || "").trim().toLowerCase())
      .filter(Boolean);
    if (parts.length >= 2) keys.push(`model:${parts.join(" ")}`);
    return keys;
  }

  /** One typo apart — Klaver / Claver, thumbed in at the roadside. */
  function withinOneEdit(a, b) {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    const short = a.length <= b.length ? a : b;
    const long = a.length <= b.length ? b : a;
    let i = 0;
    let j = 0;
    let slack = 1;
    while (i < short.length && j < long.length) {
      if (short[i] === long[j]) {
        i += 1;
        j += 1;
        continue;
      }
      if (!slack) return false;
      slack -= 1;
      if (short.length === long.length) i += 1;
      j += 1;
    }
    return true;
  }

  /**
   * "Somewhat similar", made precise: every token of the SHORTER name has to
   * land in the longer one. So `Klaver` matches `Mike Klaver` and `Josh`
   * matches `Josh Berg`, while `Jane Smith` and `John Smith` stay apart —
   * a shared surname on its own is not a person.
   */
  function namesLookAlike(aTokens, bTokens) {
    if (!aTokens.length || !bTokens.length) return false;
    const small = aTokens.length <= bTokens.length ? aTokens : bTokens;
    const large = aTokens.length <= bTokens.length ? bTokens : aTokens;
    let shared = 0;
    for (const token of small) {
      const hit = large.find((other) => other === token
        || (token.length >= 4 && other.length >= 4 && withinOneEdit(token, other)));
      if (!hit) return false;
      if (hit.length >= 3) shared += 1;
    }
    return shared > 0;
  }

  /**
   * Folds the job list into one entry per person, newest activity first.
   *
   * Pass 1 joins on the phone number, which is the strong signal and needs no
   * help from the name. Pass 2 joins on the name, which is why a group can end
   * up holding two different numbers — that group is flagged `needsReview`
   * rather than quietly presented as fact.
   */
  function customerGroups(jobs = state.jobs) {
    const list = [...jobs];
    const parent = new Map(list.map((job) => [job.id, job.id]));
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      let walk = id;
      while (parent.get(walk) !== root) {
        const next = parent.get(walk);
        parent.set(walk, root);
        walk = next;
      }
      return root;
    };
    const union = (a, b) => {
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent.set(rootB, rootA);
    };

    // Pass 1 — same number, same person, whatever the name says.
    const byPhone = new Map();
    for (const job of list) {
      const key = phoneKey(job.customerPhone);
      if (!key) continue;
      if (byPhone.has(key)) union(byPhone.get(key), job.id);
      else byPhone.set(key, job.id);
    }

    // Pass 2 — similar name. Tens of jobs, so the pairwise sweep is free.
    //
    // ONE EXCEPTION, AND IT MATTERS. A job saved under a bare first name is a
    // bridge: "Josh" looks similar to every Josh on the books, and because
    // grouping is transitive, one such record would fold two unrelated
    // customers into a single card. So a single-token name has to be
    // corroborated by the car before it joins anything. That is what rescues
    // "Klaver" — one word, no number — onto the right 2008 Honda, while a
    // stray "Josh" on a different truck stays where it is.
    const tokens = new Map(list.map((job) => [job.id, nameTokens(job.customerName)]));
    const cars = new Map(list.map((job) => [job.id, vehicleKeys(job)]));
    for (let i = 0; i < list.length; i += 1) {
      for (let k = i + 1; k < list.length; k += 1) {
        const a = list[i].id;
        const b = list[k].id;
        if (find(a) === find(b)) continue;
        if (!namesLookAlike(tokens.get(a), tokens.get(b))) continue;
        const thin = tokens.get(a).length < 2 || tokens.get(b).length < 2;
        if (thin && !cars.get(a).some((key) => cars.get(b).includes(key))) continue;
        union(a, b);
      }
    }

    const groups = new Map();
    for (const job of list) {
      const root = find(job.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(job);
    }

    return [...groups.entries()]
      .map(([id, members]) => {
        const newestFirst = [...members].sort((a, b) =>
          String(b.createdAt).localeCompare(String(a.createdAt)));
        // The card needs one label. Fullest spelling first ("Mike Klaver" over
        // "Klaver"), then the spelling he used most often, then the earliest —
        // a typo is usually the one-off, and the one-off is usually the later
        // entry. It is only a label: every job below keeps the name it was
        // saved under, and any spelling that lost is listed as an alias, so
        // nothing rides on this tiebreak.
        const spellings = newestFirst
          .map((job) => String(job.customerName || "").trim())
          .filter(Boolean);
        const uses = spellings.reduce((tally, spelling) => {
          tally.set(spelling, (tally.get(spelling) || 0) + 1);
          return tally;
        }, new Map());
        const ranked = [...new Set(spellings)].sort((a, b) =>
          nameTokens(b).length - nameTokens(a).length
          || uses.get(b) - uses.get(a)
          || spellings.lastIndexOf(b) - spellings.lastIndexOf(a));
        const name = ranked[0] || "Name not recorded";
        const aliases = ranked.slice(1);
        // One entry per actual number. `4065550188` and `(406) 555-0188` are
        // the same phone typed twice, and printing both reads like a bug.
        // The better-punctuated spelling wins, because that is the one a thumb
        // can dial off the screen.
        const phones = [...newestFirst
          .map((job) => String(job.customerPhone || "").trim())
          .filter(Boolean)
          .reduce((best, spelling) => {
            const key = phoneKey(spelling) || spelling;
            const held = best.get(key);
            const formatting = (value) => value.replace(/\d/g, "").length;
            if (!held || formatting(spelling) > formatting(held)) best.set(key, spelling);
            return best;
          }, new Map())
          .values()];
        const vehicles = [...new Set(newestFirst.map((job) => vehicleName(job)).filter(Boolean))];
        const distinctNumbers = new Set(newestFirst.map((job) => phoneKey(job.customerPhone)).filter(Boolean));
        return {
          id,
          name,
          aliases,
          phones,
          vehicles,
          jobs: newestFirst,
          // Only a name-based join can land two numbers in one group, so this
          // is exactly the "same name, different person?" case — his to call.
          needsReview: distinctNumbers.size > 1
        };
      })
      .sort((a, b) => String(b.jobs[0].createdAt).localeCompare(String(a.jobs[0].createdAt)));
  }

  function renderBoardModes() {
    const mode = state.boardMode === "customer" || state.boardMode === "appointments" ? state.boardMode : "jobs";
    for (const [id, key] of [["boardModeJobs", "jobs"], ["boardModeCustomers", "customer"], ["boardModeAppointments", "appointments"]]) {
      const button = $(id);
      if (!button) continue;
      button.classList.toggle("is-active", mode === key);
      button.setAttribute("aria-pressed", String(mode === key));
    }
  }

  // ------------------------------------------ 1 clients & vehicles, 3 appointments
  //
  // Home is three numbered tabs: 1 Clients & vehicles, 2 Job cards and
  // 3 Appointments. A client opens to their profile (vehicles, estimates,
  // invoices); a vehicle opens to its own page (VIN, history, reminders).
  // Everything is grouped from the jobs themselves, so there is no second
  // customer list to keep in step with the ledger.

  let openClientId = "";
  let openVehicleKey = "";
  let clientTab = "vehicles";
  let vehicleTab = "history";
  // Where he was in the list when he opened a client: "All clients" goes
  // back there, on that client's row, as Back does on the job cards.
  let clientReturn = null;
  const squashKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  /** One entry per actual vehicle: jobs that share a VIN, a plate or a year/make/model. */
  function clientVehicles(jobs) {
    const parent = new Map(jobs.map((job) => [job.id, job.id]));
    const find = (id) => {
      while (parent.get(id) !== id) id = parent.get(id);
      return id;
    };
    const seen = new Map();
    for (const job of jobs) {
      const car = squashKey(`${job.vehicleYear}${job.vehicleMake}${job.vehicleModel}`);
      const keys = [
        squashKey(job.vehicleVin).length >= 11 ? `vin:${squashKey(job.vehicleVin)}` : "",
        squashKey(job.vehiclePlate).length >= 3 ? `plate:${squashKey(job.vehiclePlate)}` : "",
        car ? `car:${car}` : ""
      ].filter(Boolean);
      for (const key of keys) {
        if (!seen.has(key)) {
          seen.set(key, job.id);
          continue;
        }
        const rootA = find(seen.get(key));
        const rootB = find(job.id);
        if (rootA !== rootB) parent.set(rootB, rootA);
      }
    }
    const groups = new Map();
    for (const job of jobs) {
      const root = find(job.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(job);
    }
    return [...groups.entries()].map(([key, members]) => {
      const newest = [...members].sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
      const pick = (field) => newest.map((job) => String(job[field] || "").trim()).find(Boolean) || "";
      return {
        key,
        jobs: newest,
        name: [pick("vehicleYear"), pick("vehicleMake"), pick("vehicleModel")].filter(Boolean).join(" ") || "Vehicle not recorded",
        plate: pick("vehiclePlate"),
        vin: pick("vehicleVin"),
        odometer: pick("vehicleOdometer"),
        unit: pick("vehicleUnit")
      };
    });
  }

  function clientMoney(jobs) {
    let invoiced = 0;
    let owed = 0;
    for (const job of jobs) {
      if (job.status !== "invoiced" || !job.invoice) continue;
      invoiced += Number(job.invoice.totalCents || 0);
      owed += EXTRAS ? (EXTRAS.invoiceBalance(job)?.balanceCents || 0) : Number(job.invoice.balanceDueCents ?? job.invoice.totalCents ?? 0);
    }
    return { invoiced, owed, paid: Math.max(0, invoiced - owed) };
  }

  function initials(name) {
    const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts.at(-1)[0] : "")).toUpperCase();
  }

  const isEstimateJob = (job) => (job.estimate?.lines || []).length > 0 && docMode(job) === "estimate";
  const isInvoiceJob = (job) => job.status === "invoiced" && job.invoice;

  /** A tappable line in a client's or a vehicle's lists. */
  function docRow(job, kind) {
    const estimate = job.estimate;
    const right = kind === "estimate"
      ? `${escapeHtml({ draft: "Draft", sent: "Sent", responded: "Answered" }[estimate?.status] || "Draft")} · ${money(estimateTotals(estimate || {}).all.total)}`
      : kind === "invoice"
        ? (() => {
          const owed = EXTRAS ? (EXTRAS.invoiceBalance(job)?.balanceCents || 0) : Number(job.invoice.balanceDueCents ?? job.invoice.totalCents ?? 0);
          return `${money(job.invoice.totalCents)} · ${owed > 0 ? `${money(owed)} owed` : "Paid"}`;
        })()
        : `${escapeHtml(STATUS_COPY[job.status] || job.status)}${job.vehicleOdometer ? ` · ${escapeHtml(job.vehicleOdometer)} mi` : ""}`;
    const title = kind === "invoice" ? (job.invoice.invoiceNumber || job.id) : kind === "estimate" ? `Estimate · ${job.id}` : calendarDate(job.createdAt);
    return `
      <button class="client-doc-row" type="button" data-job-id="${escapeHtml(job.id)}">
        <span><strong>${escapeHtml(title)}</strong>
          <small>${escapeHtml(String(job.agreedWork || vehicleName(job) || "").split("\n")[0].slice(0, 80))}</small></span>
        <span class="client-doc-right">${right}</span>
      </button>`;
  }

  function subTabs(attr, active, tabs) {
    return `<div class="client-tabs" role="group">${tabs.map(([key, label, count]) => `
      <button type="button" class="client-tab${active === key ? " is-active" : ""}" ${attr}="${key}" aria-pressed="${active === key}">${escapeHtml(label)}${count != null ? ` <b>${count}</b>` : ""}</button>`).join("")}</div>`;
  }

  function vehiclePage(group, vehicle) {
    const estimates = vehicle.jobs.filter(isEstimateJob);
    const invoices = vehicle.jobs.filter(isInvoiceJob);
    const reminders = EXTRAS ? EXTRAS.remindersDue(vehicle.jobs, Date.now(), 3650) : [];
    const tab = ["owner", "estimates", "invoices", "history", "reminders"].includes(vehicleTab) ? vehicleTab : "history";
    const list = (rows, empty) => rows.length ? `<div class="client-docs">${rows.join("")}</div>` : `<p class="history-empty">${empty}</p>`;
    const panels = {
      owner: `<div class="detail-readout">
          <div class="readout-row"><span class="detail-label">Owner</span><strong>${escapeHtml(group.name)}</strong></div>
          <div class="readout-row"><span class="detail-label">Phone</span><strong>${group.phones.length ? group.phones.map(escapeHtml).join(" · ") : "Not entered"}</strong></div>
        </div>`,
      estimates: list(estimates.map((job) => docRow(job, "estimate")), "No open estimates for this vehicle."),
      invoices: list(invoices.map((job) => docRow(job, "invoice")), "No invoices for this vehicle yet."),
      history: list(vehicle.jobs.map((job) => docRow(job, "history")), "No visits yet."),
      reminders: reminders.length ? `<ul class="vehicle-reminders">${reminders.map((r) => `<li class="${r.overdue ? "is-overdue" : ""}"><strong>${escapeHtml(r.label)}</strong>
          <span>${[r.dueDate ? escapeHtml(r.dueDate) : "", r.dueMiles ? `${Number(r.dueMiles).toLocaleString("en-US")} mi` : ""].filter(Boolean).join(" · ") || "No date set"}</span></li>`).join("")}</ul>`
        : `<p class="history-empty">No service reminders. Add one on the vehicle's last invoice.</p>`
    };
    return `
      <div class="vehicle-page">
        <button class="back-button" type="button" data-vehicle-back>← ${escapeHtml(group.name)}</button>
        <h4 class="vehicle-page-title">${escapeHtml(vehicle.name)}</h4>
        <div class="detail-readout vehicle-info">
          <div class="readout-row"><span class="detail-label">Plate</span><strong>${escapeHtml(vehicle.plate || "(no plate)")}</strong></div>
          <div class="readout-row"><span class="detail-label">VIN</span><strong class="vin-text">${escapeHtml(vehicle.vin || "Not entered")}</strong>
            ${vehicle.vin ? `<button class="button button-quiet button-compact" type="button" data-copy-vin="${escapeHtml(vehicle.vin)}">Copy</button>` : ""}</div>
          <div class="readout-row"><span class="detail-label">Last mileage</span><strong>${escapeHtml(vehicle.odometer || "Not entered")}</strong></div>
          ${vehicle.unit ? `<div class="readout-row"><span class="detail-label">Unit #</span><strong>${escapeHtml(vehicle.unit)}</strong></div>` : ""}
        </div>
        <div class="save-row"><button class="button button-gold" type="button" data-client-newjob="${escapeHtml(group.id)}" data-vehicle="${escapeHtml(vehicle.key)}">+ New job for this vehicle</button></div>
        ${subTabs("data-vehicle-tab", tab, [["owner", "Owner"], ["estimates", "Estimates", estimates.length], ["invoices", "Invoices", invoices.length], ["history", "History", vehicle.jobs.length], ["reminders", "Reminders", reminders.length]])}
        <div class="client-tab-panel">${panels[tab]}</div>
      </div>`;
  }

  function clientProfile(group) {
    const vehicles = clientVehicles(group.jobs);
    const estimates = group.jobs.filter(isEstimateJob);
    const invoices = group.jobs.filter(isInvoiceJob);
    const totals = clientMoney(group.jobs);
    const tab = ["vehicles", "estimates", "invoices", "jobs"].includes(clientTab) ? clientTab : "vehicles";
    const list = (rows, empty) => rows.length ? `<div class="client-docs">${rows.join("")}</div>` : `<p class="history-empty">${empty}</p>`;
    const jobs = group.jobs.map((job) => `
        <button class="customer-job" type="button" data-job-id="${escapeHtml(job.id)}" data-status="${escapeHtml(job.status)}">
          <span class="customer-job-id">${escapeHtml(job.id)}</span>
          <span class="customer-job-car">${escapeHtml(vehicleName(job) || "Vehicle not named")}</span>
          <span class="status-pill ${escapeHtml(job.status)}">${escapeHtml(STATUS_COPY[job.status] || job.status)}</span>
          <span class="customer-job-time">${duration(billableSeconds(job))}</span>
        </button>`).join("");
    const panels = {
      vehicles: vehicles.map((vehicle) => `
        <button class="client-vehicle" type="button" data-vehicle-open="${escapeHtml(vehicle.key)}">
          <strong>${escapeHtml(vehicle.name)}</strong>
          <small>${escapeHtml(vehicle.plate || "(no plate)")}${vehicle.vin ? ` · VIN ${escapeHtml(vehicle.vin)}` : ""}${vehicle.odometer ? ` · ${escapeHtml(vehicle.odometer)} mi` : ""}</small>
        </button>`).join(""),
      estimates: list(estimates.map((job) => docRow(job, "estimate")), "No open estimates."),
      invoices: list(invoices.map((job) => docRow(job, "invoice")), "No invoices yet."),
      jobs: ""
    };
    const newest = group.jobs[0];
    return `
        <header class="customer-card-head">
          <h3>${escapeHtml(group.name)}</h3>
          <span class="customer-count">${group.jobs.length} ${group.jobs.length === 1 ? "job" : "jobs"}</span>
        </header>
        ${group.aliases.length ? `<p class="customer-aliases">Also entered as ${group.aliases.map(escapeHtml).join(" · ")}</p>` : ""}
        <p class="customer-phones">${group.phones.length ? group.phones.map(escapeHtml).join(" · ") : "No number on file"}</p>
        ${group.needsReview ? `<p class="customer-review">Two different numbers under this name. Check it is one person.</p>` : ""}
        <div class="client-actions">
          ${customerPortalLink(newest) ? `<button class="button button-quiet button-compact" type="button" data-client-portal="${escapeHtml(newest.id)}">Client portal link</button>` : ""}
          ${EXTRAS ? `<button type="button" class="button button-quiet button-compact" data-statement="${escapeHtml(group.id)}">Statement</button>` : ""}
          <button class="button button-gold button-compact" type="button" data-client-newjob="${escapeHtml(group.id)}">+ New job</button>
        </div>
        <div class="client-money">
          <span><strong>${money(totals.invoiced)}</strong> Invoiced</span>
          <span class="is-paid"><strong>${money(totals.paid)}</strong> Paid</span>
          <span><strong>${money(totals.owed)}</strong> Due</span>
        </div>
        ${subTabs("data-client-tab", tab, [["vehicles", "Vehicles", vehicles.length], ["estimates", "Estimates", estimates.length], ["invoices", "Invoices", invoices.length], ["jobs", "All jobs", group.jobs.length]])}
        <div class="client-tab-panel"${tab === "jobs" ? " hidden" : ""}>${panels[tab]}</div>
        <div class="customer-jobs"${tab === "jobs" ? "" : " hidden"}>${jobs}</div>`;
  }

  function renderCustomerBoard() {
    const grid = $("customerGrid");
    if (!grid) return;
    const groups = customerGroups(state.jobs.filter((job) => !job.archived));

    if (!groups.length) {
      grid.innerHTML = `
        <div class="empty-state">
          <strong>No clients yet.</strong>
          <p>Every work order you save files itself under the person who owns the car.</p>
        </div>`;
      return;
    }
    if (openClientId && !groups.some((group) => group.id === openClientId)) openClientId = "";
    const open = groups.find((group) => group.id === openClientId);
    const vehicle = open && openVehicleKey ? clientVehicles(open.jobs).find((item) => item.key === openVehicleKey) : null;
    if (!vehicle) openVehicleKey = "";

    const top = open
      ? `<button class="back-button" type="button" data-client-back>← All clients</button>`
      : `<div class="client-search"><input id="clientSearch" type="search" placeholder="Search name, phone, plate or VIN" autocomplete="off" aria-label="Search clients"></div>
        ${EXTRAS ? `<div class="customer-export"><button class="button button-quiet" type="button" id="exportCustomersButton">Download client list (CSV)</button></div>` : ""}`;
    grid.innerHTML = top + groups.map((group) => {
      const money_ = clientMoney(group.jobs);
      const cars = clientVehicles(group.jobs);
      const search = [group.name, ...group.aliases, ...group.phones, ...group.phones.map(phoneKey),
        ...cars.flatMap((car) => [car.name, car.plate, car.vin])].join(" ").toLowerCase();
      const isOpen = group.id === openClientId;
      return `
        <article class="customer-card${isOpen ? " is-open" : ""}" data-customer-id="${escapeHtml(group.id)}" data-search="${escapeHtml(search)}"${open && !isOpen ? " hidden" : ""}>
          <button class="client-row" type="button" data-client-open="${escapeHtml(group.id)}" aria-expanded="${isOpen}"${isOpen ? " hidden" : ""}>
            <span class="client-avatar" aria-hidden="true">${escapeHtml(initials(group.name))}</span>
            <span class="client-row-text"><strong>${escapeHtml(group.name)}</strong><small>${escapeHtml(group.phones[0] || "No number on file")}</small></span>
            <span class="client-row-meta">${cars.length} vehicle${cars.length === 1 ? "" : "s"}${money_.owed ? `<br><b>${money(money_.owed)} due</b>` : ""}</span>
          </button>
          <div class="client-profile"${isOpen ? "" : " hidden"}>
            ${isOpen && vehicle ? vehiclePage(group, vehicle) : clientProfile(group)}
          </div>
        </article>`;
    }).join("");

    const searchBox = $("clientSearch");
    if (searchBox) {
      searchBox.value = state.clientSearch || "";
      const filter = () => {
        state.clientSearch = searchBox.value;
        const query = squashKey(searchBox.value) ? searchBox.value.trim().toLowerCase() : "";
        const digits = searchBox.value.replace(/\D/g, "");
        for (const card of grid.querySelectorAll(".customer-card")) {
          const text = card.dataset.search || "";
          card.hidden = Boolean(query) && !text.includes(query) && !(digits.length >= 3 && text.includes(digits));
        }
      };
      searchBox.addEventListener("input", filter);
      filter();
    }

    // Bound once per render, on the container: re-binding per button after
    // an innerHTML swap is how a tap ends up firing twice.
    grid.onclick = (event) => {
      const target = event.target;
      const statementButton = target.closest("[data-statement]");
      if (statementButton) {
        const group = groups.find((item) => item.id === statementButton.dataset.statement);
        if (!group) return;
        const shop = window.renderInvoiceShop ? window.renderInvoiceShop() : { name: BRAND.name, accent: BRAND.invoiceAccent };
        const html = EXTRAS.statementHtml(group.name, group.jobs.map((ref) => findJob(ref.id) || ref), shop);
        const safe = String(group.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "customer";
        downloadBlob(new Blob([html], { type: "text/html" }), `statement-${safe}.html`);
        return;
      }
      if (target.closest("#exportCustomersButton")) {
        const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]));
        const csv = EXTRAS.customersCsv(groups, byId);
        downloadBlob(new Blob([csv], { type: "text/csv" }), `${BRAND.backupFilename.replace(/-backup$/, "")}-customers.csv`);
        return;
      }
      const openButton = target.closest("[data-client-open]");
      if (openButton) {
        clientReturn = { id: openButton.dataset.clientOpen, y: window.scrollY || 0 };
        openClientId = openButton.dataset.clientOpen;
        openVehicleKey = "";
        clientTab = "vehicles";
        renderCustomerBoard();
        window.scrollTo?.({ top: grid.getBoundingClientRect?.().top + window.scrollY - topbarHeight() - 70 || 0 });
        return;
      }
      if (target.closest("[data-client-back]")) {
        const back = clientReturn;
        clientReturn = null;
        openClientId = "";
        openVehicleKey = "";
        renderCustomerBoard();
        if (back) {
          [...grid.querySelectorAll("[data-client-open]")].find((el) => el.dataset.clientOpen === back.id)
            ?.focus?.({ preventScroll: true });
          window.scrollTo?.({ top: back.y, behavior: "instant" });
        }
        return;
      }
      const tabButton = target.closest("[data-client-tab]");
      if (tabButton) {
        clientTab = tabButton.dataset.clientTab;
        renderCustomerBoard();
        return;
      }
      const vehicleButton = target.closest("[data-vehicle-open]");
      if (vehicleButton) {
        openVehicleKey = vehicleButton.dataset.vehicleOpen;
        vehicleTab = "history";
        renderCustomerBoard();
        return;
      }
      if (target.closest("[data-vehicle-back]")) {
        openVehicleKey = "";
        renderCustomerBoard();
        return;
      }
      const vehicleTabButton = target.closest("[data-vehicle-tab]");
      if (vehicleTabButton) {
        vehicleTab = vehicleTabButton.dataset.vehicleTab;
        renderCustomerBoard();
        return;
      }
      const copyVin = target.closest("[data-copy-vin]");
      if (copyVin) {
        navigator.clipboard?.writeText(copyVin.dataset.copyVin).then(() => notify("VIN copied."), () => notify(copyVin.dataset.copyVin));
        return;
      }
      const portal = target.closest("[data-client-portal]");
      if (portal) {
        const job = findJob(portal.dataset.clientPortal);
        const link = job && customerPortalLink(job);
        if (!link) return;
        if (navigator.share) navigator.share({ title: "Your invoices", text: link }).catch(() => {});
        else navigator.clipboard?.writeText(link).then(() => notify("Client portal link copied."), () => notify(link));
        return;
      }
      const newJob = target.closest("[data-client-newjob]");
      if (newJob) {
        const group = groups.find((item) => item.id === newJob.dataset.clientNewjob);
        if (!group) return;
        const cars = clientVehicles(group.jobs);
        const car = newJob.dataset.vehicle ? cars.find((item) => item.key === newJob.dataset.vehicle) : cars.length === 1 ? cars[0] : null;
        void openNewJobFor(group, car);
        return;
      }
      const button = target.closest("[data-job-id]");
      if (!button) return;
      openJob(button.dataset.jobId);
    };
  }

  /** New job with the client (and the car, when there is one) already picked. */
  async function openNewJobFor(group, car) {
    await openNewJob();
    if (!jobDialog.open) return;
    if (loadJobDraft()) {
      notify("Finish or cancel the job draft you already started first.");
      return;
    }
    const newest = group.jobs[0] || {};
    const fill = {
      customerName: group.name, customerPhone: group.phones[0] || "", customerEmail: newest.customerEmail || "",
      vehicleYear: car ? car.jobs[0].vehicleYear || "" : "", vehicleMake: car ? car.jobs[0].vehicleMake || "" : "",
      vehicleModel: car ? car.jobs[0].vehicleModel || "" : "", vehiclePlate: car?.plate || "", vehicleVin: car?.vin || ""
    };
    for (const [name, value] of Object.entries(fill)) setField(jobForm, name, value);
    if (car) {
      showPickedCar(fill);
      jobForm.querySelector('[name="vehicleOdometer"]')?.focus?.();
    } else {
      showCarFields();
      jobForm.querySelector('[name="vehicleYear"]')?.focus?.();
    }
  }

  function renderAppointments() {
    const grid = $("appointmentsGrid");
    if (!grid) return;
    const today = new Date().toISOString().slice(0, 10);
    const requests = state.jobs
      .filter((job) => !job.archived && job.requestedDay && job.status === "draft" && String(job.requestedDay) >= today)
      .sort((a, b) => String(a.requestedDay).localeCompare(String(b.requestedDay)));
    const dayLabel = (day) => {
      const date = new Date(`${day}T12:00:00`);
      return Number.isFinite(date.getTime()) ? date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : day;
    };
    const reminders = EXTRAS ? EXTRAS.boardRemindersPanel(state.jobs) : "";
    grid.innerHTML = `
      <section class="content-card appointments-card">
        <div class="card-heading">
          <div>
            <p class="eyebrow">Your calendar</p>
            <h2>Appointments</h2>
            <p>Check a day before you promise it. Your Google Calendar opens in its own app or tab.</p>
          </div>
          <div class="card-cta"><a class="button button-dark" href="https://calendar.google.com/calendar/r" target="_blank" rel="noopener">Open Google Calendar</a></div>
        </div>
        <h3 class="appointments-sub">Requested on your website</h3>
        ${requests.length ? `<div class="client-docs">${requests.map((job) => `
          <button class="client-doc-row" type="button" data-job-id="${escapeHtml(job.id)}">
            <span><strong>${escapeHtml(dayLabel(job.requestedDay))} · ${escapeHtml(job.customerName || "Customer")}</strong>
              <small>${escapeHtml(vehicleName(job) || "Vehicle not given")}</small></span>
            <span class="client-doc-right">Confirm</span>
          </button>`).join("")}</div>`
          : `<p class="history-empty">No website requests waiting.</p>`}
        ${reminders ? `<div class="appointments-reminders">${reminders}</div>` : ""}
        <p class="time-edit-note">Showing your Google Calendar's own appointments on this tab takes a one-time Google sign-in. That is the next step.</p>
      </section>`;
    grid.onclick = (event) => {
      const button = event.target.closest("[data-job-id]");
      if (button) openJob(button.dataset.jobId);
    };
  }

  function renderBoard() {
    saveState();
    renderBoardModes();
    const byCustomer = state.boardMode === "customer";
    const byDay = state.boardMode === "appointments";
    const jobGrid = $("jobGrid");
    const customerGrid = $("customerGrid");
    const appointmentsGrid = $("appointmentsGrid");
    if (jobGrid) jobGrid.classList.toggle("hidden", byCustomer || byDay);
    if (customerGrid) customerGrid.classList.toggle("hidden", !byCustomer);
    if (appointmentsGrid) appointmentsGrid.classList.toggle("hidden", !byDay);
    const archiveToggleHost = document.querySelector(".job-archive-toggle");
    if (archiveToggleHost) archiveToggleHost.classList.toggle("hidden", byCustomer || byDay);
    if (byCustomer) {
      renderCustomerBoard();
      return;
    }
    if (byDay) {
      renderAppointments();
      return;
    }
    const showArchived = Boolean(state.showArchivedJobs);
    const allJobs = [...state.jobs].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const archivedCount = allJobs.filter((job) => job.archived).length;
    const billingFilter = EXTRAS && !showArchived ? (state.billingFilter || "all") : "all";
    const jobs = allJobs
      .filter((job) => (showArchived ? job.archived : !job.archived))
      .filter((job) => !EXTRAS || EXTRAS.matchesFilter(job, billingFilter));

    if (!allJobs.length) {
      // Nothing on this phone yet (a new phone, or Safari cleared its storage)
      // and the cloud has not answered: his jobs may be on their way, so never
      // tell him there are none before the cloud has said so.
      const waiting = !firstSyncDone && navigator.onLine;
      $("jobGrid").innerHTML = waiting ? `
        <div class="empty-state">
          <strong>Getting your jobs from the cloud…</strong>
          <p>They show up here as soon as the signal brings them. You can start a new job now.</p>
          <button class="button button-dark" id="emptyNewJob" type="button">New job</button>
        </div>` : `
        <div class="empty-state">
          <strong>No work orders yet.</strong>
          <p>Create the first job when you arrive. The timer, receipts, notes, and final invoice will stay together.</p>
          <button class="button button-dark" id="emptyNewJob" type="button">Create first job</button>
        </div>`;
      $("emptyNewJob").addEventListener("click", openNewJob);
      return;
    }

    const emptyCopy = billingFilter !== "all"
      ? `<div class="empty-state"><strong>No jobs in this filter.</strong><p>Tap All to see every job.</p></div>`
      : showArchived
      ? `<div class="empty-state"><strong>No archived jobs.</strong><p>Swipe left on a job to archive one that was started by mistake.</p></div>`
      : `<div class="empty-state"><strong>No active jobs.</strong><p>Create a work order, or show archived jobs below.</p><button class="button button-dark" id="emptyNewJob" type="button">Create job</button></div>`;

    const listMarkup = jobs.length
      ? jobs
          .map((job) => {
            const statusLabel = job.archived
              ? "Archived"
              : STATUS_COPY[job.status] || job.status;
            const restoreButton = job.archived
              ? `<button class="job-swipe-action restore" type="button" data-restore-job="${escapeHtml(job.id)}">Restore</button>`
              : `<button class="job-swipe-action archive" type="button" data-archive-job="${escapeHtml(job.id)}">Archive</button>`;
            return `
      <div class="job-swipe" data-job-id="${escapeHtml(job.id)}">
        <div class="job-swipe-actions" aria-hidden="true">
          ${restoreButton}
          <button class="job-swipe-action delete" type="button" data-delete-job="${escapeHtml(job.id)}">Delete</button>
        </div>
        <button class="job-card job-swipe-front" type="button" data-status="${escapeHtml(job.archived ? "archived" : job.status)}">
          <span class="job-card-top">
            <span class="job-id">${escapeHtml(job.id)}</span>
            <span class="status-pill ${escapeHtml(job.archived ? "archived" : job.status)}">${escapeHtml(statusLabel)}</span>
            ${job.archived ? "" : extra("billingPill", job)}
          </span>
          <h3>${escapeHtml(vehicleName(job) || "Vehicle not named")}</h3>
          <p class="customer">${escapeHtml(job.customerName)}</p>
          <span class="card-stats">
            <span><span>Work</span><strong>${duration(billableSeconds(job))}</strong></span>
            <span><span>Receipts</span><strong>${job.receipts.length}</strong></span>
            <span><span>Materials</span><strong>${job.materials.length}</strong></span>
          </span>
        </button>
      </div>`;
          })
          .join("")
      : emptyCopy;

    const archivedToggle =
      archivedCount > 0
        ? `<div class="job-archive-toggle">
            <button class="button button-quiet" id="toggleArchivedJobs" type="button">
              ${showArchived ? "Hide archived jobs" : `Show archived (${archivedCount})`}
            </button>
          </div>`
        : "";

    const extrasTop = EXTRAS && !showArchived
      ? `${EXTRAS.boardRemindersPanel(allJobs)}${EXTRAS.billingFilterChips(billingFilter)}`
      : "";
    $("jobGrid").innerHTML = `${extrasTop}${listMarkup}${archivedToggle}`;

    document.querySelectorAll("#jobGrid [data-billing-filter]").forEach((button) => {
      button.addEventListener("click", () => {
        state.billingFilter = button.dataset.billingFilter;
        renderBoard();
        $("jobGrid").querySelector('[data-billing-filter][aria-pressed="true"]')?.focus?.({preventScroll:true});
      });
    });
    document.querySelectorAll("#jobGrid .reminder-chip[data-job-id]").forEach((button) => {
      button.addEventListener("click", () => openJob(button.dataset.jobId));
    });

    const emptyNew = $("emptyNewJob");
    if (emptyNew) emptyNew.addEventListener("click", openNewJob);

    const toggle = $("toggleArchivedJobs");
    if (toggle) {
      toggle.addEventListener("click", () => {
        state.showArchivedJobs = !state.showArchivedJobs;
        renderBoard();
        $("toggleArchivedJobs")?.focus?.({preventScroll:true});
      });
    }

    document.querySelectorAll(".job-swipe").forEach((row) => bindJobSwipe(row));

    document.querySelectorAll("[data-archive-job]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        archiveJob(button.dataset.archiveJob);
        closeOpenSwipes();
        renderBoard();
      });
    });

    document.querySelectorAll("[data-restore-job]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        unarchiveJob(button.dataset.restoreJob);
        closeOpenSwipes();
        renderBoard();
      });
    });

    document.querySelectorAll("[data-delete-job]").forEach((button) => {
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const id = button.dataset.deleteJob;
        const job = findJob(id);
        const label = job ? vehicleName(job) || job.id : id;
        if (!window.confirm(`Delete ${label}? This cannot be undone.`)) return;
        await deleteJobEverywhere(id);
        closeOpenSwipes();
        renderBoard();
      });
    });
  }

  async function openJob(id) {
    const job = findJob(id);
    if (!job) {
      showBoard();
      return;
    }
    if (!selectedJobId) {
      boardReturn = {
        id, y: window.scrollY,
        selector: state.boardMode === "customer" ? "#customerGrid button[data-job-id]"
          : document.activeElement?.matches(".reminder-chip") ? ".reminder-chip" : ".job-swipe-front"
      };
    } else if (selectedJobId !== id) leaveWorkOrder();
    if (selectedJobId !== id) timeSheetDrafts = workOrderDrafts.get(id)?.rows || [];
    selectedJobId = id;
    window.location.hash = `job/${encodeURIComponent(id)}`;
    boardView.classList.add("hidden");
    jobView.classList.remove("hidden");
    await renderJob();
    if (selectedJobId === id) window.scrollTo({ top: 0, behavior: "instant" });
  }

  // Two states, nothing else: on the clock or off it. Clocking out stops
  // billable time and leaves the job open — finishing the job is the separate
  // Finish invoice button further down the page.
  function timerControls(job) {
    if (job.status === "draft" || job.status === "clocked_out") {
      return `<button class="button button-green" data-timer-action="clock_in" type="button">Clock in</button>`;
    }
    if (job.status === "in_progress") {
      return `<button class="button button-dark" data-timer-action="clock_out" type="button">Clock out</button>`;
    }
    return `<button class="button button-quiet" type="button" disabled>${job.status === "invoiced" ? "Invoice filed" : "Finished job"}</button>`;
  }

  function materialsMarkup(job, locked) {
    const items = Array.isArray(job.materials) ? job.materials : [];
    if (locked) {
      if (!items.length) return `<p class="materials-empty">No approved materials were entered for this job.</p>`;
      return `<ul class="materials-list">${items.map((item) => `<li>${escapeHtml(item.description || "")}</li>`).join("")}</ul>`;
    }

    const rows = items.length ? items : [{ id: uid(), description: "" }];
    return `
      <div id="jobMaterialRows">
        ${rows.map((item) => `
          <div class="material-row" data-material-id="${escapeHtml(item.id || uid())}">
            <label class="field">
              <span>Material</span>
              <input name="jobMaterialDescription" autocomplete="off" value="${escapeHtml(item.description || "")}" placeholder="Alternator">
            </label>
            <button class="icon-button" type="button" data-remove-material aria-label="Remove material">×</button>
          </div>`).join("")}
      </div>
      <div class="save-row materials-actions">
        <button class="button button-quiet" id="addJobMaterialButton" type="button">+ Add material</button>
        <button class="button button-quiet" id="saveMaterialsButton" type="button">Save materials</button>
      </div>
      <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>`;
  }

  function invoiceMarkup(job) {
    if (!job.invoice) return "";
    return `
      <article class="content-card invoice-card">
        <div class="card-heading">
          <div>
            <p class="eyebrow">Filed invoice</p>
            <h2>${escapeHtml(job.invoice.invoiceNumber)}</h2>
            <p>${calendarDate(job.invoice.createdAt)} · ${escapeHtml(job.customerEmail || "Recipient email not entered")}</p>
          </div>
          ${extra("billingPill", job) || `<span class="status-pill invoiced">Ready</span>`}
        </div>
        <div class="invoice-meta">
          <span>Labor · ${money(job.invoice.laborCents)}</span>
          <span>Parts · ${money(job.invoice.materialsCents)}</span>
          ${job.invoice.quotedCents ? `<span>Quoted parts &amp; fees · ${money(job.invoice.quotedCents)}</span>` : ""}
          ${job.invoice.shopSuppliesCents ? `<span>Supplies · ${money(job.invoice.shopSuppliesCents)}</span>` : ""}
          ${job.invoice.discountCents ? `<span>Discount · −${money(job.invoice.discountCents)}</span>` : ""}
          ${job.invoice.taxCents ? `<span>Tax · ${money(job.invoice.taxCents)}</span>` : ""}
          <span>${job.receipts.length} receipt${job.receipts.length === 1 ? "" : "s"} filed</span>
        </div>
        <div class="invoice-total"><span>Total</span><strong>${money(job.invoice.totalCents)}</strong></div>
        ${job.invoice.depositCents ? `<div class="invoice-total"><span>Balance due</span><strong>${money(job.invoice.balanceDueCents)}</strong></div>` : ""}
        <div class="invoice-actions">
          <button class="button button-dark" id="shareInvoiceButton" type="button">Share invoice</button>
          <button class="button button-quiet" id="downloadInvoiceButton" type="button">Download</button>
          <button class="button button-gold" id="emailInvoiceButton" type="button">Prepare email</button>
        </div>
        <button class="button button-quiet stripe-link-button" id="stripeLinkButton" type="button">or send Stripe link</button>
        ${job.paymentLink ? `<p class="stripe-link-note">Card link sent ${calendarDate(job.paymentLink.sentAt)} · ${money(job.paymentLink.totalCents)} with ${money(job.paymentLink.feeCents)} card fee</p>` : ""}
        ${customerPortalLink(job) ? `
          <div class="customer-link-row">
            <span class="detail-label">Customer's invoice link — send this</span>
            <code class="customer-link-url">${escapeHtml(customerPortalLink(job))}</code>
            <button class="button button-quiet button-compact" id="copyCustomerLinkButton" type="button" data-link="${escapeHtml(customerPortalLink(job))}">Copy link</button>
            ${EXTRAS ? `<a class="button button-gold button-compact" id="textInvoiceLink" href="${escapeHtml(EXTRAS.smsHref(job.customerPhone, EXTRAS.invoiceTextBody(job, BRAND.name, customerPortalLink(job))))}">Text it to ${escapeHtml(String(job.customerName || "the customer").trim().split(/\s+/)[0])}</a>` : ""}
          </div>` : ""}
        <button class="button button-quiet unsubmit-button" data-unsubmit-invoice type="button">Unsubmit invoice</button>
      </article>`;
  }

  function receiptSuggestLabel(receipt) {
    const suggested = Number(receipt.suggestedAmountCents || 0);
    if (!suggested) return "";
    return `<span class="receipt-suggested">Suggested ${money(suggested)}</span>`;
  }

  async function receiptMarkup(job) {
    revokeObjectUrls();
    if (!job.receipts.length) return `<p class="receipt-empty">No receipts filed yet.</p>`;
    const locked = job.status === "invoiced";
    const rows = await Promise.all(job.receipts.map(async (receipt) => {
      const stored = await getReceiptForJob(job.id, receipt.id);
      let image = `<span class="receipt-thumb">▧</span>`;
      if (stored?.blob) {
        const url = URL.createObjectURL(stored.blob);
        activeObjectUrls.push(url);
        image = `<span class="receipt-thumb"><img src="${escapeHtml(url)}" alt=""></span>`;
      }
      const effective = receiptEffectiveCents(receipt);
      const adjustAbs = Math.max(0, Number(receipt.adjustCents || 0));
      const adjustSign = Number(receipt.adjustSign) < 0 ? -1 : 1;
      return `
        <article class="filed-receipt-card folder-receipt-card" data-folder-receipt="${escapeHtml(receipt.id)}">
          <button type="button" class="filed-receipt-photo" data-receipt-id="${escapeHtml(receipt.id)}">${image}</button>
          <div class="filed-receipt-body">
            <label class="field">
              <span>${requiredStar("Vendor")}</span>
              <input data-folder-vendor="${escapeHtml(receipt.id)}" value="${escapeHtml(receipt.vendor || "")}" placeholder="Auto Zone" ${locked ? "disabled" : ""}>
            </label>
            <label class="field">
              <span>${requiredStar("Receipt parts")}</span>
              <input data-folder-parts="${escapeHtml(receipt.id)}" value="${escapeHtml(receipt.receiptParts || receipt.orderId || "")}" placeholder="Receipt parts" ${locked ? "disabled" : ""}>
            </label>
            <label class="field">
              <span>${requiredStar("Receipt amount")}</span>
              <span class="money-input"><b>$</b><input data-folder-amount="${escapeHtml(receipt.id)}" inputmode="decimal" value="${Number(receipt.amountCents || 0) ? (Math.abs(Number(receipt.amountCents)) / 100).toFixed(2) : ""}" placeholder="0.00" ${locked ? "disabled" : ""}></span>
            </label>
            ${locked ? "" : `
              <label class="field">
                <span>Adjust amount</span>
                <span class="money-input draft-amount-input">
                  <b>$</b>
                  <input data-folder-adjust="${escapeHtml(receipt.id)}" inputmode="decimal" value="${adjustAbs ? (adjustAbs / 100).toFixed(2) : ""}" placeholder="0.00">
                  <button type="button" class="amount-sign-toggle" data-folder-sign="${escapeHtml(receipt.id)}" aria-label="Toggle add or subtract">${adjustSign < 0 ? "−" : "+"}</button>
                </span>
              </label>`}
            <p class="adjust-note" data-folder-adjust-note="${escapeHtml(receipt.id)}">${escapeHtml(receiptAdjustmentNote(receipt))}</p>
            <div class="folder-receipt-subtotal">
              <span>Subtotal to that receipt</span>
              <strong data-folder-subtotal="${escapeHtml(receipt.id)}">${money(effective)}</strong>
            </div>
          </div>
        </article>`;
    }));
    return `${rows.join("")}
      <div class="receipt-total">
        <span>${job.receipts.length} receipt${job.receipts.length === 1 ? "" : "s"} added together</span>
        <strong data-folder-parts-total>${money(receiptTotal(job))}</strong>
      </div>`;
  }

  /**
   * Rows he has started but not saved yet. Held outside the job so a re-render
   * — a Done on the row above, the live timer, a sync landing — does not wipe a
   * half-typed row, and so nothing reaches the invoice until he taps Done.
   */
  let timeSheetDrafts = [];

  function newTimeSheetDraft() {
    const now = new Date();
    return { draftId: uid(), date: toDateInputValue(now.toISOString()), start: "", end: "" };
  }

  /**
   * Copies what is currently typed in the draft rows back into timeSheetDrafts.
   * Called before anything re-renders, so a second half-filled row survives a
   * Done on the first one.
   */
  function readTimeSheetDrafts() {
    document.querySelectorAll("[data-draft-id]").forEach((row) => {
      const draft = timeSheetDrafts.find((item) => item.draftId === row.dataset.draftId);
      if (!draft) return;
      draft.date = row.querySelector("[data-session-date]")?.value || "";
      draft.start = row.querySelector("[data-session-start]")?.value || "";
      draft.end = row.querySelector("[data-session-end]")?.value || "";
    });
  }

  function sessionRowMarkup({ key, attr, date, start, end, running, length }) {
    return `
      <li class="session-row" ${attr}="${escapeHtml(key)}">
        <div class="session-fields">
          <label class="field">
            <span>Date</span>
            <input type="date" data-session-date value="${escapeHtml(date)}">
          </label>
          <label class="field">
            <span>Clock in</span>
            <input type="time" data-session-start value="${escapeHtml(start)}">
          </label>
          <label class="field">
            <span>Clock out</span>
            ${running
              ? `<input type="time" value="" disabled placeholder="Running">`
              : `<input type="time" data-session-end value="${escapeHtml(end)}">`}
          </label>
        </div>
        <div class="session-actions">
          <span class="session-length">${running ? "On the clock now" : escapeHtml(length)}</span>
          <button class="button button-quiet" type="button" data-session-done>Done</button>
          ${running
            ? ""
            : `<button class="icon-button" type="button" data-session-remove aria-label="Remove this worked time">×</button>`}
        </div>
      </li>`;
  }

  /**
   * The hand-written time sheet. He worked and never touched the clock, so each
   * span he actually worked is entered here: date, in, out, Done — as many as
   * he wants. What is saved here is billable time, exactly like a tapped span.
   */
  function timeSheetMarkup(job) {
    const sessions = workSessions(job);
    const rows = sessions.map((entry) => {
      const running = !entry.endedAt;
      const seconds = running
        ? 0
        : Math.max(0, Math.floor((Date.parse(entry.endedAt) - Date.parse(entry.startedAt)) / 1000));
      const span = hoursMinutes(seconds);
      return sessionRowMarkup({
        key: entry.id,
        attr: "data-entry-id",
        date: toDateInputValue(entry.startedAt),
        start: toTimeInputValue(entry.startedAt),
        end: toTimeInputValue(entry.endedAt),
        running,
        length: `${span.hours}h ${String(span.minutes).padStart(2, "0")}m`
      });
    });
    const drafts = timeSheetDrafts.map((draft) => sessionRowMarkup({
      key: draft.draftId,
      attr: "data-draft-id",
      date: draft.date,
      start: draft.start,
      end: draft.end,
      running: false,
      length: "Not saved yet"
    }));
    const all = [...rows, ...drafts];
    return `
      <div class="time-sheet" id="timeSheet">
        <div class="time-edit-heading">
          <span class="detail-label">Times you worked</span>
          <strong>${sessions.length} session${sessions.length === 1 ? "" : "s"}</strong>
        </div>
        <p class="time-edit-note">Worked without tapping the clock? Put the date and the hours in here. Each one you save is billable time on this invoice, same as a tapped clock-in.</p>
        ${all.length ? `<ol class="session-list">${all.join("")}</ol>` : `<p class="time-edit-note">No worked time recorded yet.</p>`}
        <div class="save-row time-edit-actions">
          <button class="button button-quiet" id="addWorkedTimeButton" type="button">+ Add a time you worked</button>
        </div>
      </div>`;
  }

  function clockHistoryMarkup(job) {
    const labels = {
      clock_in: "Clocked in",
      clock_out: "Clocked out",
      // Kept only so a job saved before breaks were removed still reads
      // correctly in its own history.
      break_start: "Clocked out",
      break_end: "Clocked in",
      finished: "Finished project",
      // Entered by hand, and labelled as such — the trail never claims a tap
      // that never happened.
      time_added: "Worked time added by hand",
      time_edited: "Worked time corrected by hand",
      time_removed: "Worked time removed by hand"
    };
    const events = [...(job.eventHistory || [])]
      .sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
    if (!events.length) return `<p class="history-empty">No clock events yet.</p>`;
    return `
      <ol class="clock-history">
        ${events.map((event) => `
          <li>
            <span class="history-dot" aria-hidden="true"></span>
            <span>
              <strong>${escapeHtml(labels[event.action] || event.action)}</strong>
              ${event.detail ? `<small>${escapeHtml(event.detail)}</small>` : ""}
              <small>${calendarDate(event.occurredAt)} · ${clockTime(event.occurredAt)}</small>
            </span>
          </li>`).join("")}
      </ol>`;
  }

  // Boxes on the work order that are not part of the job until he taps their
  // own button: a payment or a reminder being typed.
  const WORK_ORDER_FIELD_IDS = ["paymentAmountInput", "paymentNoteInput", "paymentMethodSelect", "paymentDateInput",
    "reminderLabelInput", "reminderDateInput", "reminderMilesInput"];

  function rememberWorkOrder(id) {
    readTimeSheetDrafts();
    const fields = {};
    for (const key of WORK_ORDER_FIELD_IDS) {
      if ($(key)) fields[key] = $(key).value;
    }
    const panels = Array.from(jobView.querySelectorAll("details"), el =>
      [el.dataset.inspectGroup || el.className, el.hasAttribute("open")]);
    const edits = [];
    for (const row of jobView.querySelectorAll("[data-entry-id]")) {
      for (const field of ["date", "start", "end"]) {
        const input = row.querySelector("[data-session-" + field + "]");
        if (input && input.value !== input.defaultValue) edits.push([row.dataset.entryId, field, input.value]);
      }
    }
    workOrderDrafts.set(id, { fields, panels, edits, rows: timeSheetDrafts });
  }

  function restoreWorkOrder(id) {
    const draft = workOrderDrafts.get(id);
    if (!draft) return;
    for (const [key, value] of Object.entries(draft.fields)) {
      if ($(key) && $(key).value !== value && value != null) $(key).value = value;
    }
    const panels = new Map(draft.panels);
    for (const el of jobView.querySelectorAll("details")) {
      const key = el.dataset.inspectGroup || el.className;
      if (panels.has(key)) el.toggleAttribute("open", panels.get(key));
    }
    for (const row of jobView.querySelectorAll("[data-entry-id]")) {
      for (const [key, field, value] of draft.edits) {
        const input = row.dataset.entryId === key && row.querySelector("[data-session-" + field + "]");
        if (input) input.value = value;
      }
    }
  }

  // Match stable keys, never row offsets. Inserting a line above a button
  // moves the document, so keep the control at the same viewport coordinate.
  function captureJobFocus() {
    const el = document.activeElement;
    if (!el || !jobView.contains(el) || !el.getBoundingClientRect) return;
    const y = el.getBoundingClientRect().top;
    const rowSelector = "[data-inspect-id],[data-estimate-line],[data-entry-id],[data-draft-id]";
    const row = el.closest(rowSelector);
    const rowKey = row && ["inspectId","estimateLine","entryId","draftId"].find(key => key in row.dataset);
    const keys = Object.keys(el.dataset);
    const selection = el.selectionStart == null ? null : [el.selectionStart, el.selectionEnd];
    return () => {
      const next = el.id ? $(el.id) : keys.length && Array.from(jobView.querySelectorAll(el.localName)).find(other =>
        keys.every(key => key === "timerAction" ? key in other.dataset : other.dataset[key] === el.dataset[key]) &&
        (!rowKey || other.closest(rowSelector)?.dataset[rowKey] === row.dataset[rowKey]));
      if (!next || next.disabled) return;
      next.focus({preventScroll:true});
      if (selection) next.setSelectionRange(...selection);
      if (y >= 0 && y < window.innerHeight) window.scrollBy(0, next.getBoundingClientRect().top - y);
    };
  }

  // ----------------------------------------------------------- work order tabs
  //
  // The work order is stacked tabs, one open at a time: tap an arrow and that
  // section drops down, tap it again and it folds back up. The open tab's
  // header sticks under the top bar while he scrolls through it, so the arrow
  // is always one tap away. Every card is still rendered (closed tabs are
  // only hidden), so autosave and every binding work exactly as before.

  const JOB_TAB_KEYS = ["customer", "inspect", "document", "clock", "parts"];
  // jobId -> the open tab ("" = all folded). Survives every redraw.
  const openTabs = new Map();

  function defaultTab(job) {
    if (job.status === "in_progress" || job.status === "clocked_out") return "clock";
    if (job.status === "invoiced" || job.status === "completed") return "document";
    if (EXTRAS && job.jobType === "inspection" && !job.inspectionDoneAt && !job.inspectionSkipped
      && !(job.estimate?.lines || []).length) return "inspect";
    if (job.jobType || job.estimate) return "document";
    return "clock";
  }

  function docMode(job) {
    if (FLOW) return FLOW.documentMode(job);
    return job.status === "invoiced" || !job.estimate || job.estimate.convertedAt ? "invoice" : "estimate";
  }

  function tabSection(key, title, summary, content, openKey) {
    const open = openKey === key;
    return `
      <section class="wo-tab${open ? " is-open" : ""}" data-tab="${key}">
        <h2 class="wo-tab-head">
          <button class="wo-tab-toggle" type="button" data-tab-toggle="${key}" aria-expanded="${open}" aria-controls="wo-panel-${key}">
            <span class="wo-tab-title">${escapeHtml(title)}</span>
            <span class="wo-tab-summary">${escapeHtml(summary)}</span>
            <span class="wo-tab-arrow" aria-hidden="true"></span>
          </button>
        </h2>
        <div class="wo-tab-panel" id="wo-panel-${key}"${open ? "" : " hidden"}>${content}</div>
      </section>`;
  }

  function tabSummary(job, key) {
    if (key === "customer") {
      return [job.customerName, vehicleName(job), job.vehicleOdometer ? `${job.vehicleOdometer} mi` : ""].filter(Boolean).join(" · ");
    }
    if (key === "inspect") {
      if (EXTRAS && EXTRAS.hasInspection(job)) {
        const sum = EXTRAS.inspectionSummary(job.inspection);
        return `${sum.good} good · ${sum.fair} watch · ${sum.poor} need work`;
      }
      return job.inspectionSkipped ? "Skipped" : job.jobType === "inspection" ? "Ready to start" : "Optional";
    }
    if (key === "document") {
      if (docMode(job) === "estimate") {
        const estimate = job.estimate;
        const lines = estimate?.lines || [];
        if (!lines.length) return aiEstimateInFlight === job.id ? "AI is pricing it…" : "Not started";
        const totals = estimateTotals(estimate);
        if (estimate.status === "sent") return `Sent · waiting · ${money(totals.all.total)}`;
        if (estimate.status === "responded") return `Answered · ${money(totals.approved.total)} approved`;
        return `Draft · ${money(totals.all.total)}`;
      }
      if (job.status === "invoiced" && job.invoice) {
        const owed = EXTRAS ? EXTRAS.invoiceBalance(job).balanceCents : (job.invoice.balanceDueCents ?? job.invoice.totalCents);
        return owed > 0 ? `Filed · ${money(owed)} owed` : "Filed · paid";
      }
      return `Running · ${money(invoiceDraft(job).totalCents)}`;
    }
    if (key === "clock") {
      const worked = duration(billableSeconds(job));
      if (job.status === "in_progress") return `On the clock · ${worked}`;
      if (job.status === "draft") return billableSeconds(job) ? `Not on the clock · ${worked}` : "Not started";
      return `Off the clock · ${worked}`;
    }
    if (key === "parts") {
      return `${job.receipts.length} receipt${job.receipts.length === 1 ? "" : "s"} · ${money(receiptTotal(job))}`;
    }
    return "";
  }

  function tabNext(job, key) {
    if (job.status === "invoiced") return "";
    const go = key === "customer"
      ? (EXTRAS && job.jobType === "inspection" ? ["inspect", "Inspection"] : ["document", docMode(job) === "invoice" ? "Invoice" : "Estimate"])
      : key === "clock" ? ["parts", "Parts & receipts"] : null;
    return go ? `<div class="save-row tab-next"><button class="button button-quiet" type="button" data-tab-go="${go[0]}">Next: ${go[1]} →</button></div>` : "";
  }

  /** The Estimate | Invoice bubble at the top of the document tab. */
  function docSwitchMarkup(job, mode) {
    return `
      <div class="doc-switch" role="group" aria-label="Document type">
        <span class="doc-switch-label">Document</span>
        <button class="doc-switch-option${mode === "estimate" ? " is-on" : ""}" type="button" data-doc-mode="estimate" aria-pressed="${mode === "estimate"}">Estimate</button>
        <button class="doc-switch-option${mode === "invoice" ? " is-on" : ""}" type="button" data-doc-mode="invoice" aria-pressed="${mode === "invoice"}">Invoice</button>
      </div>`;
  }

  /** Every other visit by this vehicle, newest first. Tap one to open it. */
  function vehicleHistoryMarkup(job) {
    if (!FLOW) return "";
    const past = FLOW.vehicleHistory(state.jobs, job).slice(0, 12);
    return `
      <article class="content-card" id="vehicleHistoryCard">
        <div class="card-heading">
          <div>
            <p class="eyebrow">Vehicle history</p>
            <h2>${past.length ? `${past.length} other visit${past.length === 1 ? "" : "s"}` : "First visit"}</h2>
          </div>
        </div>
        ${past.length ? `<ul class="vehicle-history">${past.map((other) => `
          <li><button class="vehicle-history-row" type="button" data-open-job="${escapeHtml(other.id)}">
            <strong>${calendarDate(other.createdAt)}</strong>
            <span>${escapeHtml(String(other.agreedWork || "No work recorded").split("\n")[0].slice(0, 90))}</span>
            <small>${[other.vehicleOdometer ? `${escapeHtml(other.vehicleOdometer)} mi` : "", escapeHtml(STATUS_COPY[other.status] || other.status || ""),
              other.invoice?.totalCents ? money(other.invoice.totalCents) : ""].filter(Boolean).join(" · ")}</small>
          </button></li>`).join("")}</ul>` : `<p class="history-empty">No other jobs on this vehicle yet.</p>`}
      </article>`;
  }

  /** End of the inspection: what he recommends becomes the estimate. */
  function recommendMarkup(job, locked) {
    if (!FLOW || !EXTRAS || locked) return "";
    const items = FLOW.recommendationItems(EXTRAS.normalizeInspection(job.inspection), job.recommendPicks || {});
    const picked = items.filter((item) => item.picked).length;
    return `
      <article class="content-card recommend-card" id="recommendCard">
        <div class="card-heading">
          <div>
            <p class="eyebrow">End of inspection</p>
            <h2>What you recommend</h2>
            <p>Tick what to quote now. The AI finds book time and a rough high-side part price; your settings add your labor % and parts markup.</p>
          </div>
        </div>
        ${items.length ? `<ul class="recommend-list">${items.map((item) => `
          <li><label class="recommend-item">
            <input type="checkbox" data-recommend-pick="${escapeHtml(item.id)}" ${item.picked ? "checked" : ""}>
            <span class="inspect-pill inspect-${item.rating} is-on">${item.rating === "poor" ? "Needs work" : "Watch"}</span>
            <span>${escapeHtml(item.label)}${item.note ? ` — ${escapeHtml(item.note)}` : ""}</span>
          </label></li>`).join("")}</ul>`
          : `<p class="history-empty">Rate items "Needs work" or "Watch" above and they show up here.</p>`}
        <label class="field field-wide"><span>Anything else to recommend?</span>
          <textarea class="suggestions" id="recommendExtraInput" rows="2" placeholder="Rear main seal seeping, quote it with the clutch">${escapeHtml(job.recommendExtra || "")}</textarea></label>
        <div class="save-row">
          <button class="button button-gold" type="button" id="recommendButton" ${aiEstimateInFlight ? "disabled" : ""}>${aiEstimateInFlight === job.id ? "Pricing it…" : `Recommend${picked ? ` ${picked}` : ""} &amp; build the estimate`}</button>
          ${EXTRAS.hasInspection(job) || job.inspectionSkipped ? "" : `<button class="button button-quiet" type="button" id="skipInspectionButton">Skip the inspection</button>`}
        </div>
      </article>`;
  }

  async function renderJob() {
    const version = ++renderVersion;
    const job = findJob(selectedJobId);
    if (!job) {
      showBoard();
      return;
    }
    const workSeconds = billableSeconds(job);
    const timedSeconds = elapsedSeconds(job, "work");
    const adjustment = hoursMinutes(manualWorkSeconds(job));
    const receipts = await receiptMarkup(job);
    if (version !== renderVersion || selectedJobId !== job.id) return;
    const sameJob = jobView.dataset.jobId === job.id && !!flushOpenJobAutosave;
    const restoreFocus = sameJob && captureJobFocus();
    if (sameJob) rememberWorkOrder(job.id);
    jobView.dataset.jobId = job.id;
    const locked = job.status === "invoiced";
    const draft = invoiceDraft(job);

    const mode = docMode(job);
    const openKey = openTabs.has(job.id) ? openTabs.get(job.id) : defaultTab(job);
    const tab = (key, title, summary, content) => tabSection(key, title, summary, content, openKey);
    jobView.innerHTML = `
      <div class="job-hero">
        <button class="back-button" id="backButton" type="button">← All jobs</button>
        <p class="eyebrow">${escapeHtml(job.id)}</p>
        <h1>${escapeHtml(vehicleName(job) || "Vehicle")} <em>work order.</em></h1>
        <p>${escapeHtml(job.customerName)} · ${escapeHtml(job.customerPhone || "No phone recorded")} · ${escapeHtml(job.vehiclePlate || "No plate recorded")}</p>
        <div class="job-hero-meta">
          <span class="status-pill ${escapeHtml(job.status)}">${escapeHtml(STATUS_COPY[job.status])}</span>
          <span>Opened ${calendarDate(job.createdAt)}</span>
          <span>${money(job.laborRateCents)}/hour</span>
          <button class="text-button" id="editDetailsShortcut" type="button">Edit details</button>
        </div>
      </div>
      <div class="wo-tabs" id="workOrderTabs">
      ${tab("customer", "Customer & vehicle", tabSummary(job, "customer"), `
          <article class="content-card" id="jobDetailsCard">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Work order details</p>
                <h2>Customer &amp; vehicle</h2>
                <p>Every line here can be corrected — name, caller's number, email, vehicle, or plate.</p>
              </div>
              <div class="card-cta"><button class="button button-quiet" type="button" data-edit-toggle="jobDetailsCard">Edit</button></div>
            </div>
            <div class="edit-read">
              <div class="detail-readout">
                <div class="readout-row"><span class="detail-label">Customer</span><strong>${escapeHtml(job.customerName || "Not entered")}</strong></div>
                <div class="readout-row"><span class="detail-label">Phone</span><strong>${escapeHtml(job.customerPhone || "Not entered")}</strong></div>
                <div class="readout-row"><span class="detail-label">Email</span><strong>${escapeHtml(job.customerEmail || "Not entered")}</strong></div>
                <div class="readout-row"><span class="detail-label">Vehicle</span><strong>${escapeHtml(vehicleName(job) || "Not entered")}</strong></div>
                <div class="readout-row"><span class="detail-label">Plate</span><strong>${escapeHtml(job.vehiclePlate || "Not entered")}</strong></div>
                ${extra("vehicleExtrasReadout", job)}
                <div class="readout-row"><span class="detail-label">Hourly rate</span><strong>${money(job.laborRateCents)}</strong></div>
              </div>
            </div>
            <div class="edit-form" id="jobDetailsFields">
                <div class="form-grid">
                  <label class="field field-wide">
                    <span>${requiredStar("Customer name")}</span>
                    <input data-job-field="customerName" autocomplete="name" value="${escapeHtml(job.customerName || "")}">
                  </label>
                  <label class="field field-wide">
                    <span>Caller / phone</span>
                    <input data-job-field="customerPhone" type="tel" inputmode="tel" value="${escapeHtml(job.customerPhone || "")}" placeholder="406 555 0147">
                  </label>
                  <label class="field field-wide">
                    <span>Email</span>
                    <input data-job-field="customerEmail" type="email" inputmode="email" value="${escapeHtml(job.customerEmail || "")}">
                  </label>
                </div>
                <div class="form-grid vehicle-grid">
                  <label class="field">
                    <span>Year</span>
                    <input data-job-field="vehicleYear" inputmode="numeric" maxlength="4" value="${escapeHtml(job.vehicleYear || "")}" placeholder="2018">
                  </label>
                  <label class="field">
                    <span>${requiredStar("Make")}</span>
                    <input data-job-field="vehicleMake" value="${escapeHtml(job.vehicleMake || "")}" placeholder="Ford">
                  </label>
                  <label class="field">
                    <span>${requiredStar("Model")}</span>
                    <input data-job-field="vehicleModel" value="${escapeHtml(job.vehicleModel || "")}" placeholder="F-150">
                  </label>
                  <label class="field">
                    <span>Plate</span>
                    <input data-job-field="vehiclePlate" autocapitalize="characters" value="${escapeHtml(job.vehiclePlate || "")}" placeholder="Add it later">
                  </label>
                  ${extra("vehicleExtrasFields", job)}
                </div>
                <p class="time-edit-note">The hourly rate lives with the labor total in the Job timer card above, so there is only ever one of it.</p>
                ${locked ? `<p class="time-edit-note">Fixing these keeps the invoice filed, with the same total. A new name or phone number gives this customer a new portal link: send them the one on the Invoice tab.</p>` : ""}
                <div class="save-row">
                  <button class="button button-quiet" id="saveDetailsButton" type="button">Save details</button>
                </div>
                <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>
              </div>
          </article>
          ${vehicleHistoryMarkup(job)}
          ${tabNext(job, "customer")}
      `)}
      ${EXTRAS ? tab("inspect", "Inspection", tabSummary(job, "inspect"), `
          ${extra("inspectionCard", job, locked)}
          ${recommendMarkup(job, locked)}
      `) : ""}
      ${tab("document", mode === "invoice" ? "Invoice" : "Estimate", tabSummary(job, "document"), `
          ${docSwitchMarkup(job, mode)}
          <article class="content-card" id="agreedWorkCard">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Approved scope</p>
                <h2>Agreed work</h2>
              </div>
              ${locked ? "" : `<div class="card-cta"><button class="button button-quiet" type="button" data-edit-toggle="agreedWorkCard">Edit</button></div>`}
            </div>
            <div class="edit-read">
              <p class="work-copy">${escapeHtml(job.agreedWork || "No agreed work recorded yet.")}</p>
            </div>
            ${locked ? "" : `
              <div class="edit-form">
                <label class="field field-wide">
                  <span>${requiredStar("Work description")}</span>
                  <textarea class="suggestions" id="agreedWorkInput" rows="4" placeholder="Diagnose no-start condition and replace the agreed failed component.">${escapeHtml(job.agreedWork || "")}</textarea>
                </label>
                <div class="save-row">
                  <button class="button button-quiet" id="saveAgreedWorkButton" type="button">Save agreed work</button>
                </div>
                <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>
              </div>`}
          </article>
          ${mode === "estimate" ? estimateMarkup(job, locked) : `
          ${job.status !== "invoiced" ? `
            <article class="content-card invoice-card">
              <div class="card-heading">
                <div>
                  <p class="eyebrow">Invoice at capture</p>
                  <h2>${job.status === "completed" ? "Ready to bill" : "Running invoice"}</h2>
                  <p>Receipt photos roll into parts the moment you file them. Finish invoice files the invoice so you can share it for payment.</p>
                </div>
              </div>
              <div id="runningInvoiceFigures">${runningInvoiceFigures(job, draft)}</div>
              <div class="form-grid invoice-terms">
                <label class="field"><span>Shop supplies % of labor</span><input id="invoiceSuppliesInput" inputmode="decimal" value="${escapeHtml(String(percentOf(job.shopSuppliesPct)))}"></label>
                <label class="field"><span>Sales tax %</span><input id="invoiceTaxInput" inputmode="decimal" value="${escapeHtml(String(percentOf(job.taxRatePct)))}"></label>
                ${extra("discountFields", job)}
              </div>
              ${extra("profitBlock", job, draft)}
              ${job.status === "completed" ? `<button class="button button-gold" id="createInvoiceButton" type="button">Create & share invoice</button>` : ""}
            </article>` : ""}
          ${invoiceMarkup(job)}
          ${extra("paymentsCard", job)}
          ${job.estimate || !locked ? `<details class="doc-estimate-record"><summary>${job.estimate ? "The estimate it came from, and deposit" : "Deposit"}</summary>${estimateMarkup(job, locked)}</details>` : ""}
          `}
          <article class="content-card">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Professional notes</p>
                <h2>Mechanic's suggestions</h2>
                <p>Your opinion and recommended next steps print on the invoice.</p>
              </div>
            </div>
            <textarea class="suggestions" id="suggestionsInput" ${locked ? "disabled" : ""} placeholder="Example: Front brake pads are nearing replacement thickness. Recheck within 3,000 miles.">${escapeHtml(job.suggestions || "")}</textarea>
            ${locked ? "" : `<div class="save-row"><button class="button button-quiet" id="saveSuggestionsButton" type="button">Save suggestions</button></div>
              <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>`}
          </article>
          ${extra("remindersCard", job)}
      `)}
      ${tab("clock", "Clock", tabSummary(job, "clock"), `
          <article class="content-card">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Job timer</p>
                <h2>${job.status === "draft" ? "Ready to begin" : job.status === "clocked_out" ? "Off the clock" : "Work ledger"}</h2>
              </div>
              <span class="status-pill ${escapeHtml(job.status)}">${escapeHtml(STATUS_COPY[job.status])}</span>
            </div>
            <div class="timer-face">
              <span>Billable work time</span>
              <strong id="liveWorkTimer">${duration(workSeconds)}</strong>
            </div>
            <div class="timer-summary">
              <div><span class="detail-label">First clocked in</span><strong>${clockTime(job.startedAt)}</strong></div>
              <div><span class="detail-label">Clock events</span><strong>${(job.eventHistory || []).filter((event) => event.action === "clock_in" || event.action === "clock_out").length}</strong></div>
            </div>
            <div class="timer-buttons">${timerControls(job)}</div>
            <div class="time-edit">
              <div class="time-edit-heading">
                <span class="detail-label">Billable hours on the invoice</span>
                <strong id="billableSummary">${duration(workSeconds)}</strong>
              </div>
              <p class="time-edit-note">Timer ${duration(timedSeconds)}${manualWorkSeconds(job) ? ` · ${manualWorkSignValue(job) < 0 ? "subtracted" : "added"} ${adjustment.hours}h ${adjustment.minutes}m` : ""} · timer labor ${money(draft.timedLaborCents)}</p>
              ${locked ? "" : `
                ${timeSheetMarkup(job)}
                <div class="time-edit-fields">
                  <label class="field">
                    <span>Hours</span>
                    <input id="manualHoursInput" inputmode="numeric" value="${adjustment.hours}">
                  </label>
                  <label class="field">
                    <span>Minutes</span>
                    <input id="manualMinutesInput" inputmode="numeric" value="${adjustment.minutes}">
                  </label>
                </div>
                <div class="save-row time-edit-actions">
                  <button class="button button-quiet" id="manualTimeSign" type="button" aria-label="Toggle add or subtract">${manualWorkSignValue(job) < 0 ? "− Subtract" : "+ Add"}</button>
                  <button class="button button-quiet" id="setManualTimeButton" type="button">Set adjustment</button>
                  <button class="button button-quiet" id="addManualTimeButton" type="button">Add to adjustment</button>
                </div>
                <div class="labor-cash">
                  <p class="detail-label">Labor charge</p>
                  <label class="field">
                    <span>${requiredStar("Hourly rate")}</span>
                    <span class="money-input"><b>$</b><input id="laborRateInput" inputmode="decimal" value="${(Number(job.laborRateCents || 0) / 100).toFixed(2)}" placeholder="60.00"></span>
                  </label>
                  <p class="time-edit-note">Timer labor from hours × rate: <strong id="timedLaborLive">${money(draft.timedLaborCents)}</strong></p>
                  <label class="field">
                    <span>Adjust amount</span>
                    <span class="money-input draft-amount-input">
                      <b>$</b>
                      <input id="laborAdjustInput" inputmode="decimal" value="${laborAdjustMagnitude(job) ? (laborAdjustMagnitude(job) / 100).toFixed(2) : ""}" placeholder="0.00">
                      <button type="button" class="amount-sign-toggle" id="laborAdjustSign" aria-label="Toggle add or subtract">${laborAdjustSignValue(job) < 0 ? "−" : "+"}</button>
                    </span>
                  </label>
                  <p class="adjust-note" id="laborAdjustNote">${escapeHtml(laborAdjustmentNote(job, draft))}</p>
                  <label class="field">
                    <span>Difficulty level</span>
                    <select id="difficultySelect">
                      ${["Standard", "Easy", "Moderate", "Hard", "Expert"].map((level) => `
                        <option value="${level}" ${String(job.difficultyLevel || "Standard") === level ? "selected" : ""}>${level}</option>`).join("")}
                    </select>
                  </label>
                  <div class="labor-total-row">
                    <span>Labor total</span>
                    <strong id="laborTotalLive">${money(draft.laborCents)}</strong>
                  </div>
                  ${draft.flatLabor ? `
                    <p class="time-edit-note flat-labor-note">Labor is the flat ${money(draft.baseLaborCents)} the customer approved on the estimate, not hours × rate.
                      <button class="text-button" type="button" id="useTimerLaborButton">Bill by the timer instead</button></p>` : ""}
                  <div class="save-row time-edit-actions">
                    <button class="button button-quiet" id="saveLaborButton" type="button">Save labor</button>
                  </div>
                  <p class="time-edit-note">Tap away or scroll and it auto-saves.</p>
                </div>`}
            </div>
            <div class="history-panel">
              <p class="eyebrow">Permanent audit trail</p>
              <h3>Clock history</h3>
              ${clockHistoryMarkup(job)}
            </div>
          </article>
          ${tabNext(job, "clock")}
      `)}
      ${tab("parts", "Parts & receipts", tabSummary(job, "parts"), `
          <article class="content-card">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Agreed parts list</p>
                <h2>Materials</h2>
                <p>Checklist of what is needed for the job. Prices come from receipts later.</p>
              </div>
            </div>
            ${materialsMarkup(job, locked)}
          </article>
          <article class="content-card">
            <div class="card-heading">
              <div>
                <p class="eyebrow">Job files</p>
                <h2>Receipt folder</h2>
                <p>${job.receipts.length} receipt${job.receipts.length === 1 ? "" : "s"} saved with this cloud job.</p>
              </div>
              <div class="card-cta">
                <button class="button button-voice" id="voiceReceiptButton" type="button" ${locked ? "disabled" : ""}><span aria-hidden="true">🎙</span> Receipts by voice</button>
                <button class="button button-quiet" id="addReceiptButton" type="button" ${locked ? "disabled" : ""}>+ Receipt</button>
              </div>
            </div>
            <div class="receipt-list">${receipts}</div>
            ${locked ? `
              <p class="time-edit-note">${job.receiptReview ? "Receipt folder saved." : "Receipt folder not saved yet."}</p>
            ` : `
              <div class="save-row">
                <button class="button button-gold" id="saveReceiptFolderButton" type="button">Save receipt folder</button>
              </div>
              <p class="time-edit-note">Tap away or scroll to auto-save vendor, receipt parts, amount, and +/-. Stars (*) required before Finish invoice.</p>
            `}
          </article>
      `)}
      </div>

      <section class="clock-out-zone">
        <div>
          <p class="eyebrow">Bottom of work order</p>
          <h3>${job.status === "invoiced" ? "Invoice can be sent." : job.status === "completed" ? "Job clock is closed." : "Finished with the vehicle?"}</h3>
          <p>${job.status === "invoiced"
            ? "The invoice is filed and the customer can open it on their link. A wrong name, number or vehicle can be fixed on the Customer & vehicle tab without touching the bill. To change the work or the money, Unsubmit it — the job reopens clocked out and every field unlocks, then Finish invoice files it again."
            : job.status === "draft"
              ? "No time clocked yet. Finish invoice still works: it checks every box and tells you exactly what is missing."
              : "Finish invoice closes the timer and files the invoice so you can get paid. Clocking out for the day doesn't affect it — come back, clock in again, and hit Finish invoice when the job is actually done."}</p>
        </div>
        <div class="card-cta">
          ${job.status === "invoiced"
            ? `<button class="button button-quiet unsubmit-button" data-unsubmit-invoice type="button">Unsubmit invoice</button>`
            : `<button class="button button-talk hidden" id="finishReviewButton" type="button"><span aria-hidden="true">💬</span> Ask Anya to finish your invoice</button>
          <button class="button button-voice" id="voiceFinishButton" type="button" ${job.status === "in_progress" || job.status === "clocked_out" ? "" : "disabled"}><span aria-hidden="true">🎙</span> Close it by voice</button>
          <button class="button button-red" id="clockOutButton" type="button">Finish invoice</button>`}
        </div>
      </section>`;

    restoreWorkOrder(job.id);
    if (staleWorkOrder === job.id) staleWorkOrder = null;
    workOrderTyped = false;
    // A redraw of the same job keeps what he typed in the boxes, so it keeps
    // this too; another job starts clean.
    if (!sameJob) detailsTyped = false;
    bindJobEvents(job);
    updateLiveTimer();
    if (restoreFocus) restoreFocus();
  }

  // iOS can shrink only the visual viewport when the keyboard appears.
  function keepEditorVisible() {
    const field = document.activeElement;
    if (!field?.matches("input,textarea,select") || !jobView.contains(field)) return;
    const viewport = window.visualViewport;
    const bar = document.querySelector(".topbar")?.offsetHeight || 0;
    // The open tab's header rides under the bar while he scrolls through the
    // tab, so it covers the top of the screen too. In its own place, above
    // the field, it covers nothing.
    const head = field.closest(".wo-tab.is-open")?.querySelector(".wo-tab-head")?.getBoundingClientRect?.();
    const riding = head && head.top <= bar + 1 ? head.height : 0;
    const top = (viewport?.offsetTop || 0) + bar + riding;
    const bottom = (viewport?.offsetTop || 0) + (viewport?.height || window.innerHeight);
    const box = field.getBoundingClientRect();
    if (box.bottom > bottom - 8 || box.top < top + 8) {
      window.scrollBy(0, (box.top + box.bottom - top - bottom) / 2);
    }
  }
  window.visualViewport?.addEventListener("resize", keepEditorVisible);
  window.addEventListener("resize", keepEditorVisible);

  let flushOpenJobAutosave = null;
  let scrollAutosaveTimer = null;
  window.addEventListener(
    "scroll",
    () => {
      if (typeof flushOpenJobAutosave !== "function") return;
      clearTimeout(scrollAutosaveTimer);
      scrollAutosaveTimer = setTimeout(() => flushOpenJobAutosave(), 250);
    },
    { passive: true }
  );
  const inDetails = (event) => Boolean(event.target?.closest?.("#jobDetailsFields"));
  jobView.addEventListener("input", (event) => { workOrderTyped = true; if (inDetails(event)) detailsTyped = true; });
  jobView.addEventListener("change", (event) => { workOrderTyped = true; if (inDetails(event)) detailsTyped = true; });
  jobView.addEventListener("focusout", () => {
    if (typeof flushOpenJobAutosave !== "function") return;
    setTimeout(() => {
      if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    }, 0);
  });

  // ------------------------------------------------------ tabs and documents

  function topbarHeight() {
    return document.querySelector(".topbar")?.offsetHeight || 0;
  }

  function setOpenTab(job, key, { toggle = false, scroll = false } = {}) {
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    const current = openTabs.has(job.id) ? openTabs.get(job.id) : defaultTab(job);
    const next = toggle && current === key ? "" : key;
    openTabs.set(job.id, next);
    for (const section of jobView.querySelectorAll(".wo-tab")) {
      const open = section.dataset.tab === next;
      section.classList.toggle("is-open", open);
      section.querySelector(".wo-tab-toggle")?.setAttribute("aria-expanded", String(open));
      const panel = section.querySelector(".wo-tab-panel");
      if (panel) panel.hidden = !open;
    }
    const section = next && jobView.querySelector(`.wo-tab[data-tab="${next}"]`);
    if (!section?.getBoundingClientRect) return;
    // Folding the tab above can pull this one's header off the top of the
    // screen. Bring it back under the bar so the arrow stays at his thumb.
    const top = section.getBoundingClientRect().top - topbarHeight() - 8;
    if (scroll || top < 0) window.scrollBy?.({ top, behavior: scroll ? "smooth" : "auto" });
  }

  /** Opens whichever tab holds this element (for jumps to a field). */
  function revealInTab(el) {
    const section = el?.closest?.(".wo-tab");
    const job = findJob(selectedJobId);
    if (section && job && !section.classList.contains("is-open")) setOpenTab(job, section.dataset.tab);
  }

  function askDocSwitch(job, want) {
    const dialog = $("docSwitchDialog");
    if (!dialog?.showModal) return want === "invoice" ? convertToInvoice(job) : backToEstimate(job);
    const toInvoice = want === "invoice";
    const lines = job.estimate?.lines || [];
    $("docSwitchTitle").textContent = toInvoice ? "Convert this estimate to an invoice?" : "Switch back to the estimate?";
    $("docSwitchBody").textContent = toInvoice
      ? !lines.length
        ? "Nothing is on the estimate yet. The invoice bills from the clock, parts and receipts."
        : job.estimate.status === "responded"
          ? "The lines the customer approved go on the invoice. You can switch back to the estimate later."
          : job.estimate.status === "sent"
            ? "Every line goes on the invoice and the link you sent stops working. You can switch back later."
            : "Every line on the estimate goes on the invoice. You can switch back to the estimate later."
      : job.status === "invoiced"
        ? "The filed invoice comes off the customer's portal until you file it again. Your clock, receipts and payments stay."
        : "Your clock and receipts stay. The estimate lines come back off the invoice so you can change them.";
    const confirm = $("docSwitchConfirm");
    confirm.textContent = toInvoice ? "Convert" : "Switch to estimate";
    confirm.onclick = () => {
      dialog.close();
      if (toInvoice) convertToInvoice(job);
      else backToEstimate(job);
    };
    dialog.showModal();
  }

  function convertToInvoice(job) {
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    const estimate = job.estimate;
    if (estimate?.lines?.length && !estimate.convertedAt) {
      if (estimate.status === "sent") {
        // He has the customer's word another way. The link they hold would
        // otherwise let them answer an estimate that is already the bill.
        estimate.status = "draft";
        estimate.token = "";
        estimate.lines.forEach((line) => { line.decision = "pending"; });
      }
      convertEstimate(job, { allLines: estimate.status !== "responded" });
    }
    job.documentMode = "invoice";
    openTabs.set(job.id, "document");
    queueJobSync(job);
    void renderJob();
    notify("It's an invoice now. Switch back to Estimate any time.");
  }

  function backToEstimate(job) {
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    if (job.status === "invoiced") reopenInvoice(job);
    const estimate = ensureEstimate(job);
    if (estimate.convertedAt) {
      // Take the estimate's lines back off the invoice so they can change.
      if (job.flatLaborFromEstimate) {
        job.laborAmountCents = null;
        job.flatLaborFromEstimate = false;
      }
      job.quotedLines = [];
      if (estimate.appliedScope) {
        job.agreedWork = String(job.agreedWork || "").replace(estimate.appliedScope, "").replace(/\n{2,}/g, "\n").trim();
        estimate.appliedScope = "";
      }
      estimate.convertedAt = null;
    }
    job.documentMode = "estimate";
    openTabs.set(job.id, "document");
    queueJobSync(job);
    void renderJob();
    notify(estimate.status === "responded"
      ? "Back on the estimate. Tap Change & resend to edit what the customer signed."
      : "Back on the estimate.");
  }

  /** Inspection picks → AI book time and rough part prices → the estimate. */
  async function recommendToEstimate(job) {
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    const items = FLOW.recommendationItems(EXTRAS.normalizeInspection(job.inspection), job.recommendPicks || {})
      .filter((item) => item.picked);
    const work = FLOW.recommendationWork(items, job.recommendExtra || "");
    if (!work) {
      notify("Tick at least one item, or type what you recommend.", true);
      return;
    }
    const estimate = ensureEstimate(job);
    if (estimate.status !== "draft") {
      notify("The estimate is with the customer. Pull it back to edit before adding to it.", true);
      return;
    }
    job.inspectionDoneAt = job.inspectionDoneAt || new Date().toISOString();
    job.documentMode = "estimate";
    openTabs.set(job.id, "document");
    queueJobSync(job);
    const priced = await requestAiEstimate(job, { work, batch: "inspection" });
    if (!priced) {
      // No AI (offline, or not switched on for this shop): each pick still
      // lands as a line for him to price by hand. A sync during the wait can
      // swap in a fresh copy of the job, so write to the live one.
      job = findJob(job.id) || job;
      const live = ensureEstimate(job);
      if (live.status !== "draft") return;
      for (const line of work.split("\n").map((text) => text.trim()).filter(Boolean)) {
        if (live.lines.some((existing) => existing.description === line)) continue;
        live.lines.push({
          id: uid(), kind: "labor", description: line.slice(0, 300), quantity: 0,
          unitCents: Math.round(Number(job.laborRateCents) || 0), rateFromJob: true, decision: "pending"
        });
      }
      queueJobSync(job);
      notify("Added to the estimate. Put in the hours and parts yourself, or try the AI again with signal.");
    }
    void renderJob();
  }

  function bindTabEvents(job) {
    for (const button of jobView.querySelectorAll("[data-tab-toggle]")) {
      button.addEventListener("click", () => setOpenTab(job, button.dataset.tabToggle, { toggle: true }));
    }
    for (const button of jobView.querySelectorAll("[data-tab-go]")) {
      button.addEventListener("click", () => setOpenTab(job, button.dataset.tabGo, { scroll: true }));
    }
    for (const button of jobView.querySelectorAll("[data-doc-mode]")) {
      button.addEventListener("click", () => {
        if (button.dataset.docMode !== docMode(job)) askDocSwitch(job, button.dataset.docMode);
      });
    }
    for (const button of jobView.querySelectorAll("[data-open-job]")) {
      button.addEventListener("click", () => void openJob(button.dataset.openJob));
    }
    for (const box of jobView.querySelectorAll("[data-recommend-pick]")) {
      box.addEventListener("change", () => {
        job.recommendPicks = { ...(job.recommendPicks || {}), [box.dataset.recommendPick]: box.checked };
        queueJobSync(job);
        const count = jobView.querySelectorAll("[data-recommend-pick]:checked").length;
        const button = $("recommendButton");
        if (button && !button.disabled) button.innerHTML = `Recommend${count ? ` ${count}` : ""} &amp; build the estimate`;
      });
    }
    $("recommendExtraInput")?.addEventListener("change", (event) => {
      job.recommendExtra = String(event.target.value || "").slice(0, 1200);
      queueJobSync(job);
    });
    $("recommendButton")?.addEventListener("click", () => void recommendToEstimate(job));
    $("estimateDocButton")?.addEventListener("click", () => {
      if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
      const live = findJob(job.id) || job;
      const html = shopDocumentHtml(live, "estimate");
      downloadBlob(new Blob([html], { type: "text/html" }), `${withPrefix(live.id, "EST")}.html`);
      notify("Estimate downloaded. Open it to print, save as PDF or send.");
    });
    $("skipInspectionButton")?.addEventListener("click", () => {
      job.inspectionSkipped = true;
      if (!job.documentMode && !job.estimate) job.documentMode = "estimate";
      openTabs.set(job.id, "document");
      queueJobSync(job);
      void renderJob();
    });
  }

  function bindJobEvents(job) {
    bindEstimateEvents(job);
    bindTabEvents(job);
    if (EXTRAS) {
      EXTRAS.bind(jobView, job, {
        save: (target) => queueJobSync(target),
        // Flush typed-but-unsaved fields first: a tap on an inspection pill
        // must not throw away a labor figure typed a second earlier.
        rerender: () => {
          if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
          void renderJob();
        },
        notify,
        uid,
        // Inspection lines go onto an estimate that has not been sent yet;
        // once the customer has a link, the estimate is theirs to answer.
        addEstimateLines(target, build) {
          const estimate = ensureEstimate(target);
          if (estimate.status && estimate.status !== "draft") {
            notify("The estimate has already gone to the customer. Add these as a new estimate after they answer.", true);
            return 0;
          }
          const lines = build(estimate.lines);
          estimate.lines.push(...lines);
          return lines.length;
        }
      });
    }
    /**
     * Writes the customer and vehicle back onto the job. Every field on a work
     * order is correctable after the fact — a name heard wrong over a phone, a
     * plate that was never read, a number typed a digit short.
     */
    function persistDetails() {
      const panel = $("jobDetailsFields");
      if (!panel) return false;
      const read = (name) =>
        String(panel.querySelector(`[data-job-field="${name}"]`)?.value ?? "").trim();
      const next = {
        // The name is the one field the customer portal signs in on, so a blank
        // is treated as "not edited" rather than wiping the record's identity.
        customerName: read("customerName") || job.customerName || "",
        customerPhone: read("customerPhone"),
        customerEmail: read("customerEmail"),
        vehicleYear: read("vehicleYear"),
        vehicleMake: read("vehicleMake") || job.vehicleMake || "",
        vehicleModel: read("vehicleModel") || job.vehicleModel || "",
        vehiclePlate: read("vehiclePlate").toUpperCase()
      };
      // Odometer and unit # only exist when shop-extras.js drew them; a page
      // without those inputs must not read their absence as a wipe.
      for (const name of ["vehicleOdometer", "vehicleUnit", "vehicleVin"]) {
        if (panel.querySelector(`[data-job-field="${name}"]`)) next[name] = name === "vehicleVin" ? read(name).replace(/\s+/g, "").toUpperCase().slice(0, 17) : read(name);
      }
      const changed = Object.entries(next).some(([key, value]) => String(job[key] || "") !== value);
      if (!changed) return false;
      Object.assign(job, next);
      queueJobSync(job);
      return true;
    }

    function persistAgreedWork() {
      const input = $("agreedWorkInput");
      if (!input || input.disabled) return false;
      const next = input.value.trim();
      // Agreed work is what the invoice bills against; an empty box is a
      // mis-tap, not an instruction to erase the scope.
      if (!next || next === (job.agreedWork || "")) return false;
      job.agreedWork = next;
      queueJobSync(job);
      return true;
    }

    function persistSuggestions() {
      const input = $("suggestionsInput");
      if (!input || input.disabled) return false;
      const next = input.value.trim();
      if (next === (job.suggestions || "")) return false;
      job.suggestions = next;
      queueJobSync(job);
      return true;
    }

    function persistMaterials() {
      const rows = $("jobMaterialRows");
      if (!rows) return false;
      const next = [...rows.querySelectorAll(".material-row")]
        .map((row) => ({
          id: row.dataset.materialId || uid(),
          description: row.querySelector('[name="jobMaterialDescription"]')?.value.trim() || ""
        }))
        .filter((item) => item.description);
      const before = JSON.stringify((job.materials || []).map((item) => [item.id, item.description]));
      const after = JSON.stringify(next.map((item) => [item.id, item.description]));
      if (before === after) return false;
      job.materials = next;
      queueJobSync(job);
      return true;
    }

    function applyLaborFromForm(targetJob) {
      const rateCents = parseCents($("laborRateInput")?.value);
      if (rateCents) targetJob.laborRateCents = rateCents;
      // Flat labor from an approved estimate survives autosave; the timer
      // only drives labor when there is no quote behind it.
      if (!targetJob.flatLaborFromEstimate) targetJob.laborAmountCents = null;
      const magnitude = parseCents($("laborAdjustInput")?.value);
      const sign = ($("laborAdjustSign")?.textContent || "+").includes("−") || ($("laborAdjustSign")?.textContent || "").includes("-") ? -1 : 1;
      targetJob.laborAdjustmentCents = sign * magnitude;
      targetJob.laborAdjustSign = sign;
      if ($("difficultySelect")) targetJob.difficultyLevel = $("difficultySelect").value || "Standard";
      if (targetJob.invoice) targetJob.invoice = invoiceDraft(targetJob);
    }

    function persistLabor() {
      if (!$("laborRateInput")) return false;
      const before = JSON.stringify({
        rate: job.laborRateCents || 0,
        adj: job.laborAdjustmentCents || 0,
        diff: job.difficultyLevel || "Standard"
      });
      applyLaborFromForm(job);
      const after = JSON.stringify({
        rate: job.laborRateCents || 0,
        adj: job.laborAdjustmentCents || 0,
        diff: job.difficultyLevel || "Standard"
      });
      if (before === after) return false;
      queueJobSync(job);
      return true;
    }

    function readFolderReceiptInputs(targetJob) {
      targetJob.receipts.forEach((receipt) => {
        const vendorInput = document.querySelector(`[data-folder-vendor="${receipt.id}"]`);
        const partsInput = document.querySelector(`[data-folder-parts="${receipt.id}"]`);
        const amountInput = document.querySelector(`[data-folder-amount="${receipt.id}"]`);
        const adjustInput = document.querySelector(`[data-folder-adjust="${receipt.id}"]`);
        const signButton = document.querySelector(`[data-folder-sign="${receipt.id}"]`);
        if (vendorInput) receipt.vendor = canonicalizeVendor(vendorInput.value, targetJob);
        if (partsInput) {
          receipt.receiptParts = partsInput.value.trim();
          receipt.orderId = receipt.receiptParts;
        }
        if (amountInput) receipt.amountCents = parseCents(amountInput.value);
        if (adjustInput) receipt.adjustCents = parseCents(adjustInput.value);
        if (signButton) {
          receipt.adjustSign = (signButton.textContent || "+").includes("−") || (signButton.textContent || "").includes("-") ? -1 : 1;
        }
        if (receipt.adjustSign < 0) {
          receipt.addCents = 0;
          receipt.subtractCents = receipt.adjustCents;
        } else {
          receipt.addCents = receipt.adjustCents;
          receipt.subtractCents = 0;
        }
      });
    }

    function folderSnapshot(targetJob) {
      return JSON.stringify(
        (targetJob.receipts || []).map((receipt) => [
          receipt.id,
          receipt.vendor || "",
          receipt.receiptParts || receipt.orderId || "",
          receipt.amountCents || 0,
          receipt.adjustCents || 0,
          receipt.adjustSign || 1
        ])
      );
    }

    function persistFolder() {
      if (!job.receipts.length) return false;
      if (!document.querySelector("[data-folder-vendor], [data-folder-parts], [data-folder-amount], [data-folder-adjust]")) {
        return false;
      }
      const before = folderSnapshot(job);
      readFolderReceiptInputs(job);
      const after = folderSnapshot(job);
      if (before === after) return false;
      job.receiptReview = !jobReadyForInvoice(job);
      job.receiptFolderSavedAt = new Date().toISOString();
      if (job.invoice) job.invoice = invoiceDraft(job);
      queueJobSync(job);
      return true;
    }

    function flushJobAutosave() {
      // These boxes still show a copy the cloud has replaced; the redraw is on
      // its way. Saving them now would undo the newer copy.
      if (staleWorkOrder === job.id) return false;
      // A filed invoice keeps the work and the money locked until Unsubmit, but
      // a misspelled name or a number a digit short is fixed as it is (Thomas,
      // 2026-12-24). Only the customer & vehicle boxes he typed in are saved;
      // see detailsTyped for why an untouched page must never save here.
      if (job.status === "invoiced") {
        if (!detailsTyped) return false;
        detailsTyped = false;
        const changed = persistDetails();
        if (changed) notifyAutoSaved();
        return changed;
      }
      // The boxes are read and saved below, so what he typed is in; filing the
      // invoice next must not carry a stale "typed" over to the filed page.
      detailsTyped = false;
      // Every panel is asked, deliberately without `||`: short-circuiting meant
      // that editing the suggestions and the labor rate in one visit saved only
      // the suggestions, and the rate was silently thrown away on the next
      // render. Each persist* is its own cheap dirty-check.
      const results = [
        persistDetails(),
        persistAgreedWork(),
        persistSuggestions(),
        persistMaterials(),
        persistLabor(),
        persistFolder(),
        persistEstimate(job),
        persistDeposit(job),
        persistInvoiceTerms(job)
      ];
      const changed = results.some(Boolean);
      if (changed) notifyAutoSaved();
      return changed;
    }

    flushOpenJobAutosave = () => flushJobAutosave();

    $("backButton").addEventListener("click", () => {
      showBoard();
    });
    document.querySelectorAll("[data-timer-action]").forEach((button) => {
      button.addEventListener("click", () => {
        flushJobAutosave();
        timerAction(job, button.dataset.timerAction);
      });
    });

    const clockOutButton = $("clockOutButton");
    if (clockOutButton) {
      clockOutButton.addEventListener("click", () => {
        if ($("laborRateInput")) applyLaborFromForm(job);
        if (job.receipts.length) readFolderReceiptInputs(job);
        persistDetails();
        persistAgreedWork();
        persistSuggestions();
        persistMaterials();
        // A deposit or supplies % typed a moment ago is on the filed bill too.
        persistEstimate(job);
        persistDeposit(job);
        persistInvoiceTerms(job);
        openFinishCheck(job);
      });
    }

    const addReceiptButton = $("addReceiptButton");
    if (addReceiptButton) {
      addReceiptButton.addEventListener("click", () => {
        flushJobAutosave();
        openReceiptDialog(job.id);
      });
    }

    const finishReviewButton = $("finishReviewButton");
    if (finishReviewButton) {
      finishReviewButton.addEventListener("click", () => window.GMMAgent?.reviewInvoice());
      // Same per-render availability gate as the other Anya buttons: a finish
      // check that could only answer "not switched on" is never shown.
      void Promise.resolve(window.GMMAgent?.available() ?? false).then((ready) => {
        finishReviewButton.classList.toggle("hidden", !ready);
      });
    }

    const voiceReceiptButton = $("voiceReceiptButton");
    if (voiceReceiptButton) {
      voiceReceiptButton.addEventListener("click", () => {
        // Unlock audio inside the tap itself — iOS ignores a later attempt.
        window.GMMVoice?.prime();
        flushJobAutosave();
        void voiceReceipts(job);
      });
    }

    const voiceFinishButton = $("voiceFinishButton");
    if (voiceFinishButton) {
      voiceFinishButton.addEventListener("click", () => {
        window.GMMVoice?.prime();
        if ($("laborRateInput")) applyLaborFromForm(job);
        if (job.receipts.length) readFolderReceiptInputs(job);
        persistDetails();
        persistAgreedWork();
        persistSuggestions();
        persistMaterials();
        void voiceFinishJob(job);
      });
    }

    document.querySelectorAll("[data-receipt-id]").forEach((button) => {
      button.addEventListener("click", () => viewReceipt(button.dataset.receiptId));
    });

    /**
     * One Edit button per card. Each editable card ships both views and the
     * toggle swaps which is showing, so the read-back a mechanic glances at
     * stays clean and the correction is one tap away rather than buried.
     */
    document.querySelectorAll("[data-edit-toggle]").forEach((button) => {
      button.addEventListener("click", () => {
        const card = document.getElementById(button.dataset.editToggle);
        if (!card) return;
        const editing = card.classList.toggle("is-editing");
        button.textContent = editing ? "Done" : "Edit";
        if (editing) {
          card.querySelector(".edit-form input, .edit-form textarea")?.focus();
          return;
        }
        // Closing the editor is a save, not a discard.
        flushJobAutosave();
        void renderJob();
      });
    });

    const editDetailsShortcut = $("editDetailsShortcut");
    if (editDetailsShortcut) {
      editDetailsShortcut.addEventListener("click", () => {
        const card = $("jobDetailsCard");
        const toggle = document.querySelector('[data-edit-toggle="jobDetailsCard"]');
        if (!card || !toggle) return;
        revealInTab(card);
        if (!card.classList.contains("is-editing")) toggle.click();
        card.scrollIntoView?.({ behavior: "smooth", block: "start" });
      });
    }

    const saveDetailsButton = $("saveDetailsButton");
    if (saveDetailsButton) {
      saveDetailsButton.addEventListener("click", () => {
        persistDetails();
        notifyAutoSaved();
        // Always re-render: a blur-triggered autosave may have already taken
        // the change, and the read view still has to catch up either way.
        void renderJob();
      });
    }

    const saveAgreedWorkButton = $("saveAgreedWorkButton");
    if (saveAgreedWorkButton) {
      saveAgreedWorkButton.addEventListener("click", () => {
        persistAgreedWork();
        notifyAutoSaved();
        void renderJob();
      });
    }

    const saveSuggestionsButton = $("saveSuggestionsButton");
    if (saveSuggestionsButton) {
      saveSuggestionsButton.addEventListener("click", () => {
        persistSuggestions();
        notifyAutoSaved();
      });
    }

    // The hand-written time sheet: date, clock in, clock out, Done — repeated
    // for every span he actually worked. Bound to the rows this render made;
    // the whole panel is rebuilt by renderJob, so nothing is double-bound.
    const timeSheet = $("timeSheet");
    if (timeSheet) {
      const rowOf = (element) => element.closest("[data-entry-id], [data-draft-id]");

      /**
       * A Done rebuilds the whole card, and anything typed into a DIFFERENT
       * saved row — a start he was halfway through correcting — would be gone
       * with it. Nothing here is saved; the typing is simply put back where he
       * left it, and it still takes that row's own Done to bill it.
       */
      const carrySavedRowEdits = () => {
        const typed = new Map();
        document.querySelectorAll("[data-entry-id]").forEach((row) => {
          typed.set(row.dataset.entryId, {
            date: row.querySelector("[data-session-date]")?.value || "",
            start: row.querySelector("[data-session-start]")?.value || "",
            end: row.querySelector("[data-session-end]")?.value || ""
          });
        });
        return () => {
          document.querySelectorAll("[data-entry-id]").forEach((row) => {
            const before = typed.get(row.dataset.entryId);
            if (!before) return;
            const write = (selector, value) => {
              const input = row.querySelector(selector);
              // A blank is "this row was not being edited", never an erase.
              if (input && value) input.value = value;
            };
            write("[data-session-date]", before.date);
            write("[data-session-start]", before.start);
            write("[data-session-end]", before.end);
          });
        };
      };

      const addRow = () => {
        readTimeSheetDrafts();
        const restore = carrySavedRowEdits();
        timeSheetDrafts.push(newTimeSheetDraft());
        renderJob().then(() => {
          restore();
          // Land the thumb straight on the new row's date picker.
          const rows = document.querySelectorAll("[data-draft-id]");
          rows[rows.length - 1]?.querySelector("[data-session-date]")?.focus();
        });
      };

      $("addWorkedTimeButton")?.addEventListener("click", addRow);

      timeSheet.querySelectorAll("[data-session-done]").forEach((button) => {
        button.addEventListener("click", () => {
          const row = rowOf(button);
          if (!row) return;
          const values = {
            entryId: row.dataset.entryId || "",
            date: row.querySelector("[data-session-date]")?.value || "",
            start: row.querySelector("[data-session-start]")?.value || "",
            end: row.querySelector("[data-session-end]")?.value || ""
          };
          // Whatever is typed in the OTHER unsaved rows is captured first, so
          // saving this one never wipes the row he filled in before it.
          readTimeSheetDrafts();
          const result = commitWorkSession(job, values);
          if (!result.ok) {
            notify(result.message, true);
            return;
          }
          if (row.dataset.draftId) {
            timeSheetDrafts = timeSheetDrafts.filter((draft) => draft.draftId !== row.dataset.draftId);
          }
          const restore = carrySavedRowEdits();
          renderJob().then(restore);
          notify(result.message);
        });
      });

      timeSheet.querySelectorAll("[data-session-remove]").forEach((button) => {
        button.addEventListener("click", () => {
          const row = rowOf(button);
          if (!row) return;
          readTimeSheetDrafts();
          if (row.dataset.draftId) {
            // Never saved, so nothing to confirm and nothing to un-bill.
            timeSheetDrafts = timeSheetDrafts.filter((draft) => draft.draftId !== row.dataset.draftId);
            const restoreRows = carrySavedRowEdits();
            renderJob().then(restoreRows);
            return;
          }
          if (!window.confirm("Remove this worked time from the invoice?")) return;
          const result = voidWorkSession(job, row.dataset.entryId || "");
          renderJob();
          notify(result.message, !result.ok);
        });
      });
    }

    function readManualEntry() {
      const hours = Number.parseInt($("manualHoursInput")?.value ?? "", 10);
      const minutes = Number.parseInt($("manualMinutesInput")?.value ?? "", 10);
      const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 0;
      const safeMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
      return safeHours * 3600 + safeMinutes * 60;
    }

    function readManualSign() {
      const text = $("manualTimeSign")?.textContent || "";
      return text.includes("−") || text.includes("-") ? -1 : 1;
    }

    function applyManualSeconds(seconds, sign, message) {
      flushJobAutosave();
      job.manualWorkSeconds = Math.max(0, Math.round(seconds));
      job.manualWorkSign = sign < 0 ? -1 : 1;
      if (job.invoice) job.invoice = invoiceDraft(job);
      queueJobSync(job);
      renderJob();
      notify(message);
    }

    const manualTimeSign = $("manualTimeSign");
    if (manualTimeSign) {
      manualTimeSign.addEventListener("click", () => {
        manualTimeSign.textContent = manualTimeSign.textContent.includes("−") ? "+ Add" : "− Subtract";
      });
    }

    const setManualTimeButton = $("setManualTimeButton");
    if (setManualTimeButton) {
      setManualTimeButton.addEventListener("click", () => {
        const entered = readManualEntry();
        const sign = readManualSign();
        const summary = hoursMinutes(entered);
        applyManualSeconds(
          entered,
          sign,
          `Adjustment set to ${sign < 0 ? "−" : "+"}${summary.hours}h ${summary.minutes}m.`
        );
      });
    }

    const addManualTimeButton = $("addManualTimeButton");
    if (addManualTimeButton) {
      addManualTimeButton.addEventListener("click", () => {
        const entered = readManualEntry();
        if (!entered) {
          notify("Enter hours or minutes before adjusting time.", true);
          return;
        }
        const sign = readManualSign();
        const totalSigned = manualWorkSignedSeconds(job) + sign * entered;
        const nextSign = totalSigned < 0 ? -1 : 1;
        const nextMagnitude = Math.abs(totalSigned);
        const summary = hoursMinutes(nextMagnitude);
        applyManualSeconds(
          nextMagnitude,
          nextSign,
          `Adjustment now ${nextSign < 0 ? "−" : "+"}${summary.hours}h ${summary.minutes}m.`
        );
      });
    }

    const jobMaterialRows = $("jobMaterialRows");
    if (jobMaterialRows) {
      jobMaterialRows.querySelectorAll("[data-remove-material]").forEach((button) => {
        button.addEventListener("click", () => {
          const row = button.closest(".material-row");
          if (!row) return;
          if (jobMaterialRows.children.length === 1) {
            const input = row.querySelector('[name="jobMaterialDescription"]');
            if (input) input.value = "";
            row.dataset.materialId = uid();
          } else {
            row.remove();
          }
          if (persistMaterials()) notifyAutoSaved();
        });
      });
    }

    const addJobMaterialButton = $("addJobMaterialButton");
    if (addJobMaterialButton && jobMaterialRows) {
      addJobMaterialButton.addEventListener("click", () => {
        const row = document.createElement("div");
        row.className = "material-row";
        row.dataset.materialId = uid();
        row.innerHTML = `
          <label class="field">
            <span>Material</span>
            <input name="jobMaterialDescription" autocomplete="off" value="" placeholder="Alternator">
          </label>
          <button class="icon-button" type="button" data-remove-material aria-label="Remove material">×</button>`;
        row.querySelector("[data-remove-material]").addEventListener("click", () => {
          if (jobMaterialRows.children.length === 1) {
            const input = row.querySelector('[name="jobMaterialDescription"]');
            if (input) input.value = "";
            row.dataset.materialId = uid();
          } else {
            row.remove();
          }
          if (persistMaterials()) notifyAutoSaved();
        });
        jobMaterialRows.appendChild(row);
        row.querySelector("input")?.focus();
      });
    }

    const saveMaterialsButton = $("saveMaterialsButton");
    if (saveMaterialsButton && jobMaterialRows) {
      saveMaterialsButton.addEventListener("click", () => {
        persistMaterials();
        notifyAutoSaved();
      });
    }

    const reviewInput = $("receiptReviewInput");
    if (reviewInput && !reviewInput.disabled) {
      reviewInput.addEventListener("change", () => {
        job.receiptReview = reviewInput.checked;
        queueJobSync(job);
        renderJob();
        notify(job.receiptReview ? "Receipt folder approved." : "Receipt review reopened.");
      });
    }

    const saveReceiptFolderButton = $("saveReceiptFolderButton");
    if (saveReceiptFolderButton) {
      saveReceiptFolderButton.addEventListener("click", () => {
        readFolderReceiptInputs(job);
        const blocked = jobReadyForInvoice(job);
        if (blocked && job.receipts.length) {
          notify(blocked, true);
        }
        job.receiptReview = !jobReadyForInvoice(job);
        job.receiptFolderSavedAt = new Date().toISOString();
        if (job.invoice) job.invoice = invoiceDraft(job);
        queueJobSync(job);
        notifyAutoSaved();
      });
    }

    function liveLaborTotal() {
      const rateCents = parseCents($("laborRateInput")?.value);
      const timed = Math.round((billableSeconds(job) / 3600) * rateCents);
      // An approved estimate's flat labor is the base the adjustment moves,
      // exactly as invoiceDraft bills it; otherwise it is hours × rate.
      const billed = invoiceDraft(job);
      const base = billed.flatLabor ? billed.baseLaborCents : timed;
      const magnitude = parseCents($("laborAdjustInput")?.value);
      const sign = ($("laborAdjustSign")?.textContent || "+").includes("−") || ($("laborAdjustSign")?.textContent || "").includes("-") ? -1 : 1;
      const total = Math.max(0, base + sign * magnitude);
      const timedLive = $("timedLaborLive");
      const laborLive = $("laborTotalLive");
      const note = $("laborAdjustNote");
      if (timedLive) timedLive.textContent = money(timed);
      if (laborLive) laborLive.textContent = money(total);
      if (note) {
        note.textContent = magnitude
          ? `Adjusted by ${sign < 0 ? "−" : "+"}${money(magnitude)} · original ${money(base)} → new ${money(total)}`
          : "No labor adjustment.";
      }
    }

    const saveLaborButton = $("saveLaborButton");
    if (saveLaborButton) {
      saveLaborButton.addEventListener("click", () => {
        const rateCents = parseCents($("laborRateInput")?.value);
        if (!rateCents) {
          notify("Enter an hourly rate greater than zero.", true);
          return;
        }
        applyLaborFromForm(job);
        queueJobSync(job);
        notifyAutoSaved();
      });
    }

    const laborAdjustSign = $("laborAdjustSign");
    if (laborAdjustSign) {
      laborAdjustSign.addEventListener("click", () => {
        const next = (laborAdjustSign.textContent || "+").includes("−") || (laborAdjustSign.textContent || "").includes("-") ? "+" : "−";
        laborAdjustSign.textContent = next;
        liveLaborTotal();
        if (persistLabor()) notifyAutoSaved();
      });
    }
    ["laborRateInput", "laborAdjustInput"].forEach((id) => {
      const input = $(id);
      if (input) input.addEventListener("input", liveLaborTotal);
    });
    const difficultySelect = $("difficultySelect");
    if (difficultySelect) {
      difficultySelect.addEventListener("change", () => {
        if (persistLabor()) notifyAutoSaved();
      });
    }

    function refreshFolderSubtotal(id) {
      const amount = parseCents(document.querySelector(`[data-folder-amount="${id}"]`)?.value);
      const adjust = parseCents(document.querySelector(`[data-folder-adjust="${id}"]`)?.value);
      const signButton = document.querySelector(`[data-folder-sign="${id}"]`);
      const sign = (signButton?.textContent || "+").includes("−") || (signButton?.textContent || "").includes("-") ? -1 : 1;
      const effective = amount + sign * adjust;
      const label = document.querySelector(`[data-folder-subtotal="${id}"]`);
      if (label) label.textContent = money(effective);
      const note = document.querySelector(`[data-folder-adjust-note="${id}"]`);
      if (note) {
        note.textContent = adjust
          ? `Adjusted by ${sign < 0 ? "−" : "+"}${money(adjust)} · original ${money(amount)} → new ${money(effective)}`
          : "No receipt adjustment.";
      }
      const parts = document.querySelector("[data-folder-parts-total]");
      if (parts) {
        let total = 0;
        job.receipts.forEach((receipt) => {
          const receiptAmount = parseCents(document.querySelector(`[data-folder-amount="${receipt.id}"]`)?.value);
          const receiptAdjust = parseCents(document.querySelector(`[data-folder-adjust="${receipt.id}"]`)?.value);
          const receiptSignButton = document.querySelector(`[data-folder-sign="${receipt.id}"]`);
          const receiptSign = (receiptSignButton?.textContent || "+").includes("−") || (receiptSignButton?.textContent || "").includes("-") ? -1 : 1;
          total += receiptAmount + receiptSign * receiptAdjust;
        });
        parts.textContent = money(total);
      }
    }

    document.querySelectorAll("[data-folder-amount], [data-folder-adjust], [data-folder-vendor], [data-folder-parts]").forEach((input) => {
      input.addEventListener("input", () => {
        const id = input.dataset.folderAmount || input.dataset.folderAdjust || input.dataset.folderVendor || input.dataset.folderParts;
        if (input.dataset.folderAmount || input.dataset.folderAdjust) refreshFolderSubtotal(id);
      });
    });
    document.querySelectorAll("[data-folder-sign]").forEach((button) => {
      button.addEventListener("click", () => {
        const next = (button.textContent || "+").includes("−") || (button.textContent || "").includes("-") ? "+" : "−";
        button.textContent = next;
        refreshFolderSubtotal(button.dataset.folderSign);
        if (persistFolder()) notifyAutoSaved();
      });
    });

    ["invoiceSuppliesInput", "invoiceTaxInput", "discountValueInput", "discountKindSelect"].forEach((id) => {
      $(id)?.addEventListener("change", () => {
        if (persistInvoiceTerms(job)) notifyAutoSaved();
      });
    });

    const createInvoiceButton = $("createInvoiceButton");
    if (createInvoiceButton) {
      createInvoiceButton.addEventListener("click", async () => {
        flushJobAutosave();
        createInvoice(job);
        if (await shareInvoice(job)) offerStripeLink(job);
      });
    }

    const downloadInvoiceButton = $("downloadInvoiceButton");
    if (downloadInvoiceButton) downloadInvoiceButton.addEventListener("click", () => downloadInvoice(job));

    const shareInvoiceButton = $("shareInvoiceButton");
    if (shareInvoiceButton) shareInvoiceButton.addEventListener("click", async () => {
      // Once the bill is on its way, offer the card link while he is still
      // holding the phone — that is the moment it actually gets sent.
      if (await shareInvoice(job)) offerStripeLink(job);
    });
    const stripeLinkButton = $("stripeLinkButton");
    if (stripeLinkButton) stripeLinkButton.addEventListener("click", async () => {
      if (!(await cardPaymentsConnected())) return offerPaymentAccount(job);
      sendStripeLink(job, stripeLinkButton);
    });

    const emailInvoiceButton = $("emailInvoiceButton");
    if (emailInvoiceButton) emailInvoiceButton.addEventListener("click", () => prepareEmail(job));

    const copyCustomerLinkButton = $("copyCustomerLinkButton");
    if (copyCustomerLinkButton) {
      copyCustomerLinkButton.addEventListener("click", async () => {
        const link = copyCustomerLinkButton.dataset.link || customerPortalLink(job);
        if (!link) return;
        try {
          await navigator.clipboard.writeText(link);
          notify("Customer's invoice link copied.");
        } catch {
          // Clipboard blocked (older browser, or not on HTTPS): a prompt still
          // lets the link be copied by hand.
          window.prompt("Copy this link for the customer:", link);
        }
      });
    }

    // Both the filed-invoice card and the bottom of the work order carry one.
    document.querySelectorAll("[data-unsubmit-invoice]").forEach((button) => {
      button.addEventListener("click", () => {
        if (!window.confirm("Unsubmit this invoice? The job reopens clocked out, it leaves the customer's view, and every field unlocks. You file it again with Finish invoice.")) return;
        reopenInvoice(job);
      });
    });
  }

  /**
   * Records that worked time was entered or corrected by hand. It is NOT posted
   * to /api/jobs/:id/events — that endpoint only accepts clock_in and clock_out
   * and would reject this — but it rides along in the job body, which the cloud
   * merges into the history as a union. The distinction is deliberate: a hand
   * entry is not a tap, and the audit trail should never claim it was.
   */
  function logTimeEdit(job, action, detail) {
    job.eventHistory = Array.isArray(job.eventHistory) ? job.eventHistory : [];
    job.eventHistory.push({ id: uid(), action, occurredAt: new Date().toISOString(), detail });
  }

  /** The first moment ever worked, which is what the invoice reads. */
  function syncStartedAt(job) {
    const first = workSessions(job)[0];
    if (first) job.startedAt = first.startedAt;
  }

  /**
   * Saves one hand-entered span of work — a date, a clock-in and a clock-out —
   * onto the job. Used by the Done button on each row and by Anya.
   *
   * Every refusal returns a sentence, never a silent no: this is money on a
   * customer's invoice, and a row that looked saved but was not is a day of
   * work billed at zero.
   */
  function commitWorkSession(job, { entryId = "", date, start, end }) {
    if (job.status === "invoiced") {
      return { ok: false, message: "That invoice is filed. Unsubmit it before changing the hours." };
    }
    const existing = entryId
      ? (job.timeEntries || []).find((entry) => entry.id === entryId && !entry.voided)
      : null;
    if (entryId && !existing) {
      return { ok: false, message: "That worked time is no longer on the job." };
    }
    const running = Boolean(existing && !existing.endedAt);

    if (!date) return { ok: false, message: "Pick the date you worked first." };
    if (!start) return { ok: false, message: "Set the clock-in time first." };
    if (!running && !end) return { ok: false, message: "Set the clock-out time first." };

    const startDate = fromDateAndTime(date, start);
    if (!startDate) return { ok: false, message: "That clock-in date and time isn't valid." };

    let endDate = null;
    let crossedMidnight = false;
    if (!running) {
      endDate = fromDateAndTime(date, end);
      if (!endDate) return { ok: false, message: "That clock-out time isn't valid." };
      if (endDate.getTime() <= startDate.getTime()) {
        // A shift that ends earlier in the day than it started is a shift that
        // ran past midnight, not a typo to reject — 10 PM to 1 AM is a night.
        endDate = new Date(endDate.getTime() + 24 * 60 * 60 * 1000);
        crossedMidnight = true;
      }
      if (endDate.getTime() - startDate.getTime() > 24 * 60 * 60 * 1000) {
        return { ok: false, message: "That span is longer than a day. Split it into separate times." };
      }
    }

    // A minute of slack: phone clocks drift, and a time set to "right now"
    // should not be refused for landing a few seconds ahead of Date.now().
    const ceiling = Date.now() + 60_000;
    if (startDate.getTime() > ceiling) {
      return { ok: false, message: "Worked time can't be in the future." };
    }
    if (endDate && endDate.getTime() > ceiling) {
      return { ok: false, message: "That clock-out time is in the future." };
    }

    const startIso = startDate.toISOString();
    const endIso = endDate ? endDate.toISOString() : null;

    // Two spans that overlap bill the same minutes twice.
    const clash = workSessions(job).find((entry) => {
      if (existing && entry.id === existing.id) return false;
      const otherStart = Date.parse(entry.startedAt);
      const otherEnd = entry.endedAt ? Date.parse(entry.endedAt) : Date.now();
      const thisEnd = endDate ? endDate.getTime() : Date.now();
      return startDate.getTime() < otherEnd && thisEnd > otherStart;
    });
    if (clash) {
      return {
        ok: false,
        message: `That overlaps the time already saved for ${spokenSpan(clash.startedAt, clash.endedAt)}.`
      };
    }

    // Done on a row he did not actually change is not a correction. Writing one
    // anyway fills the audit trail with edits that never happened, and pushes a
    // job sync for nothing.
    if (existing && existing.startedAt === startIso && (running || existing.endedAt === endIso)) {
      return { ok: true, message: "That one was already saved.", entryId: existing.id };
    }

    // The details panel autosaves on a debounce; flushing it first keeps a
    // half-typed rate or note from being written back over this save.
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    let saved;
    if (existing) {
      existing.startedAt = startIso;
      if (!running) existing.endedAt = endIso;
      saved = existing;
      logTimeEdit(job, "time_edited", running
        ? `Clock-in moved to ${calendarDate(startIso)} · ${clockTime(startIso)}`
        : spokenSpan(startIso, existing.endedAt));
    } else {
      saved = { id: uid(), kind: "work", startedAt: startIso, endedAt: endIso, voided: false };
      job.timeEntries.push(saved);
      logTimeEdit(job, "time_added", spokenSpan(startIso, endIso));
    }

    // Hand-entered work on a job that was never clocked into leaves it off the
    // clock, not still a draft — that is what enables Finish invoice.
    if (job.status === "draft") job.status = "clocked_out";
    syncStartedAt(job);
    if (job.invoice) job.invoice = invoiceDraft(job);
    queueJobSync(job);

    const span = hoursMinutes(
      endDate ? Math.floor((endDate.getTime() - startDate.getTime()) / 1000) : 0
    );
    const message = running
      ? `Clock-in moved to ${clockTime(startIso)}.`
      : `Saved ${clockTime(startIso)} – ${clockTime(endIso)}${crossedMidnight ? " (next day)" : ""} · ${span.hours}h ${String(span.minutes).padStart(2, "0")}m.`;
    return { ok: true, message, entryId: saved.id };
  }

  /**
   * Takes one worked time back off the invoice. The row is tombstoned rather
   * than deleted: the cloud merges timeEntries as a union of ids, so a deleted
   * row would be handed straight back by the next sync and billed again.
   */
  function voidWorkSession(job, entryId) {
    if (job.status === "invoiced") {
      return { ok: false, message: "That invoice is filed. Unsubmit it before changing the hours." };
    }
    const entry = (job.timeEntries || []).find((item) => item.id === entryId && !item.voided);
    if (!entry) return { ok: false, message: "That worked time is no longer on the job." };
    if (!entry.endedAt) {
      return { ok: false, message: "That one is still running. Clock out first." };
    }
    if (typeof flushOpenJobAutosave === "function") flushOpenJobAutosave();
    const span = spokenSpan(entry.startedAt, entry.endedAt);
    entry.voided = true;
    logTimeEdit(job, "time_removed", span);
    syncStartedAt(job);
    if (job.invoice) job.invoice = invoiceDraft(job);
    queueJobSync(job);
    return { ok: true, message: `Removed ${span} from the invoice.` };
  }

  function timerAction(job, action, { skipConfirm = false } = {}) {
    const now = new Date().toISOString();
    // Work spans only: a job carried over from the break era can still hold a
    // dangling break entry, and closing that one instead would leave the real
    // billable span running forever.
    const openEntry = job.timeEntries.find((entry) => entry.kind === "work" && !entry.endedAt);
    const onTheClock = job.status === "in_progress";

    if (action === "clock_in" && (job.status === "draft" || job.status === "clocked_out")) {
      job.status = "in_progress";
      // startedAt is the first time this job was ever worked, not the latest
      // clock in — the invoice and its editable "clocked in" field read it.
      if (!job.startedAt) job.startedAt = now;
      job.timeEntries.push({ id: uid(), kind: "work", startedAt: now, endedAt: null });
      // Persist this single event immediately, before anything else.
      logClockEvent(job, "clock_in", now);
      notify("Clocked in. Billable time is running.");
    } else if (action === "clock_out" && onTheClock) {
      if (openEntry) openEntry.endedAt = now;
      job.status = "clocked_out";
      logClockEvent(job, "clock_out", now);
      notify("Clocked out. Billable time is stopped — clock back in whenever.");
    } else if (action === "finish" && (onTheClock || job.status === "clocked_out" || job.status === "draft")) {
      // Voice already read the job back and heard an explicit yes.
      if (!skipConfirm && !window.confirm("Finish this project, close the timer, and file the invoice for payment?")) return;
      // Finishing while still on the clock is also a clock out, and it is
      // recorded as its own durable event before the invoice is filed.
      if (onTheClock) {
        if (openEntry) openEntry.endedAt = now;
        logClockEvent(job, "clock_out", now);
      }
      job.status = "completed";
      job.endedAt = now;
      job.eventHistory = Array.isArray(job.eventHistory) ? job.eventHistory : [];
      job.eventHistory.push({ id: uid(), action: "finished", occurredAt: now });
      const invoice = upsertInvoice(job);
      renderJob();
      notify(`${invoice.invoiceNumber}: invoice can be sent. Tap Share invoice.`);
      return;
    } else {
      notify("That timer action is not available right now.", true);
      return;
    }

    queueJobSync(job);
    renderJob();
  }

  function updateLiveTimer() {
    const job = selectedJobId ? findJob(selectedJobId) : null;
    if (!job) return;
    const work = $("liveWorkTimer");
    const summary = $("billableSummary");
    if (work) work.textContent = duration(billableSeconds(job));
    if (summary) summary.textContent = duration(billableSeconds(job));
  }

  function addMaterialRow(values = {}) {
    const row = document.createElement("div");
    row.className = "material-row";
    row.dataset.materialId = values.id || uid();
    row.innerHTML = `
      <label class="field">
        <span>Material</span>
        <input name="materialDescription" autocomplete="off" value="" placeholder="Alternator">
      </label>
      <button class="icon-button" type="button" aria-label="Remove material">×</button>`;
    const input = row.querySelector('[name="materialDescription"]');
    if (values.description) input.value = String(values.description);
    row.querySelector("button").addEventListener("click", () => {
      if (materialRows.children.length === 1) {
        input.value = "";
        row.dataset.materialId = uid();
      } else {
        row.remove();
      }
      scheduleJobDraftAutosave();
    });
    materialRows.appendChild(row);
  }

  /** Asides captured while talking the current sheet in, newest last. */
  let agentNotes = [];

  function loadJobDraft() {
    try {
      return JSON.parse(localStorage.getItem(NEW_JOB_DRAFT_STORAGE) || "null");
    } catch {
      return null;
    }
  }

  function clearJobDraft() {
    try {
      localStorage.removeItem(NEW_JOB_DRAFT_STORAGE);
    } catch {
      // Ignore storage errors clearing the draft.
    }
  }

  function saveJobDraft() {
    const data = new FormData(jobForm);
    const materials = [...materialRows.querySelectorAll(".material-row")]
      .map((row) => String(row.querySelector('[name="materialDescription"]')?.value || "").trim())
      .filter(Boolean);
    const draft = {
      customerName: String(data.get("customerName") || ""),
      customerPhone: String(data.get("customerPhone") || ""),
      customerEmail: String(data.get("customerEmail") || ""),
      vehicleYear: String(data.get("vehicleYear") || ""),
      vehicleMake: String(data.get("vehicleMake") || ""),
      vehicleModel: String(data.get("vehicleModel") || ""),
      vehiclePlate: String(data.get("vehiclePlate") || ""),
      vehicleVin: String(data.get("vehicleVin") || ""),
      vehicleOdometer: String(data.get("vehicleOdometer") || ""),
      jobType: String(data.get("jobType") || ""),
      inspectionKind: String(data.get("inspectionKind") || ""),
      agreedWork: String(data.get("agreedWork") || ""),
      laborRate: String(data.get("laborRate") || ""),
      materials,
      // Things he mentioned in passing that are not form fields. They ride on
      // the draft rather than in a variable so a stopped conversation, or a
      // phone that locked in his pocket, does not lose them.
      agentNotes
    };
    const isEmpty = Object.values(draft).every((value) =>
      Array.isArray(value) ? value.length === 0 : !value);
    if (isEmpty) {
      clearJobDraft();
      return;
    }
    try {
      localStorage.setItem(NEW_JOB_DRAFT_STORAGE, JSON.stringify(draft));
      setJobDraftState("draft");
      notifyAutoSaved();
    } catch {
      // Job list storage may be full; the explicit Create job save still works.
    }
  }

  let jobDraftAutosaveTimer = null;
  function scheduleJobDraftAutosave() {
    setJobDraftState("typing");
    clearTimeout(jobDraftAutosaveTimer);
    jobDraftAutosaveTimer = setTimeout(saveJobDraft, 500);
  }

  /**
   * The one place the New Job sheet says out loud whether the work is safe.
   * A toast disappears; this stays put next to the Save button so the answer
   * is on screen at the moment the question gets asked.
   */
  function setJobDraftState(mode) {
    const pill = $("jobDraftState");
    if (!pill) return;
    const copy = {
      idle: "Auto-saving",
      typing: "Saving…",
      draft: "Draft saved",
      saved: "Saved"
    };
    pill.textContent = copy[mode] || copy.idle;
    pill.dataset.state = mode;
  }

  // Every field the ledger cannot do without. `required` stays on the markup
  // for assistive tech, but the form is `novalidate` so this list — not a
  // native bubble pinned to a field scrolled out of the sheet — is what the
  // mechanic actually reads when a tap on Save appears to do nothing.
  const REQUIRED_JOB_FIELDS = [
    ["customerName", "customer name"],
    ["vehicleMake", "vehicle make"],
    ["vehicleModel", "vehicle model"],
    ["agreedWork", "work description"],
    ["laborRate", "labor rate"]
  ];

  function showJobFormError(message) {
    const box = $("jobFormError");
    box.textContent = message;
    box.classList.remove("hidden");
  }

  function focusJobField(name) {
    let field = jobForm.querySelector(`[name="${name}"]`);
    if (!field) return;
    if (name === "customerName") {
      field = $("customerFirst") || field;
      showCarFields();
    }
    const step = field.closest?.("[data-step]");
    if (step) showWizardStep(Number(step.dataset.step));
    field.focus?.();
    field.scrollIntoView?.({ block: "center" });
  }

  function applyJobDraft(draft) {
    setField(jobForm, "customerName", draft.customerName || "");
    setField(jobForm, "customerPhone", draft.customerPhone || "");
    setField(jobForm, "customerEmail", draft.customerEmail || "");
    setField(jobForm, "vehicleYear", draft.vehicleYear || "");
    setField(jobForm, "vehicleMake", draft.vehicleMake || "");
    setField(jobForm, "vehicleModel", draft.vehicleModel || "");
    setField(jobForm, "vehiclePlate", draft.vehiclePlate || "");
    setField(jobForm, "vehicleVin", draft.vehicleVin || "");
    setField(jobForm, "vehicleOdometer", draft.vehicleOdometer || "");
    setField(jobForm, "jobType", draft.jobType || "");
    setField(jobForm, "inspectionKind", draft.inspectionKind || "");
    setField(jobForm, "agreedWork", draft.agreedWork || "");
    setField(jobForm, "laborRate", draft.laborRate || "");
    agentNotes = Array.isArray(draft.agentNotes) ? [...draft.agentNotes] : [];
    materialRows.innerHTML = "";
    const materials = Array.isArray(draft.materials) && draft.materials.length ? draft.materials : [""];
    materials.forEach((description) => addMaterialRow({ description }));
  }

  function openJobDialog() {
    jobForm.reset();
    agentNotes = [];
    const draft = loadJobDraft();
    if (draft) {
      applyJobDraft(draft);
      notify("Restored your unsaved job draft.");
    } else {
      materialRows.innerHTML = "";
      addMaterialRow();
    }
    $("jobFormError").classList.add("hidden");
    setJobDraftState(draft ? "draft" : "idle");
    jobForm.classList.remove("wizard-all");
    renderCarPicker();
    showCarFields();
    syncNameParts();
    applyJobType(String(new FormData(jobForm).get("jobType") || ""));
    renderWizardRates();
    showWizardStep(1);
    jobDialog.showModal();
  }

  // ------------------------------------------------------------ the wizard
  //
  // Three steps, one question each: who and what car, repair or inspection,
  // then the work and the rate. Every field keeps its name, so Anya, the
  // draft autosave and the submit handler read the form exactly as before.

  function showWizardStep(step) {
    for (const section of jobForm.querySelectorAll("[data-step]")) {
      section.classList.toggle("is-current", Number(section.dataset.step) === step);
    }
    for (const dot of jobForm.querySelectorAll("[data-step-dot]")) {
      const n = Number(dot.dataset.stepDot);
      dot.classList.toggle("is-current", n === step);
      dot.classList.toggle("is-done", n < step);
    }
    jobForm.dataset.step = String(step);
    const create = $("createJobButton");
    if (create) create.hidden = step !== 3 && !jobForm.classList.contains("wizard-all");
    jobForm.closest("dialog")?.scrollTo?.({ top: 0 });
  }

  /** First + last name boxes ⇄ the one customerName field everything reads. */
  function syncNameParts() {
    const full = String(jobForm.querySelector('[name="customerName"]')?.value || "");
    const parts = FLOW ? FLOW.splitName(full) : { first: full, last: "" };
    if ($("customerFirst")) $("customerFirst").value = parts.first;
    if ($("customerLast")) $("customerLast").value = parts.last;
  }

  function syncNameFull() {
    const full = [$("customerFirst")?.value, $("customerLast")?.value].map((part) => String(part || "").trim()).filter(Boolean).join(" ");
    const field = jobForm.querySelector('[name="customerName"]');
    if (field) field.value = full;
  }

  /** A picked car hides the list and the fields; Change brings both back. */
  function showPickedCar(car) {
    $("carPicker")?.classList.add("hidden");
    $("newCustomerFields")?.classList.add("hidden");
    $("pickedCar")?.classList.remove("hidden");
    $("pickedCarTitle").textContent = [car.vehicleYear, car.vehicleMake, car.vehicleModel].filter(Boolean).join(" ") || "Vehicle";
    $("pickedCarOwner").textContent = [car.customerName, car.customerPhone, car.vehiclePlate].filter(Boolean).join(" · ");
  }

  function showCarFields() {
    $("pickedCar")?.classList.add("hidden");
    $("newCustomerFields")?.classList.remove("hidden");
    const heading = $("customerHeading");
    if (heading) heading.textContent = String(jobForm.querySelector('[name="customerName"]')?.value || "").trim() ? "Customer" : "New customer";
  }

  function applyJobType(type) {
    const inspection = type === "inspection";
    for (const button of jobForm.querySelectorAll("[data-job-type]")) {
      button.classList.toggle("is-on", button.dataset.jobType === type);
      button.setAttribute("aria-pressed", String(button.dataset.jobType === type));
    }
    $("inspectionKindSection")?.classList.toggle("hidden", !inspection);
    const kind = String(jobForm.querySelector('[name="inspectionKind"]')?.value || "");
    for (const button of jobForm.querySelectorAll("[data-inspection-kind]")) {
      button.classList.toggle("is-on", button.dataset.inspectionKind === kind);
      button.setAttribute("aria-pressed", String(button.dataset.inspectionKind === kind));
    }
    if ($("workHeading")) $("workHeading").textContent = inspection ? "Anything they want you to look at?" : "What work are you doing?";
    if ($("workLabel")) $("workLabel").textContent = inspection ? "Notes (optional)" : "Work description";
  }

  function renderWizardRates() {
    const box = $("wizardRates");
    const settings = shopSettings();
    if (!box) return;
    const rateInput = jobForm.querySelector('[name="laborRate"]');
    const rates = (settings?.rates || []).filter((rate) => rate.cents > 0);
    if (rateInput && !String(rateInput.value || "").trim()) {
      const preset = FLOW ? FLOW.defaultRate(settings) : null;
      if (preset?.cents) rateInput.value = (preset.cents / 100).toFixed(2);
    }
    const current = parseCents(rateInput?.value);
    box.closest(".field")?.classList.toggle("hidden", rates.length < 2);
    box.innerHTML = rates.map((rate) => `<button type="button" class="rate-chip${rate.cents === current ? " is-on" : ""}" data-wizard-rate="${rate.cents}" aria-pressed="${rate.cents === current}">${escapeHtml(rate.name)} · ${money(rate.cents)}/hr</button>`).join("");
  }

  jobForm.addEventListener("click", (event) => {
    const go = event.target.closest("[data-wizard-go]");
    const type = event.target.closest("[data-job-type]");
    const kind = event.target.closest("[data-inspection-kind]");
    const rate = event.target.closest("[data-wizard-rate]");
    if (go) {
      const step = Number(go.dataset.wizardGo);
      if (step === 2) {
        const data = new FormData(jobForm);
        const missing = REQUIRED_JOB_FIELDS.slice(0, 3).filter(([name]) => !String(data.get(name) || "").trim());
        if (missing.length) {
          showJobFormError(`Add the ${missing.map(([, label]) => label).join(" and ")} first.`);
          focusJobField(missing[0][0]);
          return;
        }
      }
      $("jobFormError").classList.add("hidden");
      showWizardStep(step);
    } else if (type) {
      setField(jobForm, "jobType", type.dataset.jobType);
      applyJobType(type.dataset.jobType);
      showWizardStep(3);
      if (type.dataset.jobType === "repair") jobForm.querySelector('[name="agreedWork"]')?.focus?.();
    } else if (kind) {
      setField(jobForm, "inspectionKind", kind.dataset.inspectionKind);
      applyJobType("inspection");
    } else if (rate) {
      setField(jobForm, "laborRate", (Number(rate.dataset.wizardRate) / 100).toFixed(2));
      renderWizardRates();
    } else if (event.target.closest("#changeCarButton")) {
      for (const name of ["customerName", "customerPhone", "customerEmail", "vehicleYear", "vehicleMake", "vehicleModel", "vehiclePlate", "vehicleVin"]) {
        setField(jobForm, name, "");
      }
      syncNameParts();
      renderCarPicker();
      showCarFields();
    } else if (event.target.closest("#editPickedCar")) {
      showCarFields();
    }
  });

  jobForm.addEventListener("input", (event) => {
    if (event.target.id === "customerFirst" || event.target.id === "customerLast") syncNameFull();
    else if (event.target.name === "customerName") syncNameParts();
    else if (event.target.name === "jobType") applyJobType(event.target.value);
  });

  function openNewJob() {
    // The form opens on the tap, signal or not. Waiting on the cloud first
    // froze the button on a weak signal and never opened the form when the
    // sync failed. A job saved without signal waits in the queue and goes up
    // when service returns, like every other change.
    openJobDialog();
    void syncFromCloud().catch(() => setSyncStatus(navigator.onLine ? "error" : "pending"));
  }

  function closeJobDialog() {
    clearTimeout(jobDraftAutosaveTimer);
    saveJobDraft();
    jobDialog.close();
  }

  jobForm.addEventListener("input", scheduleJobDraftAutosave);
  jobForm.addEventListener("change", scheduleJobDraftAutosave);

  jobForm.addEventListener("submit", (event) => {
    event.preventDefault();
    // An inspection names itself when he typed no notes.
    if (jobForm.querySelector('[name="jobType"]')?.value === "inspection" && !String(jobForm.querySelector('[name="agreedWork"]')?.value || "").trim()) {
      setField(jobForm, "agreedWork", jobForm.querySelector('[name="inspectionKind"]')?.value === "prepurchase" ? "Pre-purchase inspection" : "Walk-around inspection");
    }
    const data = new FormData(jobForm);

    const missing = REQUIRED_JOB_FIELDS.filter(([name]) => !String(data.get(name) || "").trim());
    if (missing.length) {
      const names = missing.map(([, label]) => label);
      showJobFormError(
        names.length === 1
          ? `Add the ${names[0]} and the job will save.`
          : `Add the ${names.slice(0, -1).join(", ")} and ${names.at(-1)} and the job will save.`
      );
      focusJobField(missing[0][0]);
      // Nothing is lost while the missing field is filled in.
      saveJobDraft();
      return;
    }

    const laborRateCents = parseCents(data.get("laborRate"));
    if (!laborRateCents) {
      showJobFormError("Enter a labor rate greater than zero.");
      focusJobField("laborRate");
      saveJobDraft();
      return;
    }

    const materials = [...materialRows.querySelectorAll(".material-row")]
      .map((row) => {
        const description = row.querySelector('[name="materialDescription"]').value.trim();
        return {
          id: row.dataset.materialId || uid(),
          description
        };
      })
      .filter((item) => item.description);

    const job = {
      id: jobId(),
      customerName: String(data.get("customerName") || "").trim(),
      // Kept on the record for calling and texting the customer. It is not
      // published anywhere: the portal groups by name + phone so two people
      // who share a name stay apart, but never sends the number to the page.
      customerPhone: String(data.get("customerPhone") || "").trim(),
      customerEmail: String(data.get("customerEmail") || "").trim(),
      vehicleYear: String(data.get("vehicleYear") || "").trim(),
      vehicleMake: String(data.get("vehicleMake") || "").trim(),
      vehicleModel: String(data.get("vehicleModel") || "").trim(),
      vehiclePlate: String(data.get("vehiclePlate") || "").trim().toUpperCase(),
      vehicleVin: String(data.get("vehicleVin") || "").replace(/\s+/g, "").toUpperCase().slice(0, 17),
      vehicleOdometer: String(data.get("vehicleOdometer") || "").trim().slice(0, 12),
      jobType: ["repair", "inspection"].includes(String(data.get("jobType"))) ? String(data.get("jobType")) : "",
      inspectionKind: ["walkaround", "prepurchase"].includes(String(data.get("inspectionKind"))) ? String(data.get("inspectionKind")) : "",
      rateName: FLOW ? FLOW.rateForCents(shopSettings(), laborRateCents)?.name || "" : "",
      laborRateCents,
      agreedWork: String(data.get("agreedWork") || "").trim(),
      materials,
      suggestions: "",
      status: "draft",
      receiptReview: false,
      laborAmountCents: null,
      laborAdjustmentCents: 0,
      difficultyLevel: "Standard",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      timeEntries: [],
      eventHistory: [],
      receipts: [],
      invoice: null,
      updatedAt: new Date().toISOString()
    };

    state.jobs.push(job);
    // Written to this phone before anything else can throw or navigate away.
    queueJobSync(job);
    clearTimeout(jobDraftAutosaveTimer);
    clearJobDraft();
    setJobDraftState("saved");
    jobDialog.close();
    notify(`${job.customerName} saved · ${job.id}`);
    openJob(job.id);
    void confirmJobSaved(job);
    // An inspection is priced from what he finds (Recommend at its end).
    if (job.jobType !== "inspection") void autoAiEstimate(job);
  });

  /**
   * Says where the new customer actually ended up. "Created" on its own is the
   * claim that caused the distrust: it was true of this phone's storage and
   * said nothing about the cloud, so a job that never uploaded still looked
   * filed right up until the phone forgot it.
   */
  async function confirmJobSaved(job) {
    try {
      await flushSyncQueue();
    } catch {
      // The queue state below is the honest answer either way.
    }
    if (pendingJobIds().includes(job.id)) {
      notify(`${job.customerName} is saved on this phone. It uploads by itself when service returns.`);
      return;
    }
    notify(`${job.customerName} saved to the cloud ledger · ${job.id}`);
  }

  function draftTotalCents() {
    return draftReceipts.reduce((total, receipt) => total + Number(receipt.amountCents || 0), 0);
  }

  function vendorKey(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function knownVendorSpellings(job) {
    const names = [];
    for (const receipt of job?.receipts || []) {
      const name = String(receipt.vendor || "").trim();
      if (name) names.push(name);
    }
    for (const draft of draftReceipts) {
      const name = String(draft.vendor || "").trim();
      if (name) names.push(name);
    }
    return names;
  }

  function cleanVendorName(value) {
    return String(value || "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/\s+(?:store\s*)?#?\d[\w-]*$/i, "")
      .replace(/\s+#\d[\w-]*$/g, "")
      .replace(/\s+\d{2,}[\w-]*$/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function canonicalizeVendor(candidate, job = findJob(receiptJobId)) {
    const cleaned = cleanVendorName(candidate);
    if (!cleaned) return "";
    const key = vendorKey(cleaned);
    if (!key) return cleaned;
    const known = knownVendorSpellings(job).map(cleanVendorName);
    for (const name of known) {
      if (vendorKey(name) === key) return name;
    }
    for (const name of known) {
      const prior = vendorKey(name);
      if (!prior || prior[0] !== key[0]) continue;
      if (key.startsWith(prior) || prior.startsWith(key)) return name;
    }
    return cleaned;
  }

  function draftAmountAbs(receipt) {
    return Math.abs(Number(receipt.amountCents || 0));
  }

  function draftAmountSign(receipt) {
    return Number(receipt.amountCents || 0) < 0 ? -1 : 1;
  }

  function clearDraftReceipts() {
    draftReceipts.forEach((receipt) => {
      if (receipt.previewUrl) URL.revokeObjectURL(receipt.previewUrl);
    });
    draftReceipts = [];
  }

  function clearReceiptCapture() {
    const fileInput = $("receiptFile");
    if (fileInput) fileInput.value = "";
    receiptForm.querySelector('[name="vendor"]').value = "";
    const orderInput = receiptForm.querySelector('[name="receiptParts"]') || receiptForm.querySelector('[name="orderId"]');
    if (orderInput) orderInput.value = "";
    receiptForm.querySelector('[name="amount"]').value = "";
    $("receiptFormError").classList.add("hidden");
    $("receiptFormError").textContent = "";
    $("receiptPreview").classList.add("hidden");
    $("receiptPreview").innerHTML = "";
    setScanStatus("");
    clearSuggestRow();
    pendingScan = { vendor: "", amount: 0, orderId: "", receiptParts: "" };
    pendingCapture = null;
    if (receiptPreviewUrl) URL.revokeObjectURL(receiptPreviewUrl);
    receiptPreviewUrl = null;
  }

  function receiptErrorMessage(error) {
    const message = String(error?.message || error || "").trim();
    if (/quota|storage|space/i.test(message)) {
      return "Phone storage for this app is full. Free space or clear old jobs, then retry.";
    }
    if (message) return message;
    return "The receipt could not be saved. Retry the photo.";
  }

  function updateFileAllButton() {
    const button = $("fileAllReceiptsButton");
    if (!button) return;
    button.disabled = !draftReceipts.length;
    button.textContent = draftReceipts.length
      ? `File All Receipts (${draftReceipts.length})`
      : "File All Receipts";
  }

  async function refreshFiledReceiptsPanel() {
    const job = findJob(receiptJobId);
    const draftList = $("draftReceiptsList");
    const filedList = $("filedReceiptsList");
    const total = $("filedReceiptsTotal");
    if (!draftList || !filedList || !total) return;

    if (!draftReceipts.length) {
      draftList.innerHTML = `<p class="receipt-empty">No receipts staged yet. Take a photo or choose from your library, confirm vendor and amount, then Add a Receipt.</p>`;
    } else {
      draftList.innerHTML = draftReceipts.map((receipt) => `
        <article class="filed-receipt-card" data-draft-card="${escapeHtml(receipt.id)}">
          <button type="button" class="filed-receipt-photo" data-draft-preview="${escapeHtml(receipt.id)}">
            <span class="receipt-thumb"><img src="${escapeHtml(receipt.previewUrl)}" alt=""></span>
          </button>
          <div class="filed-receipt-body">
            <div class="filed-receipt-chips">
              ${receipt.suggestedVendor ? `<button type="button" class="receipt-suggest-chip" data-draft-apply="${escapeHtml(receipt.id)}" data-field="vendor" data-value="${escapeHtml(receipt.suggestedVendor)}">Saw ${escapeHtml(receipt.suggestedVendor)}</button>` : ""}
              ${receipt.suggestedAmountCents ? `<button type="button" class="receipt-suggest-chip" data-draft-apply="${escapeHtml(receipt.id)}" data-field="amount" data-value="${(receipt.suggestedAmountCents / 100).toFixed(2)}">Suggested ${money(receipt.suggestedAmountCents)}</button>` : ""}
            </div>
            <label class="field">
              <span>Vendor</span>
              <input data-draft-vendor="${escapeHtml(receipt.id)}" value="${escapeHtml(receipt.vendor || "")}" placeholder="Vendor">
            </label>
            <label class="field">
              <span>Receipt amount</span>
              <span class="money-input draft-amount-input">
                <b>$</b>
                <input data-draft-amount="${escapeHtml(receipt.id)}" inputmode="decimal" value="${draftAmountAbs(receipt) ? (draftAmountAbs(receipt) / 100).toFixed(2) : ""}" placeholder="0.00">
                <button type="button" class="amount-sign-toggle" data-draft-sign="${escapeHtml(receipt.id)}" aria-label="Toggle add or subtract">${draftAmountSign(receipt) < 0 ? "−" : "+"}</button>
              </span>
            </label>
            <button type="button" class="button button-quiet" data-remove-draft="${escapeHtml(receipt.id)}">Remove</button>
          </div>
        </article>`).join("");
      draftList.querySelectorAll("[data-remove-draft]").forEach((button) => {
        button.addEventListener("click", () => {
          const id = button.dataset.removeDraft;
          const index = draftReceipts.findIndex((item) => item.id === id);
          if (index === -1) return;
          const [removed] = draftReceipts.splice(index, 1);
          if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
          refreshFiledReceiptsPanel();
        });
      });
      draftList.querySelectorAll("[data-draft-apply]").forEach((button) => {
        button.addEventListener("click", () => {
          const draft = draftReceipts.find((item) => item.id === button.dataset.draftApply);
          if (!draft) return;
          if (button.dataset.field === "vendor") {
            draft.vendor = canonicalizeVendor(button.dataset.value || "");
            const input = draftList.querySelector(`[data-draft-vendor="${draft.id}"]`);
            if (input) input.value = draft.vendor;
          } else {
            const sign = draftAmountSign(draft);
            draft.amountCents = sign * parseCents(button.dataset.value);
            const input = draftList.querySelector(`[data-draft-amount="${draft.id}"]`);
            if (input) input.value = (draftAmountAbs(draft) / 100).toFixed(2);
          }
          button.classList.add("is-applied");
          refreshFiledReceiptsPanel();
        });
      });
      draftList.querySelectorAll("[data-draft-vendor]").forEach((input) => {
        input.addEventListener("change", () => {
          const draft = draftReceipts.find((item) => item.id === input.dataset.draftVendor);
          if (!draft) return;
          draft.vendor = canonicalizeVendor(input.value.trim());
          input.value = draft.vendor;
        });
      });
      draftList.querySelectorAll("[data-draft-amount]").forEach((input) => {
        input.addEventListener("change", () => {
          const draft = draftReceipts.find((item) => item.id === input.dataset.draftAmount);
          if (!draft) return;
          draft.amountCents = draftAmountSign(draft) * parseCents(input.value);
          refreshFiledReceiptsPanel();
        });
      });
      draftList.querySelectorAll("[data-draft-sign]").forEach((button) => {
        button.addEventListener("click", () => {
          const draft = draftReceipts.find((item) => item.id === button.dataset.draftSign);
          if (!draft || !draft.amountCents) {
            if (draft) draft.amountCents = draft.amountCents ? -Math.abs(draft.amountCents) : 0;
            refreshFiledReceiptsPanel();
            return;
          }
          draft.amountCents = -draft.amountCents;
          refreshFiledReceiptsPanel();
        });
      });
    }

    if (!job || !job.receipts.length) {
      filedList.innerHTML = `<p class="receipt-empty">None filed on this job yet.</p>`;
    } else {
      const rows = await Promise.all([...job.receipts].reverse().map(async (receipt) => {
        const stored = await getReceiptForJob(job.id, receipt.id);
        let image = `<span class="receipt-thumb">▧</span>`;
        if (stored?.blob) {
          const url = URL.createObjectURL(stored.blob);
          activeObjectUrls.push(url);
          image = `<span class="receipt-thumb"><img src="${escapeHtml(url)}" alt=""></span>`;
        }
        return `
          <article class="filed-receipt-card">
            <button type="button" class="filed-receipt-photo" data-receipt-id="${escapeHtml(receipt.id)}">${image}</button>
            <div class="filed-receipt-body">
              <strong>${escapeHtml(receipt.vendor || receipt.filename)}</strong>
              <small>${calendarDate(receipt.createdAt)} · ${money(receipt.amountCents)}</small>
            </div>
          </article>`;
      }));
      filedList.innerHTML = rows.join("");
      filedList.querySelectorAll("[data-receipt-id]").forEach((button) => {
        button.addEventListener("click", () => viewReceipt(button.dataset.receiptId));
      });
    }

    const filedCents = job ? receiptTotal(job) : 0;
    const stagedCents = draftTotalCents();
    const combined = filedCents + stagedCents;
    const stagedNote = draftReceipts.length
      ? ` · ${draftReceipts.length} ready to file (${money(stagedCents)})`
      : "";
    total.innerHTML = `
      <span>${(job?.receipts.length || 0)} filed${stagedNote}</span>
      <strong>${money(combined)}</strong>`;
    updateFileAllButton();
  }

  function openReceiptDialog(jobIdValue) {
    receiptJobId = jobIdValue;
    clearReceiptCapture();
    refreshFiledReceiptsPanel();
    receiptDialog.showModal();
  }

  function closeReceiptDialog() {
    if (draftReceipts.length) {
      const proceed = window.confirm(`Discard ${draftReceipts.length} receipt${draftReceipts.length === 1 ? "" : "s"} that are ready to file?`);
      if (!proceed) return;
      clearDraftReceipts();
    }
    clearReceiptCapture();
    receiptDialog.close();
    if (selectedJobId) renderJob();
  }

  function setScanStatus(message, tone = "") {
    const element = $("receiptScanStatus");
    if (!element) return;
    element.textContent = message || "";
    element.className = `receipt-scan-status${tone ? ` ${tone}` : ""}${message ? "" : " hidden"}`;
  }

  function clearSuggestRow() {
    const row = $("receiptSuggestRow");
    if (!row) return;
    row.innerHTML = "";
    row.classList.add("hidden");
  }

  function renderSuggestRow(vendor, amount, receiptParts = "") {
    const row = $("receiptSuggestRow");
    if (!row) return;
    const chips = [];
    if (vendor) {
      chips.push(`<button type="button" class="receipt-suggest-chip" data-apply="vendor" data-value="${escapeHtml(vendor)}">Vendor · ${escapeHtml(vendor)}</button>`);
    }
    if (receiptParts) {
      chips.push(`<button type="button" class="receipt-suggest-chip" data-apply="receiptParts" data-value="${escapeHtml(receiptParts)}">Receipt parts · ${escapeHtml(receiptParts)}</button>`);
    }
    if (amount) {
      chips.push(`<button type="button" class="receipt-suggest-chip" data-apply="amount" data-value="${amount.toFixed(2)}">Subtotal · $${amount.toFixed(2)}</button>`);
    }
    if (!chips.length) {
      clearSuggestRow();
      return;
    }
    row.innerHTML = `<p class="receipt-suggest-label">Tap if correct — or type it below</p>${chips.join("")}`;
    row.classList.remove("hidden");
    row.querySelectorAll("[data-apply]").forEach((button) => {
      button.addEventListener("click", () => {
        const field = button.dataset.apply;
        const value = button.dataset.value || "";
        if (field === "vendor") {
          const input = receiptForm.querySelector('[name="vendor"]');
          if (input) input.value = canonicalizeVendor(value);
        } else if (field === "receiptParts" || field === "orderId") {
          const input = receiptForm.querySelector('[name="receiptParts"]') || receiptForm.querySelector('[name="orderId"]');
          if (input) input.value = value;
        } else if (field === "amount") {
          const input = receiptForm.querySelector('[name="amount"]');
          if (input) input.value = value;
        }
        button.classList.add("is-applied");
      });
    });
  }

  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `${OCR_BASE}/tesseract.min.js`;
      script.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error("Scanner failed to load.")));
      script.onerror = () => reject(new Error("Scanner failed to load."));
      document.head.appendChild(script);
    });
  }

  function ocrWorker() {
    if (!ocrWorkerPromise) {
      ocrWorkerPromise = (async () => {
        const Tesseract = await loadTesseract();
        return Tesseract.createWorker("eng", 1, {
          workerPath: `${OCR_BASE}/worker.min.js`,
          corePath: `${OCR_BASE}/`,
          langPath: `${OCR_BASE}/`,
          gzip: true
        });
      })().catch((error) => {
        ocrWorkerPromise = null;
        throw error;
      });
    }
    return ocrWorkerPromise;
  }

  function readVendor(lines) {
    const skip = /(receipt|invoice|order|customer|copy|thank|welcome|store\s*#|tel|phone|www\.|http|\d{3}[-.\s]\d{3}[-.\s]\d{4})/i;
    for (const line of lines.slice(0, 8)) {
      const cleaned = line.replace(/[^A-Za-z0-9&'’.\- ]/g, " ").replace(/\s+/g, " ").trim();
      const letters = cleaned.replace(/[^A-Za-z]/g, "");
      if (letters.length < 3 || skip.test(cleaned)) continue;
      return cleanVendorName(
        cleaned
          .split(" ")
          .map((word) => (word.length > 2 && word === word.toUpperCase()
            ? word.charAt(0) + word.slice(1).toLowerCase()
            : word))
          .join(" ")
          .slice(0, 48)
      );
    }
    return "";
  }

  function readOrderId(lines) {
    const patterns = [
      /\b(?:order|ord|invoice|inv|ticket|trans(?:action)?|auth)\s*(?:id|no\.?|number|#)?\s*[:#]?\s*([A-Z0-9-]{4,})\b/i,
      /\b(?:order|ticket)\s+#?\s*([A-Z0-9-]{4,})\b/i,
      /#\s*([A-Z0-9]{5,})\b/
    ];
    for (const pattern of patterns) {
      for (const line of lines) {
        const match = pattern.exec(line);
        if (match?.[1]) return String(match[1]).trim().slice(0, 32);
      }
    }
    return "";
  }

  function amountsIn(line) {
    return [...line.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)[.,](\d{2})(?!\d)/g)]
      .map((match) => Number.parseFloat(`${match[1].replace(/,/g, "")}.${match[2]}`))
      .filter((value) => Number.isFinite(value));
  }

  function readAmountFromLines(lines, patterns) {
    for (const pattern of patterns) {
      for (const line of [...lines].reverse()) {
        if (!pattern.test(line)) continue;
        const values = amountsIn(line);
        if (values.length) return values[values.length - 1];
      }
    }
    return 0;
  }

  function readSubtotal(lines) {
    const subtotal = readAmountFromLines(lines, [
      /\bsub[\s-]*total\b/i,
      /\bmerchandise\s*total\b/i
    ]);
    if (subtotal) return subtotal;
    const total = readAmountFromLines(lines, [
      /\b(grand\s*total|amount\s*due|balance\s*due|total\s*due)\b/i,
      /\btotal\b/i
    ]);
    if (total) return total;
    const all = lines.flatMap(amountsIn);
    return all.length ? Math.max(...all) : 0;
  }

  async function readReceiptScan(blob) {
    const worker = await ocrWorker();
    const { data } = await worker.recognize(blob);
    const lines = String(data?.text || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) return { vendor: "", amount: 0, orderId: "", receiptParts: "", lines: [] };
    const orderId = readOrderId(lines);
    return {
      vendor: readVendor(lines),
      amount: readSubtotal(lines),
      orderId,
      receiptParts: orderId,
      lines
    };
  }

  async function scanReceipt(file) {
    setScanStatus("Reading receipt…");
    clearSuggestRow();
    pendingScan = { vendor: "", amount: 0, orderId: "", receiptParts: "" };
    try {
      const { vendor, amount, orderId, receiptParts, lines } = await readReceiptScan(file);
      if (!lines.length) {
        setScanStatus("Could not read this photo. Type the vendor and amount.", "warn");
        return;
      }
      const matchedVendor = canonicalizeVendor(vendor);
      const parts = receiptParts || orderId || "";
      pendingScan = { vendor: matchedVendor, amount, orderId: parts, receiptParts: parts };
      renderSuggestRow(matchedVendor, amount, parts);
      if (matchedVendor || amount || parts) {
        setScanStatus("Tap a suggestion if it looks right, or enter vendor and amount yourself.");
      } else {
        setScanStatus("Could not read this photo. Type the vendor and amount.", "warn");
      }
    } catch {
      setScanStatus("Scanner unavailable. Type the vendor and amount.", "warn");
    }
  }

  async function stageCompressedReceipt(blob, filename, scan = {}) {
    const vendor = canonicalizeVendor(scan.vendor || "");
    const amount = Number(scan.amount || 0);
    const receiptParts = String(scan.receiptParts || scan.orderId || "").trim();
    const previewUrl = URL.createObjectURL(blob);
    draftReceipts.push({
      id: uid(),
      blob,
      previewUrl,
      filename: filename || `receipt-${Date.now()}.jpg`,
      vendor,
      orderId: receiptParts,
      receiptParts,
      amountCents: amount ? Math.round(amount * 100) : 0,
      addCents: 0,
      subtractCents: 0,
      adjustCents: 0,
      adjustSign: 1,
      suggestedVendor: vendor,
      suggestedAmountCents: amount ? Math.round(amount * 100) : 0,
      createdAt: new Date().toISOString()
    });
  }

  async function ingestReceiptFiles(fileList, { autoStage = false } = {}) {
    const files = [...fileList].filter((file) => file && file.type.startsWith("image/"));
    if (!files.length) throw new Error("No receipt images were selected.");

    if (!autoStage) {
      const file = files[0];
      setScanStatus("Saving photo…");
      clearSuggestRow();
      pendingScan = { vendor: "", amount: 0, orderId: "", receiptParts: "" };
      const vendorInput = receiptForm.querySelector('[name="vendor"]');
      const orderInput = receiptForm.querySelector('[name="receiptParts"]') || receiptForm.querySelector('[name="orderId"]');
      const amountInput = receiptForm.querySelector('[name="amount"]');
      if (vendorInput) vendorInput.value = "";
      if (orderInput) orderInput.value = "";
      if (amountInput) amountInput.value = "";
      const blob = await compressReceipt(file);
      if (receiptPreviewUrl) URL.revokeObjectURL(receiptPreviewUrl);
      receiptPreviewUrl = URL.createObjectURL(blob);
      pendingCapture = { blob, filename: file.name || `receipt-${Date.now()}.jpg` };
      $("receiptPreview").innerHTML = `<img src="${escapeHtml(receiptPreviewUrl)}" alt="Receipt preview">`;
      $("receiptPreview").classList.remove("hidden");
      scanReceipt(blob);
      return { staged: 0, reviewed: 1 };
    }

    setScanStatus(`Reading ${files.length} receipt${files.length === 1 ? "" : "s"} from library…`);
    let staged = 0;
    for (const [index, file] of files.entries()) {
      setScanStatus(`Reading library receipt ${index + 1} of ${files.length}…`);
      const blob = await compressReceipt(file);
      let scan = { vendor: "", amount: 0 };
      try {
        scan = await readReceiptScan(blob);
      } catch {
        scan = { vendor: "", amount: 0 };
      }
      await stageCompressedReceipt(blob, file.name || `receipt-${Date.now()}.jpg`, scan);
      staged += 1;
    }
    clearReceiptCapture();
    await refreshFiledReceiptsPanel();
    setScanStatus(`Staged ${staged} receipt${staged === 1 ? "" : "s"} from library. Check vendor/amount, then File All Receipts.`);
    notify(`${staged} receipt${staged === 1 ? "" : "s"} ready to file. Tap any suggested chip if needed, then File All.`);
    return { staged, reviewed: 0 };
  }

  $("receiptFile").addEventListener("change", async () => {
    const file = $("receiptFile").files?.[0];
    if (!file) return;
    $("receiptFormError").classList.add("hidden");
    $("receiptFormError").textContent = "";
    try {
      await ingestReceiptFiles([file], { autoStage: false });
    } catch (error) {
      pendingCapture = null;
      setScanStatus(receiptErrorMessage(error), "warn");
      $("receiptFormError").textContent = receiptErrorMessage(error);
      $("receiptFormError").classList.remove("hidden");
    }
  });

  $("receiptLibrary").addEventListener("change", async () => {
    const files = $("receiptLibrary").files;
    if (!files?.length) return;
    $("receiptFormError").classList.add("hidden");
    $("receiptFormError").textContent = "";
    try {
      await ingestReceiptFiles(files, { autoStage: true });
    } catch (error) {
      setScanStatus(receiptErrorMessage(error), "warn");
      $("receiptFormError").textContent = receiptErrorMessage(error);
      $("receiptFormError").classList.remove("hidden");
    } finally {
      $("receiptLibrary").value = "";
    }
  });

  receiptForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const job = findJob(receiptJobId);
    if (!job) {
      $("receiptFormError").textContent = "Open a job before adding receipts.";
      $("receiptFormError").classList.remove("hidden");
      return;
    }
    if (!pendingCapture?.blob) {
      $("receiptFormError").textContent = "Take a photo or choose from your library first.";
      $("receiptFormError").classList.remove("hidden");
      return;
    }

    const data = new FormData(receiptForm);
    const vendor = canonicalizeVendor(String(data.get("vendor") || "").trim());
    const orderId = String(data.get("receiptParts") || data.get("orderId") || pendingScan.receiptParts || pendingScan.orderId || "").trim();
    const amountCents = parseCents(data.get("amount"));
    if (!vendor || !amountCents) {
      $("receiptFormError").textContent = "Fill both vendor and receipt amount before adding.";
      $("receiptFormError").classList.remove("hidden");
      return;
    }

    const previewUrl = URL.createObjectURL(pendingCapture.blob);
    draftReceipts.push({
      id: uid(),
      blob: pendingCapture.blob,
      previewUrl,
      filename: pendingCapture.filename,
      vendor,
      orderId,
      receiptParts: orderId,
      amountCents,
      addCents: 0,
      subtractCents: 0,
      adjustCents: 0,
      adjustSign: 1,
      suggestedVendor: pendingScan.vendor || "",
      suggestedAmountCents: pendingScan.amount ? Math.round(pendingScan.amount * 100) : 0,
      createdAt: new Date().toISOString()
    });
    clearReceiptCapture();
    await refreshFiledReceiptsPanel();
    notify(`Receipt added. ${draftReceipts.length} ready — take another, choose more, or File All Receipts.`);
  });

  $("fileAllReceiptsButton").addEventListener("click", async () => {
    const job = findJob(receiptJobId);
    const button = $("fileAllReceiptsButton");
    if (!job || !draftReceipts.length) return;

    const incomplete = draftReceipts.find((draft) => !String(draft.vendor || "").trim() || !Number(draft.amountCents || 0));
    if (incomplete) {
      $("receiptFormError").textContent = "Every ready receipt needs a vendor and amount before File All.";
      $("receiptFormError").classList.remove("hidden");
      return;
    }

    button.disabled = true;
    $("receiptFormError").classList.add("hidden");
    try {
      const staged = [...draftReceipts];
      const pending = pendingReceipts();
      for (const draft of staged) {
        await storeReceipt(draft.id, draft.blob);
        job.receipts.push({
          id: draft.id,
          filename: draft.filename,
          vendor: draft.vendor,
          orderId: draft.receiptParts || draft.orderId || "",
          receiptParts: draft.receiptParts || draft.orderId || "",
          amountCents: draft.amountCents,
          addCents: Number(draft.addCents || 0),
          subtractCents: Number(draft.subtractCents || 0),
          adjustCents: Number(draft.adjustCents || 0),
          adjustSign: Number(draft.adjustSign) < 0 ? -1 : 1,
          suggestedVendor: draft.suggestedVendor,
          suggestedAmountCents: draft.suggestedAmountCents,
          createdAt: draft.createdAt
        });
        if (!pending.some((item) => item.jobId === job.id && item.receiptId === draft.id)) {
          pending.push({ jobId: job.id, receiptId: draft.id });
        }
      }
      writeStorageArray(PENDING_RECEIPTS_STORAGE, pending);
      clearDraftReceipts();
      job.updatedAt = new Date().toISOString();
      job.receiptReview = false;
      if (job.status === "completed" || job.status === "invoiced") {
        job.receiptReview = true;
        job.invoice = invoiceDraft(job);
        job.status = "invoiced";
      }
      const pendingJobs = new Set(pendingJobIds());
      pendingJobs.add(job.id);
      writeStorageArray(PENDING_JOBS_STORAGE, [...pendingJobs]);
      try {
        saveState();
      } catch (error) {
        $("receiptFormError").textContent = `${receiptErrorMessage(error)} Receipt images are stored on-device — free browser site data, then tap Sync now.`;
        $("receiptFormError").classList.remove("hidden");
      }
      void flushSyncQueue().catch(() => {});
      await refreshFiledReceiptsPanel();
      await renderJob();
      notify(`${staged.length} receipt${staged.length === 1 ? "" : "s"} filed · parts ${money(receiptTotal(job))}.`);
    } catch (error) {
      $("receiptFormError").textContent = receiptErrorMessage(error);
      $("receiptFormError").classList.remove("hidden");
      updateFileAllButton();
    }
  });

  async function viewReceipt(id) {
    const job = selectedJobId ? findJob(selectedJobId) : null;
    const stored = job ? await getReceiptForJob(job.id, id) : null;
    if (!stored?.blob) {
      notify("That receipt image is not available locally or in cloud storage.", true);
      return;
    }
    const url = URL.createObjectURL(stored.blob);
    window.open(url, "_blank", "noopener,noreferrer");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function createInvoice(job) {
    if (job.status !== "completed" && job.status !== "invoiced") {
      notify("Tap Finish invoice first so labor is closed, then the invoice files automatically.", true);
      return;
    }
    const invoice = upsertInvoice(job);
    renderJob();
    notify(`${invoice.invoiceNumber} ready — share it to get paid.`);
  }

  async function invoiceHtml(job) {
    const receiptPages = [];
    for (const [index, receipt] of job.receipts.entries()) {
      const stored = await getReceiptForJob(job.id, receipt.id);
      if (!stored?.blob) continue;
      const dataUrl = await fileToDataUrl(stored.blob);
      receiptPages.push(`
        <section class="receipt-page">
          <p class="eyebrow">Receipt ${index + 1} of ${job.receipts.length}</p>
          <h2>${escapeHtml(receipt.vendor || receipt.filename)}${(receipt.receiptParts || receipt.orderId) ? ` · ${escapeHtml(receipt.receiptParts || receipt.orderId)}` : ""} · ${money(receiptEffectiveCents(receipt))}</h2>
          <img src="${dataUrl}" alt="Receipt ${index + 1}">
        </section>`);
    }

    return shopDocumentHtml(job, "invoice", receiptPages);
  }

  const hoursText = (value) => `${Math.round(Number(value || 0) * 100) / 100} hrs.`;

  /**
   * The estimate or invoice the customer holds, laid out the way mechanics
   * already hand them out (Jay's own estimates, 2026-12-23): shop block, logo
   * and a scan-to-view code across the top; client and vehicle with the VIN;
   * a parts table and a labor table; the shop's own fine print; then Items,
   * Labor, Total, Paid and Balance due. Cost and markup never print.
   */
  function shopDocumentHtml(job, kind, receiptPages = []) {
    const shop = window.renderInvoiceShop ? window.renderInvoiceShop() : {
      name: BRAND.name, laborLine: BRAND.laborLine, phoneHtml: "", taglineHtml: "",
      accent: BRAND.invoiceAccent, gold: BRAND.invoiceGold, ink: BRAND.invoiceInk
    };
    const isInvoice = kind === "invoice";
    const invoice = job.invoice || {};
    const estimate = job.estimate || { lines: [] };
    const settings = shopSettings();
    const header = String((isInvoice ? invoice.docHeader : estimate.docHeader) ?? settings?.docHeader ?? "").trim();
    const liveFinePrint = isInvoice && String(settings?.invoiceFinePrint || "").trim() ? settings.invoiceFinePrint : settings?.finePrint;
    const finePrint = String((isInvoice ? invoice.finePrint : estimate.finePrint) ?? liveFinePrint ?? "").trim();
    let logo = "";
    try {
      logo = window.SHOP_BRAND?.logo ? new URL(window.SHOP_BRAND.logo, window.location.href).href : "";
    } catch {
      logo = "";
    }
    const number = isInvoice ? invoice.invoiceNumber : withPrefix(job.id, "EST");
    const date = isInvoice ? invoice.createdAt : (estimate.sentAt || estimate.updatedAt || job.createdAt);
    const qrLink = isInvoice ? customerPortalLink(job) : (estimate.status === "sent" ? estimateLink(job) : "");
    const lines = Array.isArray(estimate.lines) ? estimate.lines : [];
    const qty = (line) => (line.kind === "fee" ? "" : `${line.quantity ?? 1} pc.`);

    let laborRows;
    if (!isInvoice) {
      laborRows = lines.filter((line) => line.kind === "labor")
        .map((line) => ({ qty: hoursText(line.quantity), title: line.description, rate: line.unitCents, amount: estimateLineCents(line) }));
    } else if (invoice.flatLabor) {
      const quoted = lines.filter((line) => line.kind === "labor" && (estimate.status !== "responded" || line.decision === "approved"));
      const sum = quoted.reduce((total, line) => total + estimateLineCents(line), 0);
      laborRows = quoted.length && sum === Number(invoice.laborCents || 0)
        ? quoted.map((line) => ({ qty: hoursText(line.quantity), title: line.description, rate: line.unitCents, amount: estimateLineCents(line) }))
        : [{ qty: "", title: "Labor (approved estimate)", rate: null, amount: invoice.laborCents }];
    } else if (Number(invoice.laborCents || 0) || Number(invoice.workSeconds || 0)) {
      // Hours x rate only when that is what was charged; a hand-set or
      // adjusted labor amount prints the amount without a rate that would
      // not multiply out.
      const timed = Number(invoice.laborCents || 0) === Number(invoice.timedLaborCents ?? invoice.laborCents);
      laborRows = [{ qty: hoursText(Number(invoice.workSeconds || 0) / 3600), title: shop.laborLine, detail: job.agreedWork,
        rate: timed ? job.laborRateCents : null, amount: invoice.laborCents }];
    } else {
      laborRows = [];
    }
    const partRows = isInvoice
      ? [...(invoice.quotedLines || []).map((line) => ({ qty: qty(line), title: line.description, price: line.unitCents, amount: line.amountCents ?? estimateLineCents(line) })),
        ...(job.receipts || []).filter((receipt) => receiptEffectiveCents(receipt) !== 0).map((receipt) => ({
          qty: "1 pc.", title: [receipt.receiptParts || receipt.orderId, receipt.vendor].filter(Boolean).join(" — ") || receipt.filename || "Parts",
          price: receiptEffectiveCents(receipt), amount: receiptEffectiveCents(receipt) }))]
      : lines.filter((line) => line.kind !== "labor").map((line) => ({ qty: qty(line), title: line.description, price: line.unitCents, amount: estimateLineCents(line) }));

    let totals;
    if (isInvoice) {
      const balance = EXTRAS ? EXTRAS.invoiceBalance(job) : null;
      const paid = Number(invoice.depositCents || 0) + Math.max(0, (balance?.paidCents || 0) - (balance?.refundedCents || 0));
      totals = [
        ["Items", Number(invoice.quotedCents || 0) + Number(invoice.materialsCents || 0)],
        ["Labor", invoice.laborCents],
        invoice.shopSuppliesCents ? ["Shop supplies", invoice.shopSuppliesCents] : null,
        invoice.discountCents ? ["Discount", -invoice.discountCents] : null,
        ["Subtotal", Number(invoice.totalCents || 0) - Number(invoice.taxCents || 0)],
        invoice.taxCents ? ["Sales tax", invoice.taxCents] : null,
        ["Total", invoice.totalCents, "total"],
        ["Paid", paid],
        ["Balance Due", balance ? balance.balanceCents : (invoice.balanceDueCents ?? invoice.totalCents), "due"]
      ];
    } else {
      const all = estimateTotals(estimate).all;
      totals = [
        ["Items", all.other],
        ["Labor", all.labor],
        all.supplies ? ["Shop supplies", all.supplies] : null,
        ["Subtotal", all.labor + all.other + all.supplies],
        all.tax ? ["Sales tax", all.tax] : null,
        ["Total", all.total, "total"],
        estimate.depositCents ? ["Deposit to start", estimate.depositCents] : null
      ];
    }
    const reminders = EXTRAS ? EXTRAS.remindersDue([job], Date.now(), 36500) : [];
    const signed = estimate.status === "responded" && estimate.signatureName;
    const cell = (value) => (value == null ? "" : money(value));
    const headerHtml = header
      ? header.split("\n").map((line, index) => (index ? escapeHtml(line) : `<strong>${escapeHtml(line)}</strong>`)).join("<br>")
      : `<strong>${escapeHtml(shop.name)}</strong>${shop.phoneHtml}${shop.taglineHtml}`;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(number)} — ${escapeHtml(shop.name)}</title>
  <style>
    *{box-sizing:border-box}body{margin:0;padding:32px;color:${shop.ink};font:14px/1.45 Arial,Helvetica,sans-serif;background:#fff}
    main,.receipt-page{max-width:860px;margin:0 auto}
    .top{display:grid;grid-template-columns:1fr auto 1fr;gap:18px;align-items:start}
    .shop{font-size:13px;line-height:1.5}.logo{max-width:130px;max-height:110px;object-fit:contain}
    .scan{justify-self:end;text-align:center}.qr{display:inline-flex;flex-direction:column;align-items:center;gap:2px}.qr small{font-size:11px;color:#444}
    h1{margin:22px 0 18px;text-align:center;color:${shop.accent};font-size:22px}
    .parties{display:flex;justify-content:space-between;gap:24px;margin-bottom:18px}.parties .right{text-align:right}
    .vin{letter-spacing:.02em}
    table{width:100%;border-collapse:collapse;margin:0 0 18px}
    th{background:${shop.accent};color:#fff;padding:8px;font-weight:700;text-align:left}
    td{padding:8px;vertical-align:top;border-bottom:1px solid #eee}
    th.num,td.num{text-align:right;white-space:nowrap}td.qty{white-space:nowrap}
    td small{display:block;color:#555;white-space:pre-wrap}
    .fine{margin:18px 0;font-size:13px;white-space:pre-wrap}
    .next{margin:16px 0;padding:12px 14px;border:1px solid ${shop.accent};border-radius:8px}
    .next strong{color:${shop.accent}}
    .totals{margin:12px 0 0 auto;width:300px}.totals div{display:flex;justify-content:space-between;gap:16px;padding:4px 8px}
    .totals .total{font-weight:800;border-top:2px solid ${shop.ink};margin-top:4px;padding-top:8px}
    .totals .due{background:${shop.accent};color:#fff;font-weight:800}
    .notes{margin-top:18px;white-space:pre-wrap}.signed{margin-top:22px;font-style:italic}
    .receipt-page{break-before:page;padding-top:24px}.receipt-page img{max-width:100%;max-height:930px;object-fit:contain;border:1px solid #ddd}
    .eyebrow{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:${shop.gold}}
    @media(max-width:640px){body{padding:16px}.top{grid-template-columns:1fr 1fr}.logo-cell{grid-column:1/-1;order:-1;text-align:center}
      .parties{flex-direction:column}.parties .right{text-align:left}.totals{width:100%}th,td{padding:6px 5px;font-size:13px}}
    @media print{body{padding:0}}
  </style>
</head>
<body>
  <main>
    <div class="top">
      <div class="shop">${headerHtml}</div>
      <div class="logo-cell">${logo ? `<img class="logo" src="${escapeHtml(logo)}" alt="${escapeHtml(shop.name)}">` : ""}</div>
      <div class="scan">${qrLink ? extra("invoiceQrHtml", qrLink) : ""}</div>
    </div>
    <h1>${isInvoice ? "Invoice" : "Estimate"} ${escapeHtml(number || "")}</h1>
    <div class="parties">
      <div><strong>Client</strong><br>${escapeHtml(job.customerName || "")}${job.customerPhone ? `<br>${escapeHtml(job.customerPhone)}` : ""}${job.customerEmail ? `<br>${escapeHtml(job.customerEmail)}` : ""}</div>
      <div class="right">${escapeHtml(calendarDate(date))}${isInvoice && EXTRAS && EXTRAS.dueDate(job) ? `<br>Due ${escapeHtml(calendarDate(EXTRAS.dueDate(job).toISOString()))}` : ""}<br><br>
        <strong>Vehicle${job.vehicleUnit ? ` (${escapeHtml(job.vehicleUnit)})` : ""}</strong><br>${escapeHtml(vehicleName(job) || "")}
        ${job.vehiclePlate ? `<br>Plate ${escapeHtml(job.vehiclePlate)}` : ""}${job.vehicleVin ? `<br><span class="vin">${escapeHtml(job.vehicleVin)}</span>` : ""}${job.vehicleOdometer ? `<br>${escapeHtml(job.vehicleOdometer)} mi` : ""}</div>
    </div>
    ${partRows.length ? `<table>
      <thead><tr><th>Qty</th><th>Description</th><th class="num">Price</th><th class="num">Amount</th></tr></thead>
      <tbody>${partRows.map((row) => `<tr><td class="qty">${escapeHtml(row.qty)}</td><td>${escapeHtml(row.title || "")}</td><td class="num">${cell(row.price)}</td><td class="num">${cell(row.amount)}</td></tr>`).join("")}</tbody>
    </table>` : ""}
    ${laborRows.length ? `<table>
      <thead><tr><th>Hrs.</th><th>Labor</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
      <tbody>${laborRows.map((row) => `<tr><td class="qty">${escapeHtml(row.qty)}</td><td><strong>${escapeHtml(row.title || "")}</strong>${row.detail ? `<small>${escapeHtml(row.detail)}</small>` : ""}</td><td class="num">${cell(row.rate)}</td><td class="num">${cell(row.amount)}</td></tr>`).join("")}</tbody>
    </table>` : ""}
    ${!isInvoice && estimate.notes ? `<p class="notes">${escapeHtml(estimate.notes)}</p>` : ""}
    ${finePrint ? `<div class="fine">${escapeHtml(finePrint)}</div>` : ""}
    <div class="totals">
      ${totals.filter(Boolean).map(([label, value, style]) => `<div class="${style || ""}"><span>${escapeHtml(label)}</span><span>${value < 0 ? `−${money(-value)}` : money(value)}</span></div>`).join("")}
      ${isInvoice ? extra("invoicePaymentsHtml", job) : ""}
    </div>
    ${reminders.length ? `<div class="next"><strong>Next service</strong>${reminders.map((r) => `<br>${escapeHtml(r.label)}${r.dueDate ? ` · ${escapeHtml(calendarDate(`${r.dueDate}T12:00:00`))}` : ""}${r.dueMiles ? ` · ${Number(r.dueMiles).toLocaleString("en-US")} mi` : ""}`).join("")}</div>` : ""}
    ${isInvoice && job.suggestions ? `<div class="notes"><span class="eyebrow">Recommended next</span><br>${escapeHtml(job.suggestions)}</div>` : ""}
    ${isInvoice ? extra("invoiceInspectionHtml", job) : ""}
    ${signed ? `<p class="signed">Approved and signed by ${escapeHtml(estimate.signatureName)} on ${escapeHtml(calendarDate(estimate.respondedAt))}.</p>` : ""}
  </main>
  ${receiptPages.join("")}
</body>
</html>`;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  async function invoiceFile(job) {
    const html = await invoiceHtml(job);
    return new File([html], `${job.invoice.invoiceNumber}.html`, { type: "text/html" });
  }

  async function downloadInvoice(job) {
    const file = await invoiceFile(job);
    downloadBlob(file, file.name);
    notify("Invoice downloaded. Open it to print or save as PDF.");
  }

  async function shareInvoice(job) {
    const file = await invoiceFile(job);
    if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
      try {
        await navigator.share({
          title: job.invoice.invoiceNumber,
          text: `${BRAND.name} invoice for ${vehicleName(job)}`,
          files: [file]
        });
        return true;
      } catch (error) {
        if (error?.name === "AbortError") return false;
      }
    }
    downloadBlob(file, file.name);
    notify("Invoice downloaded because file sharing is unavailable here.");
    return true;
  }

  /** Asks once, right after Share, whether to send the card link too. */
  /**
   * Finish invoice without voice: the same on-phone check Anya uses, shown as a
   * plain list. Anything required blocks filing and is named exactly; the
   * nice-to-haves are listed but never block. (Birdie's, 2026-12-02.)
   */
  function openFinishCheck(job) {
    const dialog = $("finishCheckDialog");
    const review = buildInvoiceReview(job);
    const blocked = jobReadyForInvoice(job);
    const required = review.blocking.slice();
    if (blocked && !required.length) required.push(blocked.replace(/ before Finish (?:Project|invoice)\.?$/, ""));
    if (!dialog) {
      if (required.length) return notify(`Still needed: ${required.join(", ")}.`, true);
      return timerAction(job, "finish");
    }
    const list = (items) => items.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
    const noTime = job.status === "draft" ? "<p>No time is clocked on this job, so labor will be $0.</p>" : "";
    $("finishCheckBody").innerHTML = required.length
      ? `<p><strong>Still needed before it can be filed:</strong></p><ul>${list(required)}</ul>
         ${review.recommended.length ? `<p>Good to add (optional):</p><ul>${list(review.recommended)}</ul>` : ""}
         <p>Fill these in on the work order, then tap Finish invoice again.</p>`
      : `<p><strong>Everything required is filled in.</strong> Total ${money(invoiceDraft(job)?.totalCents ?? 0)}.</p>${noTime}
         ${review.recommended.length ? `<p>Good to add (optional):</p><ul>${list(review.recommended)}</ul>` : ""}
         <p>File it now? The timer closes and the invoice can be sent.</p>`;
    const go = $("finishCheckFile");
    const fresh = go.cloneNode(true);
    go.replaceWith(fresh);
    fresh.classList.toggle("hidden", required.length > 0);
    fresh.addEventListener("click", () => {
      dialog.close();
      timerAction(job, "finish", { skipConfirm: true });
    });
    dialog.showModal();
  }

  let cardPaymentsOn = null;
  async function cardPaymentsConnected() {
    if (cardPaymentsOn !== null) return cardPaymentsOn;
    try {
      const response = await fetch(`${window.GMMAuth.SYNC_API}/api/health`, { cache: "no-store" });
      cardPaymentsOn = (await response.json())?.cardPayments === true;
    } catch { cardPaymentsOn = false; }
    return cardPaymentsOn;
  }

  /**
   * No Stripe on the Worker yet: ask whether to connect Stripe or add his own
   * payment link (Square, PayPal, Venmo...). A saved link is shared with the
   * invoice total; nothing is charged by this app.
   */
  function offerPaymentAccount(job) {
    const dialog = $("paymentAccountDialog");
    if (!dialog || !job.invoice) return;
    const input = $("paymentAccountUrl");
    input.value = localStorage.getItem(PAYMENT_URL_KEY) || localStorage.getItem(PAYMENT_URL_LEGACY_KEY) || "";
    const send = $("paymentAccountSend");
    const fresh = send.cloneNode(true);
    send.replaceWith(fresh);
    fresh.addEventListener("click", async () => {
      const url = input.value.trim();
      if (!/^https:\/\/\S+$/i.test(url)) return notify("Paste a payment link that starts with https://", true);
      localStorage.setItem(PAYMENT_URL_KEY, url);
      dialog.close();
      const due = EXTRAS ? EXTRAS.invoiceBalance(job).balanceCents : (job.invoice.balanceDueCents ?? job.invoice.totalCents);
      const firstName = String(job.customerName || "").trim().split(/\s+/)[0] || "there";
      const text = `Hi ${firstName}, you can pay ${BRAND.name} invoice ${job.invoice.invoiceNumber} (${money(due)}) here:\n\n${url}`;
      try {
        if (navigator.share) { await navigator.share({ title: `Pay ${job.invoice.invoiceNumber}`, text }); return notify("Payment link sent."); }
      } catch (error) { if (error?.name === "AbortError") return; }
      await navigator.clipboard?.writeText(text).catch(() => {});
      notify("Payment message copied — paste it into a text.");
    });
    dialog.showModal();
  }

  async function offerStripeLink(job) {
    if (!(await cardPaymentsConnected())) return offerPaymentAccount(job);
    const dialog = $("stripeDialog");
    if (!dialog || !job.invoice) return;
    $("stripeDialogTotal").textContent = money(EXTRAS
      ? EXTRAS.invoiceBalance(job).balanceCents
      : (job.invoice.balanceDueCents ?? job.invoice.totalCents));
    const send = $("stripeDialogSend");
    const fresh = send.cloneNode(true);
    send.replaceWith(fresh);
    fresh.addEventListener("click", async () => {
      await sendStripeLink(job, fresh);
      dialog.close();
    });
    dialog.showModal();
  }

  /**
   * Creates the Stripe customer, price and payment link on the Worker — the
   * card fee already added — then puts a ready-to-send message in the share
   * sheet. Nothing is typed into Stripe by hand.
   *
   * The Worker charges what the CLOUD copy of the invoice says, so the sync
   * queue is drained first; a link for a bill the cloud has not seen yet would
   * be refused rather than guessed at.
   */
  async function sendStripeLink(job, button) {
    if (!job.invoice) return;
    const label = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = "Making the link…";
    }
    try {
      await flushSyncQueue().catch(() => {});
      const response = await cloudFetch(`/api/jobs/${encodeURIComponent(job.id)}/payment-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const link = await response.json();
      job.paymentLink = {
        url: link.url,
        invoiceCents: link.invoiceCents,
        feeCents: link.feeCents,
        totalCents: link.totalCents,
        sentAt: new Date().toISOString()
      };
      job.updatedAt = new Date().toISOString();
      queueJobSync(job);

      const firstName = String(job.customerName || "").trim().split(/\s+/)[0] || "there";
      const feeLine = link.feeCents > 0
        ? `${money(link.invoiceCents)} + ${money(link.feeCents)} card processing fee = ${money(link.totalCents)}`
        : money(link.totalCents);
      const depositCents = Number(job.invoice?.depositCents || 0);
      const text = [
        `Hi ${firstName}, here's a secure card payment link for ${BRAND.name} invoice ${link.invoiceNumber}.`,
        `${depositCents ? `Balance due after your ${money(depositCents)} deposit` : "Total"}: ${feeLine}`,
        link.url
      ].join("\n\n");

      if (navigator.share) {
        try {
          await navigator.share({ title: `Pay ${link.invoiceNumber}`, text });
          notify("Card payment link sent.");
          return;
        } catch (error) {
          if (error?.name === "AbortError") {
            notify("Link made but not sent — tap again to send the same link.");
            return;
          }
        }
      }
      await navigator.clipboard.writeText(text);
      notify("Payment link copied — paste it into a text.");
    } catch (error) {
      notify(error?.message || "The payment link could not be made.", true);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = label;
      }
      if (selectedJobId === job.id) renderJob();
    }
  }

  function prepareEmail(job) {
    const recipient = job.customerEmail || "";
    const subject = `${job.invoice.invoiceNumber} — ${BRAND.name}`;
    const body = [
      `Hi ${job.customerName},`,
      "",
      `Your ${BRAND.name} invoice for ${vehicleName(job)} is ready.`,
      `Invoice total: ${money(job.invoice.totalCents)}`,
      ...(job.invoice.depositCents ? [`Deposit received: ${money(job.invoice.depositCents)}`, `Balance due: ${money(job.invoice.balanceDueCents)}`] : []),
      "",
      "Attach the downloaded invoice file to this message before sending.",
      "",
      `You can also open this invoice any time here: ${customerPortalLink(job) || PORTAL_URL}`,
      "",
      "Thank you,"
    ].join("\n");
    window.location.href = `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  async function backupData() {
    try {
      const receiptFiles = [];
      for (const job of state.jobs) {
        for (const receipt of job.receipts) {
          const stored = await getReceiptForJob(job.id, receipt.id);
          if (stored?.blob) {
            receiptFiles.push({ id: receipt.id, dataUrl: await fileToDataUrl(stored.blob) });
          }
        }
      }
      const payload = {
        app: BRAND.backupAppId,
        version: 1,
        exportedAt: new Date().toISOString(),
        state,
        receiptFiles
      };
      const filename = `${BRAND.backupFilename}-${new Date().toISOString().slice(0, 10)}.json`;
      downloadBlob(new Blob([JSON.stringify(payload)], { type: "application/json" }), filename);
      notify("Full phone backup downloaded.");
    } catch {
      notify("The backup could not be created.", true);
    }
  }

  async function restoreData(file) {
    try {
      const payload = JSON.parse(await file.text());
      if (payload?.app !== BRAND.backupAppId || payload?.version !== 1 || !Array.isArray(payload?.state?.jobs)) {
        throw new Error("Invalid backup");
      }
      if (!window.confirm(`Replace all ${BRAND.name} jobs and receipts currently saved on this phone?`)) return;
      await clearReceiptStore();
      for (const receipt of payload.receiptFiles || []) {
        if (receipt.id && receipt.dataUrl) await storeReceipt(receipt.id, dataUrlToBlob(receipt.dataUrl));
      }
      state = {
        ...payload.state,
        jobs: payload.state.jobs.map(normalizeJob)
      };
      saveState();
      state.jobs.forEach((job) => {
        queueJobSync(job);
        job.receipts.forEach((receipt) => queueReceiptSync(job.id, receipt.id));
      });
      showBoard();
      notify("Backup restored and queued for cloud sync.");
    } catch {
      notify(`That file is not a valid ${BRAND.name} backup.`, true);
    } finally {
      $("restoreInput").value = "";
    }
  }

  // ------------------------------------------------- scripted voice interviews
  // Receipts and the closeout are still fixed question lists: the order is the
  // audit trail, and a model free to improvise one would skip a photo and then
  // cheerfully confirm a receipt it never captured. Opening a job is the part
  // that became a conversation — see the shop agent further down.
  //
  // Either way every answer lands in the same input a thumb would use, so an
  // interrupted run leaves a normal half-filled form instead of a dead end.

  const voiceConfig = window.VoiceConfig || {};

  function setField(form, name, value) {
    const input = form.querySelector(`[name="${name}"]`);
    if (!input) return;
    input.value = value ?? "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** Fills {token} placeholders in the shorter runtime prompts. */
  function fillPrompt(template, values) {
    return String(template || "").replace(/\{(\w+)\}/g, (_, key) =>
      values[key] === null || values[key] === undefined ? "" : String(values[key]));
  }

  /** "autozone spark plugs" -> { vendor: "AutoZone", parts: "spark plugs" } */
  function splitVendorAndParts(text) {
    const raw = String(text || "").trim().replace(/^(it'?s\s+|from\s+|this is\s+)+/i, "");
    if (!raw) return { vendor: "", parts: "" };

    const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
    const candidates = [
      ...(voiceConfig.vendors || []),
      ...knownVendorSpellings(findJob(receiptJobId))
    ];
    // Longest name first so "Advance Auto Parts" wins over a bare "Advance".
    for (const vendor of candidates.sort((a, b) => b.length - a.length)) {
      const key = normalize(vendor);
      if (!key) continue;
      const flattened = normalize(raw);
      if (!flattened.startsWith(key)) continue;
      // Walk the raw string to find where the vendor name actually ends.
      let seen = "";
      let index = 0;
      while (index < raw.length && normalize(seen) !== key) {
        seen += raw[index];
        index += 1;
      }
      const rest = raw
        .slice(index)
        .replace(/^\s*(and|for|,|-)\s*/i, "")
        .trim();
      return { vendor: canonicalizeVendor(vendor), parts: rest };
    }

    // No known vendor matched — treat the first word as the shop name and let
    // the read-back catch it if that guess was wrong.
    const parts = raw.split(/\s+/);
    if (parts.length === 1) return { vendor: canonicalizeVendor(raw), parts: "" };
    return {
      vendor: canonicalizeVendor(parts[0]),
      parts: parts.slice(1).join(" ").replace(/^(and|for)\s+/i, "").trim()
    };
  }

  function voiceUnavailable() {
    if (window.GMMVoice?.supported()) return false;
    notify("This browser can't do voice. Fill the job in by hand.", true);
    return true;
  }

  // ------------------------------------------------------------- shop agent
  // The agent never touches app state directly. It writes through the same
  // inputs and the same submit path a thumb uses, so a conversation that stops
  // halfway leaves a normal half-filled sheet, and every validation, autosave
  // and sync rule that already exists still runs exactly once.

  /**
   * Every distinct customer-and-vehicle pair already on the ledger, newest
   * first. Feeds both the tap-a-car picker and the agent's matching, so "the
   * Suburban" resolves to a real record instead of a fresh interview.
   */
  function knownVehicles() {
    const seen = new Set();
    const cars = [];
    const newestFirst = [...state.jobs].sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt)));
    for (const job of newestFirst) {
      const car = {
        customerName: job.customerName || "",
        customerPhone: job.customerPhone || "",
        customerEmail: job.customerEmail || "",
        vehicleYear: job.vehicleYear || "",
        vehicleMake: job.vehicleMake || "",
        vehicleModel: job.vehicleModel || "",
        vehiclePlate: job.vehiclePlate || "",
        vehicleVin: job.vehicleVin || ""
      };
      if (!car.customerName && !car.vehicleMake) continue;
      const key = [car.customerName, car.vehicleYear, car.vehicleMake, car.vehicleModel]
        .join("|").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cars.push(car);
      if (cars.length >= 40) break;
    }
    return cars;
  }

  function renderCarPicker() {
    const picker = $("carPicker");
    const chips = $("carChips");
    if (!picker || !chips) return;
    const cars = knownVehicles();
    picker.classList.toggle("hidden", !cars.length);
    chips.innerHTML = cars.map((car, index) => `
      <button class="car-chip" type="button" data-car-index="${index}">
        <strong>${escapeHtml([car.vehicleYear, car.vehicleMake, car.vehicleModel].filter(Boolean).join(" ") || "Vehicle not recorded")}</strong>
        <span>${escapeHtml(car.customerName || "Owner not recorded")}${car.vehiclePlate ? ` · ${escapeHtml(car.vehiclePlate)}` : ""}</span>
      </button>`).join("");
    // Bound once per render, on the container: re-binding per chip on an
    // innerHTML swap is how a tap ends up firing twice.
    chips.onclick = (event) => {
      const chip = event.target.closest("[data-car-index]");
      if (!chip) return;
      const car = cars[Number(chip.dataset.carIndex)];
      if (!car) return;
      Object.entries(car).forEach(([name, value]) => {
        if (value) setField(jobForm, name, value);
      });
      showPickedCar(car);
      jobForm.querySelector('[name="vehicleOdometer"]')?.focus?.();
      notify(`${car.customerName || "Vehicle"} picked. Add today's mileage, then Next.`);
    };
  }

  /** What the sheet already holds, so the agent does not re-ask for it. */
  function filledFields() {
    const filled = {};
    jobForm.querySelectorAll("[name]").forEach((input) => {
      const name = input.getAttribute("name");
      const text = String(input.value || "").trim();
      if (name && text && !(name in filled)) filled[name] = text;
    });
    return filled;
  }

  /**
   * The job Anya is standing in front of, or null when none is open.
   *
   * NOT named `openJob` — that is already the router that opens a work order,
   * and a second function declaration of the same name in this scope silently
   * replaces it. Everything still boots; job cards just stop opening.
   */
  function agentJob() {
    const job = findJob(selectedJobId);
    if (!job) return null;
    return $("jobView").classList.contains("hidden") ? null : job;
  }

  /**
   * Runs one of Anya's job-changing tools and reports what actually happened.
   *
   * Every branch returns a sentence she can say out loud, and `ok: false` on
   * anything refused — she reports the result, so a refusal that came back
   * looking like a success is her telling him the clock is running when it is
   * not, and that is money off a customer's invoice.
   */
  function runAction(name, input = {}) {
    const job = agentJob();
    if (!job) {
      return { ok: false, message: "No job is open on his screen, so nothing could be changed." };
    }
    if (job.status === "invoiced") {
      return { ok: false, message: "That job's invoice is already filed and locked. He has to unsubmit it first." };
    }

    if (name === "clock_in") {
      if (job.status === "in_progress") return { ok: false, message: "He is already on the clock." };
      timerAction(job, "clock_in");
      void renderJob();
      return { ok: true, message: "Clocked in. Billable time is running." };
    }

    if (name === "clock_out") {
      if (job.status !== "in_progress") return { ok: false, message: "He is not on the clock right now." };
      timerAction(job, "clock_out");
      void renderJob();
      return { ok: true, message: "Clocked out. Billable time is stopped." };
    }

    if (name === "log_worked_time") {
      // Same commit path as the Done button on the time sheet, refusals and
      // all — she reports what actually happened, never a save that was not.
      const result = commitWorkSession(job, {
        date: String(input.date || ""),
        start: String(input.start || ""),
        end: String(input.end || "")
      });
      if (result.ok) void renderJob();
      return result.ok
        ? { ok: true, message: result.message }
        : { ok: false, message: result.message };
    }

    if (name === "add_note") {
      const note = String(input.note || "").trim();
      if (!note) return { ok: false, message: "There was no note to add." };
      // Appended, never replaced: these print on the invoice and an earlier
      // observation is not superseded by a later one.
      job.suggestions = [job.suggestions, note].map((part) => String(part || "").trim())
        .filter(Boolean).join("\n");
      queueJobSync(job);
      void renderJob();
      return { ok: true, message: "Added to the notes that print on the invoice." };
    }

    if (name === "set_agreed_work") {
      const work = String(input.work || "").trim();
      // Agreed work is what the invoice bills against; a blank is a mistake,
      // never an instruction to erase the scope.
      if (!work) return { ok: false, message: "No work description came through, so nothing was changed." };
      job.agreedWork = work;
      queueJobSync(job);
      void renderJob();
      return { ok: true, message: "Agreed work updated." };
    }

    return { ok: false, message: "That isn't something this app can do." };
  }

  window.GMMAgentBridge = {
    notify,
    knownVehicles,
    filledFields,
    runAction,
    /** Something he mentioned that is not a field. Kept until the job exists. */
    stashNote: (text) => {
      const note = String(text || "").trim();
      if (!note || agentNotes.includes(note)) return;
      agentNotes.push(note);
      scheduleJobDraftAutosave();
    },
    setField: (name, value) => setField(jobForm, name, value),
    setMaterials: (list) => {
      materialRows.innerHTML = "";
      list.forEach((description) => addMaterialRow({ description }));
      if (!list.length) addMaterialRow();
      scheduleJobDraftAutosave();
    },
    /**
     * Submits through the real form. Returns false when validation refused it,
     * so Anya says what is wrong instead of claiming a job she never made.
     * Notes gathered while talking, and a clock-in she was asked for, are
     * applied to the job the submit just created.
     */
    submitJob: ({ clockIn = false } = {}) => {
      const before = state.jobs.length;
      jobForm.requestSubmit();
      if (state.jobs.length <= before) return false;
      const job = state.jobs[state.jobs.length - 1];
      const note = agentNotes.join("\n").trim();
      if (note) {
        job.suggestions = [job.suggestions, note].map((part) => String(part || "").trim())
          .filter(Boolean).join("\n");
        queueJobSync(job);
      }
      if (clockIn && job.status === "draft") timerAction(job, "clock_in");
      agentNotes = [];
      return true;
    },
    /** What Anya is told about the job before she answers anything. */
    jobContext: () => {
      const job = agentJob();
      if (job) {
        return {
          // Her date arithmetic ("yesterday", "Tuesday") has to run off the
          // phone's calendar day, not the Worker's UTC one.
          today: toDateInputValue(new Date().toISOString()),
          customerName: job.customerName || "",
          vehicleYear: job.vehicleYear || "",
          vehicleMake: job.vehicleMake || "",
          vehicleModel: job.vehicleModel || "",
          status: job.status || "",
          agreedWork: job.agreedWork || "",
          suggestions: job.suggestions || ""
        };
      }
      // No job open, but the sheet may be half-filled — enough for her to know
      // which vehicle the question is about, without any of the tools working.
      const filled = filledFields();
      if (!filled.vehicleMake && !filled.customerName) return null;
      return {
        customerName: filled.customerName || "",
        vehicleYear: filled.vehicleYear || "",
        vehicleMake: filled.vehicleMake || "",
        vehicleModel: filled.vehicleModel || "",
        status: "",
        agreedWork: filled.agreedWork || "",
        suggestions: ""
      };
    },
    /**
     * The deterministic finish check for the job on screen — every missing box,
     * computed here so Anya reports facts, not a guess. Null when no job is open.
     */
    invoiceReview: () => {
      const job = agentJob();
      return job ? buildInvoiceReview(job) : null;
    }
  };

  /** Waits for File All Receipts to drain, so the invoice sees the parts total. */
  function waitForReceiptsFiled() {
    return new Promise((resolve) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (!draftReceipts.length || Date.now() - started > 15000) {
          clearInterval(poll);
          resolve();
        }
      }, 150);
    });
  }

  /**
   * The receipt loop, shared by the standalone Receipts-by-voice button and the
   * closeout — the job is finished once, so the questions must be worded and
   * ordered the same either way. The loop is procedural; only its wording is
   * configured.
   */
  async function runReceiptInterview(job, { speak, ask, confirm, capturePhoto }) {
      const copy = voiceConfig.receipts || {};
      openReceiptDialog(job.id);
      // The receipt sheet is modal and was opened after the panel, so without
      // this the panel sits under it and none of its buttons can be tapped.
      window.GMMVoice.raise();
      const anyReceipts = await ask({
        name: "hasReceipts",
        label: "the receipt answer",
        prompt: copy.ask,
        parse: window.GMMVoice.parse.yesNo
      });
      if (anyReceipts !== true) {
        await speak(copy.none);
        closeReceiptDialog();
        return 0;
      }

      let filed = 0;
      while (true) {
        await speak(copy.add);
        await capturePhoto(copy.photoButton, async (files) => {
          await ingestReceiptFiles(files, { autoStage: false });
          if (!pendingCapture) throw new Error("That photo did not save. Try another.");
        });

        let vendor = "";
        let parts = "";
        for (let attempt = 0; attempt < 3 && !vendor; attempt += 1) {
          const heard = await ask({
            name: "receiptFor",
            label: "the receipt details",
            prompt: attempt === 0 ? copy.what : copy.whatRetry
          });
          const split = splitVendorAndParts(heard);
          vendor = split.vendor;
          parts = split.parts;
        }
        if (!parts) {
          parts = await ask({
            name: "receiptParts",
            label: "the parts",
            // A receipt is usually a list read off the paper, with pauses.
            patience: "long",
            prompt: fillPrompt(copy.parts, { vendor }),
            parse: window.GMMVoice.parse.sentence
          });
        }

        const amountCents = await ask({
          name: "amount",
          label: "the receipt amount",
          prompt: () => fillPrompt(copy.amount, { vendor, parts }),
          parse: (heard) => window.GMMVoice.parse.money(heard, "amount")
        });

        setField(receiptForm, "vendor", vendor);
        setField(receiptForm, "receiptParts", parts);
        setField(receiptForm, "amount", (amountCents / 100).toFixed(2));

        const correct = await confirm(
          fillPrompt(copy.confirm, { vendor, parts, amount: money(amountCents) })
        );
        if (!correct) {
          await speak(copy.redo);
          continue;
        }

        receiptForm.requestSubmit();
        filed += 1;

        const more = await ask({
          name: "more",
          label: "the next answer",
          prompt: copy.more,
          parse: window.GMMVoice.parse.yesNo
        });
        if (more !== true) break;
      }

      if (filed) {
        await speak(fillPrompt(copy.filing, { count: filed, s: filed === 1 ? "" : "s" }));
        $("fileAllReceiptsButton").click();
        await waitForReceiptsFiled();
      }
      closeReceiptDialog();
      return filed;
  }

  async function voiceReceipts(job) {
    if (voiceUnavailable()) return;
    await window.GMMVoice.run((helpers) => runReceiptInterview(job, helpers));
    await renderJob();
  }

  async function voiceFinishJob(job) {
    if (voiceUnavailable()) return;
    const copy = voiceConfig.closeout || {};

    await window.GMMVoice.run(async (helpers) => {
      const { speak, ask, confirm } = helpers;
      // Receipts first — they roll into the parts total the invoice reads back.
      await runReceiptInterview(job, helpers);

      const recommendations = await ask({
        name: "suggestions",
        label: "the recommendations",
        optional: true,
        // Open-ended, and the answer prints on the invoice — worth waiting out
        // a thinking pause rather than filing half a sentence.
        patience: "long",
        prompt: copy.recommendations,
        parse: window.GMMVoice.parse.sentence
      });
      if (recommendations) {
        const input = $("suggestionsInput");
        if (input) {
          input.value = recommendations;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        job.suggestions = recommendations;
        job.updatedAt = new Date().toISOString();
        queueJobSync(job);
      }

      const blocked = jobReadyForInvoice(job);
      if (blocked) {
        await speak(blocked);
        return false;
      }

      const draft = invoiceDraft(job);
      const okay = await confirm(fillPrompt(copy.invoice, {
        subject: vehicleName(job) || job.id,
        labor: money(draft.laborCents),
        parts: money(draft.materialsCents),
        total: money(draft.totalCents)
      }));
      if (!okay) {
        await speak(copy.declined);
        return false;
      }

      timerAction(job, "finish", { skipConfirm: true });
      await speak(copy.filed);
      return true;
    });
    await renderJob();
  }

  $("homeButton").addEventListener("click", showBoard);
  $("newJobButton").addEventListener("click", openNewJob);

  // The job list stays the default. Grouping by customer is a second way to
  // read the same ledger, never a step between his thumb and a clock-in.
  for (const [id, mode] of [["boardModeJobs", "jobs"], ["boardModeCustomers", "customer"], ["boardModeAppointments", "appointments"]]) {
    const button = $(id);
    if (!button) continue;
    button.addEventListener("click", () => {
      if (mode === "customer") {
        // Tapping 1 again from inside a profile goes back to the list.
        openClientId = "";
        openVehicleKey = "";
      }
      if (state.boardMode === mode && mode !== "customer") return;
      state.boardMode = mode;
      renderBoard();
    });
  }

  /**
   * Every agent call goes through here rather than touching `window.GMMAgent`
   * directly. The agent is a separate script, and a phone running a stale
   * service-worker shell can open this page without it — reaching for it
   * unguarded took the whole app down at boot rather than losing one button.
   * Clocking in has to keep working when the talking does not.
   */
  const agent = () => window.GMMAgent || null;

  $("talkItInButton").addEventListener("click", () => {
    jobForm.classList.add("wizard-all");
    showCarFields();
    showWizardStep(Number(jobForm.dataset.step) || 1);
  });
  $("talkItInButton").addEventListener("click", async () => {
    // Unlock audio inside the tap itself — iOS ignores a later attempt.
    window.GMMVoice?.prime();
    await agent()?.talkItIn();
    renderCarPicker();
  });

  $("shopAgentButton").addEventListener("click", () => agent()?.openChat());

  /**
   * Both agent entry points stay hidden until the Worker says the key is set.
   * A button that always answers "not configured" teaches people to stop
   * tapping it, and they do not start again once it works.
   */
  void Promise.resolve(agent()?.available() ?? false).then((ready) => {
    $("shopAgentButton").classList.toggle("hidden", !ready);
    $("talkRow").classList.toggle("hidden", !ready);
  });
  /**
   * The button Thomas asked for: one tap, anywhere in the app, that writes
   * everything down and says plainly whether it made it off the phone. It is
   * deliberately not the same as "Sync now" — that pulls the cloud's copy down
   * first, which is the wrong move when the thing you are worried about is the
   * work sitting on this phone.
   */
  $("saveAllButton").addEventListener("click", async () => {
    const button = $("saveAllButton");
    button.disabled = true;
    try {
      // Anything half-typed in the open New Job sheet goes down first.
      if (jobDialog.open) {
        clearTimeout(jobDraftAutosaveTimer);
        saveJobDraft();
      }
      saveState();
      await flushSyncQueue();
      const waiting =
        pendingJobIds().length + pendingReceipts().length +
        pendingDeletes().length + pendingClockEvents().length;
      notify(waiting
        ? `Saved on this phone. ${waiting} change${waiting === 1 ? "" : "s"} still uploading.`
        : `Everything saved · ${state.jobs.length} job${state.jobs.length === 1 ? "" : "s"} in the cloud ledger.`);
    } catch (error) {
      notify(
        error instanceof Error
          ? `Saved on this phone, but the cloud did not answer: ${error.message}`
          : "Saved on this phone; the cloud did not answer.",
        true
      );
    } finally {
      button.disabled = false;
    }
  });

  $("syncButton").addEventListener("click", async () => {
    if (await ensureCloudSync()) {
      renderBoard();
      notify("Cloud ledger is up to date.");
    }
  });
  $("closeJobDialog").addEventListener("click", closeJobDialog);
  $("cancelJobButton").addEventListener("click", closeJobDialog);
  $("addMaterialButton").addEventListener("click", () => addMaterialRow());
  $("closeReceiptDialog").addEventListener("click", closeReceiptDialog);
  $("cancelReceiptButton").addEventListener("click", closeReceiptDialog);
  $("backupButton").addEventListener("click", backupData);
  $("restoreButton").addEventListener("click", () => $("restoreInput").click());
  $("signOutButton")?.addEventListener("click", () => {
    if (!window.confirm("Sign out on this phone? Jobs saved in the cloud stay. You'll need the PIN to sign back in.")) return;
    window.GMMAuth?.signOut();
    window.location.reload();
  });

  $("restoreInput").addEventListener("change", () => {
    const file = $("restoreInput").files?.[0];
    if (file) restoreData(file);
  });

  document.querySelectorAll("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => button.closest("dialog")?.close());
  });

  $("settingsSave")?.addEventListener("click", saveSettingsSheet);
  $("settingsButton")?.addEventListener("click", openSettings);
  const toTopButton = $("toTopButton");
  if (toTopButton) {
    toTopButton.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
    const showToTop = () => { toTopButton.hidden = window.scrollY < 600; };
    window.addEventListener("scroll", showToTop, { passive: true });
    showToTop();
  }
  const markTopbar = () => document.documentElement.style.setProperty("--topbar-h", `${topbarHeight()}px`);
  window.addEventListener("resize", markTopbar);
  markTopbar();
  const stripeDialog = $("stripeDialog");
  if (stripeDialog) stripeDialog.addEventListener("click", (event) => {
    if (event.target === stripeDialog) stripeDialog.close();
  });

  [jobDialog, receiptDialog].forEach((dialog) => {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  });

  window.addEventListener("hashchange", () => {
    const match = /^#job\/(.+)$/.exec(window.location.hash);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (selectedJobId !== id) openJob(id);
    } else if (selectedJobId) showBoard();
  });

  window.addEventListener("online", () => {
    // Typed work first (an untouched page is left alone; see workOrderTyped).
    if (workOrderTyped) flushOpenJobAutosave?.();
    void syncFromCloud()
      .then(() => {
        if (selectedJobId) renderJob();
        else renderBoard();
      })
      .catch(() => setSyncStatus("error"));
  });
  window.addEventListener("offline", () => setSyncStatus("pending"));

  setInterval(updateLiveTimer, 1000);

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }

  // ------------------------------------------------------- the screen he left
  //
  // iOS throws a backgrounded page away whenever it wants the memory: the
  // camera for a receipt, a phone call, the phone locked in his pocket. A
  // home-screen app then starts over at its first page, and even a Safari tab
  // gets back only the job named in its address: never the open tab, how far
  // down he was, or what he had half typed into a payment, a reminder, a
  // time-sheet row or the New Job form. So the moment the app leaves the
  // screen, typed work goes into the ledger and the screen itself is written
  // down. The next open puts all of it back.
  const SCREEN_STORAGE = "gold-mobile-mechanic-screen-v1";
  // Back within a few hours means "I was in the middle of this". After that
  // the home screen is the better place to start.
  const SCREEN_KEEP_MS = 4 * 60 * 60 * 1000;
  const WORK_ORDER_TABS = ["", "customer", "inspect", "document", "clock", "parts"];
  const VEHICLE_TABS = ["owner", "estimates", "invoices", "history", "reminders"];

  function leaveScreen() {
    try {
      flushOpenJobAutosave?.();
    } catch {
      // Storage full. His next save shows why; still try to note the screen.
    }
    if (jobDialog.open) {
      clearTimeout(jobDraftAutosaveTimer);
      saveJobDraft();
    }
    const screen = { at: Date.now(), y: Math.round(window.scrollY || 0) };
    if (selectedJobId) {
      screen.jobId = selectedJobId;
      if (openTabs.has(selectedJobId)) screen.tab = openTabs.get(selectedJobId);
      if (jobView.dataset.jobId === selectedJobId) {
        rememberWorkOrder(selectedJobId);
        screen.draft = workOrderDrafts.get(selectedJobId);
      }
      if (boardReturn) screen.boardY = boardReturn.y;
    } else if (openClientId) {
      screen.client = { id: openClientId, vehicle: openVehicleKey, tab: vehicleTab };
    }
    if (jobDialog.open) screen.wizardStep = Number(jobForm.dataset.step) || 1;
    try {
      localStorage.setItem(SCREEN_STORAGE, JSON.stringify(screen));
    } catch {
      // Storage full: the next open starts on the home screen, nothing worse.
    }
  }

  function savedScreen() {
    try {
      const screen = JSON.parse(localStorage.getItem(SCREEN_STORAGE) || "null");
      // Either way round: a phone's clock can be set back a little between
      // leaving and coming back.
      const age = Math.abs(Date.now() - Number(screen?.at));
      return screen && typeof screen === "object" && age < SCREEN_KEEP_MS ? screen : null;
    } catch {
      return null;
    }
  }

  /** Only the shapes rememberWorkOrder writes. Anything else is dropped. */
  function workOrderDraftFrom(saved) {
    const text = (value) => (typeof value === "string" ? value : "");
    const list = (value) => (Array.isArray(value) ? value : []);
    const fields = {};
    for (const key of WORK_ORDER_FIELD_IDS) {
      if (typeof saved?.fields?.[key] === "string") fields[key] = saved.fields[key];
    }
    return {
      fields,
      panels: list(saved?.panels)
        .filter((pair) => Array.isArray(pair) && typeof pair[0] === "string")
        .map(([key, open]) => [key, open === true]),
      edits: list(saved?.edits)
        .filter((edit) => Array.isArray(edit) && edit.length === 3 && edit.every((part) => typeof part === "string")),
      rows: list(saved?.rows)
        .filter((row) => row && typeof row.draftId === "string")
        .map((row) => ({ draftId: row.draftId, date: text(row.date), start: text(row.start), end: text(row.end) }))
    };
  }

  /** Back where he left off, drawn from this phone's own copy: no waiting on signal. */
  async function showLastScreen() {
    const screen = savedScreen();
    const fromAddress = /^#job\/(.+)$/.exec(window.location.hash);
    const id = fromAddress ? decodeURIComponent(fromAddress[1]) : String(screen?.jobId || "");
    if (id && findJob(id)) {
      const same = screen?.jobId === id;
      if (same && WORK_ORDER_TABS.includes(screen.tab)) openTabs.set(id, screen.tab);
      if (same && screen.draft) workOrderDrafts.set(id, workOrderDraftFrom(screen.draft));
      await openJob(id);
      if (same && selectedJobId === id) {
        if (boardReturn && Number.isFinite(screen.boardY)) boardReturn.y = screen.boardY;
        window.scrollTo({ top: Math.max(0, Number(screen.y) || 0), behavior: "instant" });
      }
    } else {
      if (screen && !screen.jobId && typeof screen.client?.id === "string") {
        openClientId = screen.client.id;
        openVehicleKey = typeof screen.client.vehicle === "string" ? screen.client.vehicle : "";
        if (VEHICLE_TABS.includes(screen.client.tab)) vehicleTab = screen.client.tab;
      }
      renderBoard();
      if (screen && !screen.jobId) window.scrollTo({ top: Math.max(0, Number(screen.y) || 0), behavior: "instant" });
    }
    const step = Number(screen?.wizardStep);
    if (step >= 1 && step <= 3 && loadJobDraft()) {
      openJobDialog();
      showWizardStep(step);
    }
  }

  /** New jobs from the cloud, drawn without losing his place or his typing. */
  function redrawBoardInPlace() {
    const active = document.activeElement;
    const id = active && boardView.contains(active) ? active.id : "";
    let caret = null;
    try {
      if (id && typeof active.selectionStart === "number") caret = [active.selectionStart, active.selectionEnd];
    } catch {
      // Inputs without a caret (a button, a date) have nothing to put back.
    }
    renderBoard();
    const next = id ? $(id) : null;
    if (next && next !== active) {
      next.focus({ preventScroll: true });
      if (caret) next.setSelectionRange?.(...caret);
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leaveScreen();
  });
  window.addEventListener("pagehide", leaveScreen);
  // The app puts the scroll back itself; the browser doing it too, on a page
  // that draws after it loads, is a jump.
  if (window.history && "scrollRestoration" in window.history) window.history.scrollRestoration = "manual";

  async function initialize() {
    saveState();
    // The shop's sign-in card, only when its server is locked and this phone
    // has never signed in (or signed out).
    if (window.GMMAuth?.signInOnOpen) await window.GMMAuth.signInOnOpen().catch(() => false);
    // Draw the screen he left from this phone's copy first. Waiting on the
    // cloud put an empty job list in front of him for as long as a weak
    // signal took, then threw him into the job when it finally answered.
    await showLastScreen();
    let changed = false;
    try {
      changed = await syncFromCloud();
    } catch (error) {
      setSyncStatus("error");
      notify(error instanceof Error ? error.message : "Cloud sync could not connect.", true);
    }
    firstSyncDone = true;
    const fromAddress = /^#job\/(.+)$/.exec(window.location.hash);
    if (!selectedJobId && fromAddress && findJob(decodeURIComponent(fromAddress[1]))) {
      // A job named in the address that only the cloud had: a new phone, a link.
      await openJob(decodeURIComponent(fromAddress[1]));
    } else if (!selectedJobId && (changed || !state.jobs.length)) {
      // New jobs from the cloud, or the "getting your jobs" note to replace.
      redrawBoardInPlace();
    }
  }

  void initialize();
})();
