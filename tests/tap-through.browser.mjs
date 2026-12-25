// Browser tap-through of the v44+ work order, in a real Chrome layout (sticky
// bars, round buttons, the phone keyboard), which linkedom cannot show.
// Run on the Mac:   node --test tests/tap-through.browser.mjs
// Playwright is found in PLAYWRIGHT_MODULE, this app's node_modules, or
// ~/dev/fga-tools/node_modules/playwright. WIDTH=320 tries a small phone.
// Synthetic ledger only. Service workers blocked; every request intercepted.
// Updated 2026-12-23 for the v44 tabs, home 1-2-3 and the v45 fixes, then the
// smoothness flows: put away and back, a weak signal, a steady top bar, 16px
// boxes, no double-tap zoom and no layout shift nobody asked for.
// First real run 2026-12-24 (Thomas's Mac): 16/18, both failures in the test.
// The estimate flow now switches the Document tab to Estimate first, and the
// eight test customers have eight different names. Second run: a part's cost
// box sat under its own + button and the "Auto saved" toast caught taps (a
// real phone bug, fixed in v46). The estimate flow now measures every box on
// a line and what is on top of its middle. Run it with WIDTH=320 too.
// v47 (Thomas's phone check, 2026-12-24): on a filed invoice the customer and
// vehicle are corrected without Unsubmit, and the bill stays filed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve, sep, join } from "node:path";
import { homedir } from "node:os";

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const tried = [];
  for (const id of [process.env.PLAYWRIGHT_MODULE, "playwright", join(homedir(), "dev/fga-tools/node_modules/playwright")].filter(Boolean)) {
    try { return require(id); } catch { tried.push(id); }
  }
  throw new Error("Playwright not found. Tried: " + tried.join(", ") + ". Set PLAYWRIGHT_MODULE=/path/to/node_modules/playwright");
}
const { chromium } = loadPlaywright();
const docs = resolve(process.env.TEST_DOCS || fileURLToPath(new URL("../docs", import.meta.url)));
const date = "2026-12-10T16:00:00Z";
// Eight different people. "Shop Test 1" and "Shop Test 2" would be ONE client:
// the app drops one-letter name parts, so a middle initial never splits a person.
const NAMES = ["Ava Larsen","Ben Ortiz","Cara Nguyen","Dan Price","Eli Moss","Faye Kim","Gus Hale","Hal Reed"];
const jobs = Array.from({length:8}, (_, i) => ({
  id:"GMM-100"+i, customerName:NAMES[i], customerPhone:"40655500"+i+"0", vehicleMake:"Ford", vehicleModel:"Pickup "+i,
  createdAt:date, updatedAt:date, laborRateCents:10000, status:i===0?"clocked_out":"invoiced",
  archived: i===7, timeEntries:[], receipts:[], materials:[], eventHistory:[],
  invoice:i ? {invoiceNumber:"TEST-"+i, createdAt:i===2?date:"2026-12-18T15:00:00Z",
    laborCents:20000,totalCents:20000,balanceDueCents:20000} : undefined,
  payments:i===3?[{id:"paid",kind:"payment",amountCents:20000,date:"2026-12-18"}]:[],
  serviceReminders:[1,2,3].map(n=>({id:"r"+i+n,label:"Service "+n,dueMiles:5000*n}))
}));
let browser;
before(async()=>{
  // Playwright's own Chromium if it is installed, else the Mac's Chrome.
  try { browser=await chromium.launch(); } catch { browser=await chromium.launch({channel:"chrome"}); }
});
after(async()=>browser?.close());
function flow(name,hash,run){
  test(name, async t=>{
    const page=await browser.newPage({viewport:{width:Number(process.env.WIDTH||390),height:740},isMobile:true,hasTouch:true,serviceWorkers:"block",timezoneId:"America/Denver"});
    t.after(()=>page.close());
    page.setDefaultTimeout(3200);
    let release, hold;
    const delayNext=()=>{ hold=new Promise(r=>{release=r;}); return ()=>release(); };
    const errors=[], ledger=structuredClone(jobs), writes=[], events=[];
    // slowMs makes the cloud's job list answer late: a weak signal.
    const cloud={slowMs:0};
    page.on("pageerror", e=>errors.push(e.message));
    page.on("dialog", d=>d.accept());
    await page.clock.install({time:new Date("2026-12-18T19:00:00Z")});
    await page.addInitScript(()=>{localStorage.setItem("gmm-sync-token","fictional.signature");});
    // Layout shifts nobody's tap caused (Chrome only; an empty list elsewhere).
    await page.addInitScript(()=>{
      window.__shifts=[];
      try { new PerformanceObserver(list=>{ for(const e of list.getEntries()) if(!e.hadRecentInput) window.__shifts.push(e.value); }).observe({type:"layout-shift",buffered:true}); } catch {}
    });
    await page.route("**/*", async route=>{
      const req=route.request(), u=new URL(req.url()), path=u.pathname;
      if(u.origin==="https://shop.test"){
        const file=resolve(docs,path==="/"? "index.html":path.slice(1));
        return file.startsWith(docs+sep) ? route.fulfill({path:file}).catch(()=>route.abort()) : route.abort();
      }
      const reply=json=>route.fulfill({json,headers:{"access-control-allow-origin":"*"}});
      if(path==="/api/jobs" && req.method()==="GET"){
        if(cloud.slowMs) await new Promise(r=>setTimeout(r,cloud.slowMs));
        return reply({jobs:ledger}).catch(()=>{});
      }
      if(req.method()==="PUT" && /^\/api\/jobs\/GMM-\d+$/.test(path)){
        const job=req.postDataJSON();
        writes.push(job);
        if(hold){const gate=hold;hold=null;await gate;}
        ledger[ledger.findIndex(j=>j.id===job.id)]=job;
        return reply({job});
      }
      if(path.endsWith("/events")){events.push(req.postDataJSON());return reply({recorded:true});}
      if(path==="/api/health")return reply({ok:true});
      return route.abort();
    });
    await page.goto("https://shop.test/"+(hash===null?"":"#job/"+jobs[hash].id));
    await page.waitForSelector(hash===null?"#jobGrid .job-card":"#backButton");
    const l=s=>page.locator(s), value=s=>l(s).inputValue();
    async function center(el){
      await el.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
      return (await el.boundingBox()).y;
    }
    async function tap(s, stay=true){
      const el=typeof s==="string"?l(s):s;
      const y=await center(el);
      await el.tap();
      if(stay){
        await page.waitForTimeout(45);
        const box=await el.boundingBox();
        assert.ok(box && Math.abs(y-box.y)<6, String(el)+" moved from "+y+" to "+box?.y);
        assert.ok(await el.evaluate(e=>e===document.activeElement), String(el)+" lost focus");
      }
    }
    // v44: one work order tab open at a time; open the one a field lives in first.
    async function openTab(key){
      const toggle=l('[data-tab-toggle="'+key+'"]');
      if((await toggle.getAttribute("aria-expanded"))!=="true"){ await center(toggle); await toggle.tap(); }
      await l("#wo-panel-"+key).waitFor();
    }
    // Tax, shop supplies, deposit and + Fee sit in a folded panel.
    async function openExtras(){
      const box=l("#estimateCard .estimate-extras");
      if(!(await box.evaluate(e=>e.open))){ const summary=box.locator("summary"); await center(summary); await summary.tap(); }
      await l('[data-add-line="fee"]').waitFor();
    }
    const record=i=>page.evaluate(i=>JSON.parse(localStorage["gold-mobile-mechanic-phone-v1"]).jobs.find(j=>j.id==="GMM-100"+i),i);
    await run({page,l,tap,center,value,record,ledger,writes,events,delayNext,openTab,openExtras,cloud});
    assert.deepEqual(errors,[]);
  });
}

