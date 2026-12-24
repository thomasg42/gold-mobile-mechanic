// PLAYWRIGHT_MODULE=/path/to/playwright node --test tests/tap-through.browser.mjs
// Synthetic ledger only. Block service workers and intercept *every* request.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const docs = resolve(process.env.TEST_DOCS || fileURLToPath(new URL("../docs", import.meta.url)));
const date = "2026-12-10T16:00:00Z";
const jobs = Array.from({length:8}, (_, i) => ({
  id:"GMM-100"+i, customerName:"Shop Test "+i, vehicleMake:"Ford", vehicleModel:"Pickup "+i,
  createdAt:date, updatedAt:date, laborRateCents:10000, status:i===0?"clocked_out":"invoiced",
  archived: i===7, timeEntries:[], receipts:[], materials:[], eventHistory:[],
  invoice:i ? {invoiceNumber:"TEST-"+i, createdAt:i===2?date:"2026-12-18T15:00:00Z",
    laborCents:20000,totalCents:20000,balanceDueCents:20000} : undefined,
  payments:i===3?[{id:"paid",kind:"payment",amountCents:20000,date:"2026-12-18"}]:[],
  serviceReminders:[1,2,3].map(n=>({id:"r"+i+n,label:"Service "+n,dueMiles:5000*n}))
}));
let browser;
before(async()=>{ browser=await chromium.launch(); });
after(async()=>browser?.close());
function flow(name,hash,run){
  test(name, async t=>{
    const page=await browser.newPage({viewport:{width:Number(process.env.WIDTH||390),height:740},isMobile:true,hasTouch:true,serviceWorkers:"block",timezoneId:"America/Denver"});
    t.after(()=>page.close());
    page.setDefaultTimeout(3200);
    let release, hold;
    const delayNext=()=>{ hold=new Promise(r=>{release=r;}); return ()=>release(); };
    const errors=[], ledger=structuredClone(jobs), writes=[], events=[];
    page.on("pageerror", e=>errors.push(e.message));
    page.on("dialog", d=>d.accept());
    await page.clock.install({time:new Date("2026-12-18T19:00:00Z")});
    await page.addInitScript(()=>{localStorage.setItem("gmm-sync-token","fictional.signature");});
    await page.route("**/*", async route=>{
      const req=route.request(), u=new URL(req.url()), path=u.pathname;
      if(u.origin==="https://shop.test"){
        const file=resolve(docs,path==="/"? "index.html":path.slice(1));
        return file.startsWith(docs+sep) ? route.fulfill({path:file}).catch(()=>route.abort()) : route.abort();
      }
      const reply=json=>route.fulfill({json,headers:{"access-control-allow-origin":"*"}});
      if(path==="/api/jobs" && req.method()==="GET") return reply({jobs:ledger});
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
    const record=i=>page.evaluate(i=>JSON.parse(localStorage["gold-mobile-mechanic-phone-v1"]).jobs.find(j=>j.id==="GMM-100"+i),i);
    await run({page,l,tap,center,value,record,ledger,writes,events,delayNext});
    assert.deepEqual(errors,[]);
  });
}

flow("estimate — all line types, fields and removals preserve the next card's draft",0,async({page,l,tap,value,record})=>{
  await l("#reminderLabelInput").fill("Leave this unfinished");
  const lines=l("[data-estimate-line]");
  for(const [i,kind] of ["labor","part","fee"].entries()){
    await tap('[data-add-line="'+kind+'"]');
    assert.equal(await lines.count(),i+1);
    assert.equal(await value("#reminderLabelInput"),"Leave this unfinished");
    const inputs=lines.nth(i).locator("input");
    for(const [n,v] of [kind,"2","13.50"].entries()){
      await inputs.nth(n).tap(); await inputs.nth(n).fill(v);
      assert.equal(await inputs.nth(n).inputValue(),v);
    }
    if(i===0)await l("#estimateNotesInput").fill("Keep this draft");
    assert.equal(await value("#estimateNotesInput"),"Keep this draft");
  }
  await page.locator("#estimateNotesInput").tap();
  for(const field of ["#estimateTaxInput","#estimateSuppliesInput","#estimateDepositInput"]){
    await l(field).tap(); await l(field).fill("5"); await l(field).blur();
    assert.equal(await value("#estimateNotesInput"),"Keep this draft");
  }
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
flow("reminders — toggle and remove every row without losing the new one",0,async({l,value,tap,record})=>{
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
flow("customers — every job returns to its card with both back controls",null,async({page,l,tap,center})=>{
  await tap("#boardModeCustomers");
  const rows=l("#customerGrid [data-job-id]");
  assert.equal(await rows.count(),7);
  for(let i=0;i<7;i++){
    const row=rows.nth(i), id=await row.getAttribute("data-job-id");
    const y=await center(row);await row.tap();
    await l("#backButton").waitFor();assert.ok(page.url().endsWith(id));
    if(i%2) await page.goBack(); else await l("#backButton").tap();
    await row.waitFor(); await page.waitForTimeout(400);
    assert.ok(Math.abs((await row.boundingBox()).y-y)<6,id+" board position");
    assert.ok(await row.evaluate(e=>e===document.activeElement),id+" focus");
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
flow("clock — a partially filled time row survives clock in/out, then posts once",0,async({page,l,tap,record,events})=>{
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

flow("inspection — every row stays open and focused including the last rating",0,async({l,tap})=>{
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