flow("estimate — all line types, fields, extras and removals preserve the next card's draft",0,async({page,l,tap,value,record,openTab,openExtras})=>{
  await openTab("document");
  // Job 0 was billed off the clock, so the Document tab opens on Invoice and
  // its estimate sits folded under "Deposit". Build it the way a mechanic
  // would: tap Estimate, then confirm the switch.
  await tap('[data-doc-mode="estimate"]',false);
  await tap("#docSwitchConfirm",false);
  await l('[data-add-line="labor"]').waitFor();
  assert.equal(await l('[data-doc-mode="estimate"]').getAttribute("aria-pressed"),"true");
  await l("#reminderLabelInput").fill("Leave this unfinished");
  const lines=l("[data-estimate-line]");
  // Every box on a line is wide enough to read, and a tap on its middle lands
  // on it, never on a + button or a toast (v46: in half a row the hours box
  // was ~20px and a part's cost box slid under its own +).
  const crowded=()=>page.evaluate(()=>[...document.querySelectorAll("#estimateCard [data-estimate-line] input")].map(e=>{
    e.scrollIntoView({block:"center",behavior:"instant"});
    const r=e.getBoundingClientRect(), hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return r.width>=44&&hit===e ? null : [e.dataset.lineField,Math.round(r.width),hit&&(hit.getAttribute("aria-label")||hit.className||hit.tagName)];
  }).filter(Boolean));
  assert.equal(await page.evaluate(()=>getComputedStyle(document.getElementById("toast")).pointerEvents),"none","a toast never catches a tap");
  for(const [i,kind] of ["labor","part","fee"].entries()){
    if(kind==="fee") await openExtras();
    await tap('[data-add-line="'+kind+'"]');
    assert.equal(await lines.count(),i+1);
    assert.equal(await value("#reminderLabelInput"),"Leave this unfinished");
    assert.deepEqual(await crowded(),[],kind+": a box on the line is too narrow to read, or something covers its middle");
    // Description, then hours or qty, then rate, his cost or price each.
    const inputs=lines.nth(i).locator("input");
    for(const [n,v] of [kind,"2","13.50"].entries()){
      await inputs.nth(n).tap(); await inputs.nth(n).fill(v);
      assert.equal(await inputs.nth(n).inputValue(),v);
    }
    if(i===0)await l("#estimateNotesInput").fill("Keep this draft");
    assert.equal(await value("#estimateNotesInput"),"Keep this draft");
  }
  await page.locator("#estimateNotesInput").tap();
  await openExtras();
  for(const field of ["#estimateTaxInput","#estimateSuppliesInput","#estimateDepositInput"]){
    await l(field).tap(); await l(field).fill("5"); await l(field).blur();
    assert.equal(await value("#estimateNotesInput"),"Keep this draft");
  }
  // No markup is set in this ledger, so his part cost is the price.
  assert.deepEqual((await record(0)).estimate.lines.map(a=>[a.description,a.unitCents,a.quantity]),["labor","part","fee"].map(k=>[k,1350,2]));
  for(let n=2;n>=0;n--){
    await tap(l("[data-remove-line]").first(),false);
    assert.equal(await lines.count(),n);
    assert.equal(await value("#reminderLabelInput"),"Leave this unfinished");
  }
});
flow("payments — terms and flags retain the amount, method, date, note and open owner view",1,async({page,l,center,value,tap,record})=>{
  await tap("#paymentsCard summary",false);
  await l("#paymentAmountInput").fill("15.50");
  await l("#paymentNoteInput").fill("test memo");
  await l("#paymentDateInput").fill("2026-12-15");
  const method=await l("#paymentMethodSelect option").last().innerText();
  await l("#paymentMethodSelect").selectOption(method);
  for(const sel of ["#termsSelect","#billingFlagSelect"]){
    for(const option of await l(sel+" option").evaluateAll(els=>els.map(e=>e.value))){
      const y=await center(l(sel)); await l(sel).focus(); await l(sel).selectOption(option);
      assert.equal(await value(sel),option);
      assert.equal(await value("#paymentAmountInput"),"15.50");
      assert.equal(await value("#paymentMethodSelect"),method);
      assert.equal(await value("#paymentDateInput"),"2026-12-15");
      assert.equal(await value("#paymentNoteInput"),"test memo");
      assert.equal(await l("#paymentsCard details[open]").count(),1);
      assert.ok(Math.abs(y-(await l(sel).boundingBox()).y)<6);
      assert.ok(await l(sel).evaluate(e=>document.activeElement===e));
    }
  }
  await tap('[data-payment-add="payment"]');
  assert.equal(await value("#paymentAmountInput"),"");
  assert.equal((await record(1)).payments.length,1);
  await l("#paymentAmountInput").fill("1");
  await tap('[data-payment-add="refund"]');
  await tap("[data-payment-mark-paid]",false);
  assert.equal((await record(1)).payments.length,3);
  assert.ok(await l("[data-payment-mark-paid]").isDisabled());
  for(let n=2;n>=0;n--){await tap(l("[data-payment-void]").first(),false);assert.equal(await l("[data-payment-void]").count(),n);}
});

flow("filed invoice — the customer and vehicle are fixed without Unsubmit; the bill stays filed",2,async({page,l,tap,record,writes,openTab})=>{
  await openTab("customer");
  assert.equal(await l('[data-edit-toggle="agreedWorkCard"]').count(),0,"the work stays locked");
  await tap('[data-edit-toggle="jobDetailsCard"]',false);
  const phone='[data-job-field="customerPhone"]';
  await l(phone).waitFor();
  // Every box in the editor is wide enough to read, and a tap on its middle lands on it.
  const crowded=await page.evaluate(()=>[...document.querySelectorAll("#jobDetailsFields input:not([type=hidden])")].map(e=>{
    e.scrollIntoView({block:"center",behavior:"instant"});
    const r=e.getBoundingClientRect(), hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return r.width>=44&&hit===e ? null : [e.dataset.jobField,Math.round(r.width),hit&&(hit.getAttribute("aria-label")||hit.className||hit.tagName)];
  }).filter(Boolean));
  assert.deepEqual(crowded,[],"every box in the editor has room and nothing sits on top of it");
  await tap(phone);
  await l(phone).fill("406 555 0299");
  await tap('[data-edit-toggle="jobDetailsCard"]',false);
  await page.waitForFunction(()=>JSON.parse(localStorage["gold-mobile-mechanic-phone-v1"]).jobs.find(j=>j.id==="GMM-1002")?.customerPhone==="406 555 0299");
  const saved=await record(2);
  assert.equal(saved.status,"invoiced","the invoice stays filed");
  assert.equal(saved.invoice.totalCents,20000,"with the same total");
  for(let i=0;i<60&&!writes.some(w=>w.id==="GMM-1002"&&w.customerPhone==="406 555 0299");i++) await page.waitForTimeout(50);
  const mine=writes.filter(w=>w.id==="GMM-1002");
  assert.ok(mine.some(w=>w.customerPhone==="406 555 0299"),"the correction reaches the ledger");
  assert.ok(mine.every(w=>w.status==="invoiced"),"and never unfiles the invoice");
  assert.match(await l("#jobDetailsCard").innerText(),/406 555 0299/);
});
flow("reminders — toggle and remove every row without losing the new one",0,async({l,value,tap,record,openTab})=>{
  await openTab("document");
  await l("#reminderLabelInput").fill("Coolant");
  await l("#reminderDateInput").fill("2027-01-02");
  await l("#reminderMilesInput").fill("45000");
  for(const row of await l("[data-reminder-done]").all()){
    await tap(row);
    assert.equal(await row.textContent(),"Reopen");
    assert.equal(await value("#reminderLabelInput"),"Coolant");
    assert.equal(await value("#reminderDateInput"),"2027-01-02");
    assert.equal(await value("#reminderMilesInput"),"45000");
  }
  for(let i=0;i<3;i++)await tap(l("[data-reminder-void]").first(),false);
  await tap("[data-reminder-add]");
  assert.equal(await value("#reminderLabelInput"),"");
  assert.equal((await record(0)).serviceReminders.filter(r=>!r.voided).length,1);
});
flow("clients — every client opens to their profile and All clients returns to the same row",null,async({page,l,center})=>{
  await l("#boardModeCustomers").tap();
  const rows=l("[data-client-open]:visible");
  await rows.first().waitFor();
  const ids=await rows.evaluateAll(els=>els.map(e=>e.dataset.clientOpen));
  assert.ok(ids.length>=7, "one row per client ("+ids.length+")");
  for(const id of ids){
    const row=l('[data-client-open="'+id+'"]');
    const y=await center(row); await row.tap();
    await l("[data-client-back]").waitFor();
    assert.equal(await l("[data-client-open]:visible").count(),0, id+": the profile replaces the list");
    await l("[data-client-back]").tap();
    await row.waitFor(); await page.waitForTimeout(200);
    assert.ok(Math.abs((await row.boundingBox()).y-y)<6, id+" list position");
    assert.ok(await row.evaluate(e=>e===document.activeElement), id+" focus");
  }
});
flow("board — filters, archive, job list",null,async({l,tap})=>{
  for(const [key,n] of Object.entries({all:7,unpaid:5,past_due:1,paid:1})){
    const f='[data-billing-filter="'+key+'"]';
    await tap(f);assert.equal(await l(f).getAttribute("aria-pressed"),"true");
    assert.equal(await l("#jobGrid .job-card").count(),n,key);
  }
  await tap("#toggleArchivedJobs",false);
  assert.equal(await l(".job-card[data-status=archived]").count(),1);
  await tap("#toggleArchivedJobs",false);await tap("[data-billing-filter=all]");
  for(const row of await l("#jobGrid .job-card").all()){
    await tap(row,false);await l("#backButton").tap();await row.waitFor();
    assert.ok(await row.evaluate(e=>document.activeElement===e));
  }
});
flow("clock — a partially filled time row survives clock in/out, then posts once",0,async({page,l,tap,record,events,openTab})=>{
  await openTab("clock");
  await tap("#addWorkedTimeButton",false);
  const row=l("[data-draft-id]").first();
  for(const [field,v] of [["date","2026-12-14"],["start","09:00"],["end","10:00"]])await row.locator("[data-session-"+field+"]").fill(v);
  for(const [i,action] of ["clock_in","clock_out"].entries()){
    await tap("[data-timer-action="+action+"]",false);
    assert.equal(await row.locator("[data-session-start]").inputValue(),"09:00");
    assert.equal((await record(0)).timeEntries.length,1);
    await page.waitForTimeout(120);assert.equal(events.length,i+1);
    await page.clock.fastForward(60000);
  }
  await tap(row.locator("[data-session-done]"),false);
  assert.equal((await record(0)).timeEntries.length,2);
  for(const item of await l("[data-entry-id]").all())await tap(item.locator("[data-session-done]"),false);
  assert.equal((await record(0)).timeEntries.length,2);
});

flow("slow connection — the second edit reaches the ledger after the first reply",1,async({page,l,delayNext,writes,ledger})=>{
  const release=delayNext();
  try {
    await l("#termsSelect").selectOption({index:1});
    await new Promise(r=>setTimeout(r,100));
    assert.equal(writes.length,1);
    await l("#termsSelect").selectOption({index:2});
    assert.equal(writes.length,1);
  } finally { release(); }
  await page.waitForTimeout(250);
  assert.equal(writes.length,2);
  assert.equal(String(ledger[1].termsDays),await l("#termsSelect").inputValue());
});

flow("double taps cannot post two transactions, even before redraw",1,async({page,l,record,writes})=>{
  await l("#paymentAmountInput").fill("10");
  await l('[data-payment-add="payment"]').evaluate(e=>{e.click();e.click();});
  await page.waitForTimeout(150);
  assert.equal((await record(1)).payments.length,1);
  assert.equal(writes.length,1);
  await l("#reminderLabelInput").fill("Tires");
  await l("#reminderMilesInput").fill("5000");
  await l("[data-reminder-add]").evaluate(e=>{e.click();e.click();});
  await page.waitForTimeout(150);
  assert.equal((await record(1)).serviceReminders.length,4);
  assert.equal(writes.length,2);
});

flow("offline — preserve notes and a single queued change through reconnect and Back",1,async({page,l,tap,value,ledger})=>{
  await page.context().setOffline(true);
  await page.waitForFunction(()=>!navigator.onLine);
  await l("#paymentNoteInput").fill("unposted draft");
  await tap(l("[data-reminder-done]").first());
  assert.equal(await value("#paymentNoteInput"),"unposted draft");
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage["gold-mobile-mechanic-pending-jobs-v1"]).length),1);
  await page.context().setOffline(false);
  await page.waitForFunction(()=>JSON.parse(localStorage["gold-mobile-mechanic-pending-jobs-v1"]).length===0);
  assert.ok(ledger[1].serviceReminders[0].done);
  await l("#backButton").tap();
  await l('#jobGrid [data-job-id="GMM-1002"] .job-card').tap();
  assert.equal(await value("#paymentNoteInput"),"");
  await page.goBack();
  await l('#jobGrid [data-job-id="GMM-1001"] .job-card').tap();
  assert.equal(await value("#paymentNoteInput"),"unposted draft");
});

flow("inspection — every row stays open and focused including the last rating",0,async({l,tap,openTab})=>{
  await openTab("inspect");
  const groups=l("[data-inspect-group]");
  assert.ok(await groups.count()>=3);
  for(const group of await groups.all()){
    for(const good of await group.locator('[data-inspect-rate="good"]').all()){
      await tap(good);
      assert.ok(await group.evaluate(e=>e.open));
      assert.equal(await good.getAttribute("aria-pressed"),"true");
    }
  }
});

flow("reduced viewport — the active note stays reachable above the phone keyboard area",1,async({page,l,center})=>{
  const el=l("#paymentNoteInput");
  await center(el);await el.tap();await el.fill("still editing");
  await page.setViewportSize({width:page.viewportSize().width,height:340});
  await page.waitForTimeout(320);
  assert.ok(await el.evaluate(e=>{
    const r=e.getBoundingClientRect();
    return document.activeElement===e && r.top>=0 && r.bottom<=innerHeight &&
      document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===e;
  }));
});

// ---------------------------------------------------------------- v44 layout

flow("tabs — one open at a time; the open header never hides under the top bar and rides under it",1,async({page,l,openTab})=>{
  const keys=await l("[data-tab-toggle]").evaluateAll(els=>els.map(e=>e.dataset.tabToggle));
  assert.deepEqual(keys,["customer","inspect","document","clock","parts"]);
  const bar=await l(".topbar").evaluate(e=>e.getBoundingClientRect().bottom);
  for(const key of keys){
    await openTab(key);
    assert.deepEqual(await l(".wo-tab-panel:not([hidden])").evaluateAll(els=>els.map(e=>e.id)),["wo-panel-"+key],key+" alone is open");
    const top=await l('.wo-tab[data-tab="'+key+'"] .wo-tab-head').evaluate(e=>e.getBoundingClientRect().top);
    assert.ok(top>=bar-1, key+": its header is not under the top bar ("+top+" vs "+bar+")");
  }
  // Partway down the open invoice tab, its header sits right under the bar.
  await openTab("document");
  await page.evaluate(()=>{
    const tab=document.querySelector('.wo-tab[data-tab="document"]');
    window.scrollBy(0, tab.getBoundingClientRect().top + 300);
  });
  await page.waitForTimeout(60);
  const ride=await l('.wo-tab[data-tab="document"] .wo-tab-head').evaluate(e=>e.getBoundingClientRect().top);
  assert.ok(Math.abs(ride-bar)<=2, "the header rides under the bar ("+ride+" vs "+bar+")");
});

flow("keyboard — a field under the riding tab header is brought clear of it when the keyboard opens",1,async({page,l})=>{
  const el=l("#paymentNoteInput");
  await el.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
  await el.tap();
  // Park the note's middle under the riding header, as a scroll can.
  await page.evaluate(()=>{
    const bar=document.querySelector(".topbar").getBoundingClientRect().bottom;
    const headHeight=document.querySelector(".wo-tab.is-open .wo-tab-head").getBoundingClientRect().height;
    const box=document.getElementById("paymentNoteInput").getBoundingClientRect();
    window.scrollBy(0, (box.top + box.height/2) - (bar + headHeight - 4));
  });
  await page.waitForTimeout(60);
  assert.ok(await el.evaluate(e=>{
    const r=e.getBoundingClientRect();
    return Boolean(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest(".wo-tab-head"));
  }), "set-up: the note's middle is under the riding header");
  await page.setViewportSize({width:page.viewportSize().width,height:340});
  await page.waitForTimeout(320);
  assert.ok(await el.evaluate(e=>{
    const r=e.getBoundingClientRect();
    return document.activeElement===e && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===e;
  }), "the note is not under the header or the keyboard");
});

flow("round buttons — at the bottom of the page the gear and back-to-top cover no control",1,async({page})=>{
  await page.evaluate(()=>window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(120);
  const covered=await page.evaluate(()=>{
    const out=[];
    for(const el of document.querySelectorAll("button,input,select,textarea,summary,a[href]")){
      if(el.closest(".fab")||el.closest("dialog")) continue;
      const r=el.getBoundingClientRect();
      if(!r.width||!r.height||r.bottom<=0||r.top>=innerHeight) continue;
      const hit=document.elementFromPoint(Math.min(r.right-2,r.x+r.width/2),Math.min(innerHeight-2,r.y+r.height/2));
      if(hit&&hit.closest(".fab")) out.push((el.id||el.textContent||el.name||el.tagName).trim().slice(0,40));
    }
    return out;
  });
  assert.deepEqual(covered,[],"controls under a round button: "+covered.join(", "));
});

// ------------------------------------------------- smoothness (2026-12-23)

flow("put away — typed work is saved as the app leaves the screen; a fresh open comes back on the same tab, scroll and boxes",0,async({page,l,record,openTab})=>{
  await openTab("parts");
  const part=l('#jobMaterialRows [name="jobMaterialDescription"]').first();
  await part.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
  await part.tap(); await part.fill("Shop rags");
  await page.evaluate(()=>window.scrollBy(0,120));
  const y=await page.evaluate(()=>Math.round(scrollY));
  assert.ok(y>0,"scrolled into the page");
  // iOS takes the app off the screen: the camera, a call, the phone locked.
  await page.evaluate(()=>{
    Object.defineProperty(document,"visibilityState",{value:"hidden",configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.ok((await record(0)).materials.some(m=>m.description==="Shop rags"),"the part is in the ledger the moment the app leaves the screen");
  // A home-screen app starts over at its first page: no #job in the address.
  await page.goto("https://shop.test/");
  await l("#backButton").waitFor();
  assert.equal(await l('[data-tab-toggle="parts"]').getAttribute("aria-expanded"),"true","the parts tab is open again");
  assert.equal(await l('#jobMaterialRows [name="jobMaterialDescription"]').first().inputValue(),"Shop rags");
  await page.waitForTimeout(150);
  const back=await page.evaluate(()=>Math.round(scrollY));
  assert.ok(Math.abs(back-y)<=6,"back at the same scroll ("+back+" vs "+y+")");
});

flow("weak signal — a reopened app shows the jobs from the phone at once, and + New job opens without waiting",null,async({page,l,cloud})=>{
  cloud.slowMs=6000;
  const started=Date.now();
  await page.reload();
  await l("#jobGrid .job-card").first().waitFor({timeout:2000});
  assert.ok(Date.now()-started<2000,"the job list came from the phone, not the cloud");
  await l("#newJobButton").tap();
  await l("#jobDialog[open]").waitFor({timeout:1000});
  const small=await page.evaluate(()=>[...document.querySelectorAll("#jobForm input, #jobForm select, #jobForm textarea")]
    .filter(e=>e.offsetParent!==null&&!["hidden","file","checkbox","radio"].includes(e.type))
    .map(e=>[e.name||e.id,parseFloat(getComputedStyle(e).fontSize)]).filter(([,px])=>px<16));
  assert.deepEqual(small,[],"New Job boxes under 16px zoom the page on tap");
});

flow("sync status — going offline and back never changes the top bar's height or moves the page",1,async({page})=>{
  const where=()=>page.evaluate(()=>[document.querySelector(".topbar").getBoundingClientRect().height,document.querySelector(".job-hero").getBoundingClientRect().top]);
  const start=await where();
  await page.context().setOffline(true);
  await page.waitForFunction(()=>document.getElementById("syncDot").dataset.sync==="pending");
  assert.deepEqual(await where(),start,"offline: same bar height, page in the same place");
  await page.context().setOffline(false);
  await page.waitForFunction(()=>document.getElementById("syncDot").dataset.sync==="synced");
  assert.deepEqual(await where(),start,"back online: same bar height, page in the same place");
});

flow("phone boxes — every box on every tab is 16px or larger, every control ignores double-tap zoom, and nothing shifts on its own",0,async({page,l,openTab})=>{
  await page.waitForTimeout(400);
  await page.evaluate(()=>{window.__shifts=[];});
  for(const key of await l("[data-tab-toggle]").evaluateAll(els=>els.map(e=>e.dataset.tabToggle))){
    await openTab(key);
    const small=await page.evaluate(k=>[...document.querySelectorAll("#wo-panel-"+k+" :is(input,select,textarea)")]
      .filter(e=>e.offsetParent!==null&&!["hidden","file","checkbox","radio"].includes(e.type))
      .map(e=>[e.id||e.name||e.className,parseFloat(getComputedStyle(e).fontSize)]).filter(([,px])=>px<16),key);
    assert.deepEqual(small,[],key+": boxes under 16px zoom the page on tap");
  }
  const zoomable=await page.evaluate(()=>[...document.querySelectorAll("button,summary,input,select,textarea")]
    .filter(e=>e.offsetParent!==null&&!["manipulation","pan-y"].includes(getComputedStyle(e).touchAction))
    .map(e=>e.id||e.className||e.tagName).slice(0,8));
  assert.deepEqual(zoomable,[],"controls a quick double tap would zoom");
  await page.waitForTimeout(700);
  const shift=await page.evaluate(()=>window.__shifts.reduce((a,b)=>a+b,0));
  assert.ok(shift<0.01,"the page shifted by itself ("+shift.toFixed(3)+")");
  if(await l("#settingsButton").count()){
    await l("#settingsButton").tap();
    await l("#settingsDialog[open]").waitFor();
    const tiny=await page.evaluate(()=>[...document.querySelectorAll("#settingsDialog :is(input,select,textarea)")]
      .filter(e=>e.offsetParent!==null&&!["hidden","file","checkbox","radio"].includes(e.type))
      .map(e=>[e.id||e.name||e.className,parseFloat(getComputedStyle(e).fontSize)]).filter(([,px])=>px<16));
    assert.deepEqual(tiny,[],"gear boxes under 16px zoom the page on tap");
  }
});
