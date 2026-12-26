import type { Page } from "playwright";
import { sleep, jitter, log, type Job } from "../db.ts";
import { browser, shot } from "../browser.ts";
import { runForm, answers, best, SUCCESS, lastUrl, type Result } from "./form.ts";
import { agentApply } from "./agent.ts";
import type { Prep } from "../tailor.ts";

const popup = async (page: Page, click: () => Promise<any>) => {
  const [pop] = await Promise.all([page.context().waitForEvent("page", { timeout: 7000 }).catch(() => null), click()]);
  if (pop) await pop.waitForLoadState("domcontentloaded").catch(() => {});
  return pop;
};

async function linkedin(page: Page, job: Job, prep: Prep, cv: string, dry: boolean): Promise<Result> {
  await page.goto(job.url, { waitUntil: "domcontentloaded" }); await sleep(3500);
  if (/\/(login|authwall|signup|uas)/.test(page.url())) return { status: "needs_login" };
  if (/checkpoint/.test(page.url())) return { status: "needs_login", note: "linkedin checkpoint" };
  if (!(await page.context().cookies("https://www.linkedin.com")).some((k) => k.name === "li_at")) return { status: "needs_login" };
  const body = await page.locator("body").innerText().catch(() => "");
  if (/no longer accepting applications/i.test(body)) return { status: "failed", note: "closed" };
  if (/Applied \d+ \w+ ago|Application submitted/i.test(body)) return { status: "applied", note: "already applied" };
  const easy = page.locator("button, a").filter({ hasText: /^\s*Easy Apply\s*$/ }).first();
  if (await easy.isVisible().catch(() => false)) {
    await easy.click(); await sleep(2000);
    const r = await runForm(page, job, prep, cv, { dry, scope: "dialog[open], [role=dialog]" });
    if (r.status !== "applied") {                    // leave no half-open modal behind
      await page.keyboard.press("Escape"); await sleep(1000);
      await page.locator("button").filter({ hasText: /^\s*Discard\s*$/ }).first().click().catch(() => {});
    }
    return r;
  }
  const ext = page.locator("button, a").filter({ hasText: /^\s*Apply\s*$/ }).first();
  if (!(await ext.isVisible().catch(() => false))) return { status: "needs_manual", note: "no apply button" };
  const pop = await popup(page, () => ext.click());
  const target = pop || page; await sleep(2500);
  try { return await runForm(target, job, prep, cv, { dry }); } finally { if (pop) await pop.close().catch(() => {}); }
}

async function naukri(page: Page, job: Job, prep: Prep, cv: string, dry: boolean): Promise<Result> {
  await page.goto(job.url, { waitUntil: "domcontentloaded" }); await sleep(3000);
  const applied = () => page.locator("#already-applied, [class*=already-applied]").first().isVisible().catch(() => false);
  if (await applied()) return { status: "applied", note: "already applied" };
  await page.locator("#apply-button, #company-site-button, #already-applied").first().waitFor({ timeout: 10_000 }).catch(() => {});
  if (await page.locator("#login_Layer, a[title='Jobseeker Login'], #login-apply-button, #reg-apply-button").first().isVisible().catch(() => false)) return { status: "needs_login" };
  const site = page.locator("#company-site-button").first();
  if (await site.isVisible().catch(() => false)) {
    if (dry) return { status: "dry_ok", note: "company-site apply (not opened in dry mode)" };
    const pop = await popup(page, () => site.click()); if (!pop) return { status: "needs_manual", note: "company site did not open" };
    try { return await runForm(pop, job, prep, cv, { dry }); } finally { await pop.close().catch(() => {}); }
  }
  const btn = page.locator("#apply-button, button:has-text('Apply')").first();
  if (!(await btn.isVisible().catch(() => false))) return /login/i.test(page.url()) ? { status: "needs_login" } : { status: "needs_manual", note: "no apply button (expired?)" };
  if (/login to apply|register to apply/i.test(await btn.innerText().catch(() => ""))) return { status: "needs_login" };
  if (dry) return { status: "dry_ok", note: "one-click apply available (not clicked in dry mode)" };
  await btn.click(); await sleep(3000);
  if (/nlogin|login/.test(page.url())) return { status: "needs_login" };
  // recruiter questions arrive one at a time in a chat drawer
  const drawer = page.locator(".chatbot_DrawerContentWrapper, [class*=chatbot_Drawer]").first();
  for (let i = 0; i < 16; i++) {
    const body = await page.locator("body").innerText().catch(() => "");
    if ((await applied()) || SUCCESS.test(body) || /applied to|you have successfully applied/i.test(body)) { await shot(page, `applied-${job.id}-${job.company}`); return { status: "applied" }; }
    if (!(await drawer.isVisible().catch(() => false))) { await sleep(2500); if (i > 2) break; continue; }
    const q = (await drawer.locator(".botMsg, [class*=botMsg]").last().innerText().catch(() => "")).trim();
    const optEls = drawer.locator(".ssrc__radio-btn-container label, .chatbot_Chip, [class*=chipItem], .mcc__multi-check-container label, [class*=multiselectcheckboxes] label");
    const opts = (await optEls.allInnerTexts().catch(() => [] as string[])).map((t, k) => ({ id: String(k), text: t.trim() })).filter((x) => x.text);
    const a = (await answers([{ id: "q", label: q, type: opts.length ? "radio" : "text", options: opts.length ? opts : undefined, required: true, value: "" }], job, prep)).q || "";
    if (opts.length) { const b = best(a, opts) || opts[0]; await optEls.nth(+b.id).click().catch(() => {}); }
    else { const inp = drawer.locator('[contenteditable="true"], textarea, input[type=text]').last(); await inp.click().catch(() => {}); await page.keyboard.type(a || "NA", { delay: 20 }); }
    await sleep(600);
    await drawer.locator(".sendMsg, [class*=sendMsg], button:has-text('Save')").last().click().catch(() => page.keyboard.press("Enter"));
    await sleep(2200);
  }
  if (await applied()) return { status: "applied" };
  await shot(page, `naukri-unsure-${job.id}`); return { status: "needs_manual", note: "could not confirm naukri application" };
}

async function wellfound(page: Page, job: Job, prep: Prep, cv: string, dry: boolean): Promise<Result> {
  await page.goto(job.url, { waitUntil: "domcontentloaded" }); await sleep(4000);
  if (/\/login/.test(page.url())) return { status: "needs_login" };
  await page.locator("#WidgetDismissButton, button:has-text('Dismiss')").first().click({ timeout: 2000 }).catch(() => {});   // "we read your resume" banner
  const body = await page.locator("body").innerText().catch(() => "");
  if (/\bApplied\b\s*$/m.test(body) && !(await page.locator("button:has-text('Apply')").first().isVisible().catch(() => false))) return { status: "applied", note: "already applied" };
  const btn = page.locator("button, a").filter({ hasText: /^\s*Apply( now)?\s*$/i }).first();
  if (!(await btn.isVisible().catch(() => false))) return { status: "needs_manual", note: "no apply button" };
  if (dry) return { status: "dry_ok", note: "apply button found (not clicked: the click can submit at once)" };
  await btn.click(); await sleep(3000);
  const after = await page.locator("body").innerText().catch(() => "");
  if (/does(n't| not) (support|accept)|relocation|not accepting applicants from/i.test(after) && /location/i.test(after) && !(await page.locator("[role=dialog] textarea, dialog[open] textarea").first().isVisible().catch(() => false)))
    return { status: "failed", note: "wellfound: the job does not accept applicants from the candidate's location" };
  // many Wellfound jobs submit on the click itself: the button turns into an "Undo" countdown, then "✓ Applied"
  if (!(await page.locator("dialog[open], [role=dialog]").first().isVisible().catch(() => false)) && /^\s*(Undo\b.*|✓?\s*Applied)\s*$/m.test(after))
    return { status: "applied", note: "wellfound one-click apply" };
  return runForm(page, job, prep, cv, { dry, scope: "dialog[open], [role=dialog]" });
}

const blocked = new Set<string>();
export async function applyJob(job: Job, prep: Prep, cv: string, dry: boolean, agentFrom?: string): Promise<Result> {
  if (blocked.has(job.source)) return { status: "needs_login", note: "skipped: not logged in" };
  const ctx = await browser(); const page = await ctx.newPage();
  try {
    let r: Result; lastUrl.v = "";
    if (agentFrom) r = { status: "needs_manual", note: "retry" };
    else if (job.source === "linkedin") r = await linkedin(page, job, prep, cv, dry);
    else if (job.source === "naukri") r = await naukri(page, job, prep, cv, dry);
    else if (job.source === "wellfound") r = await wellfound(page, job, prep, cv, dry);
    else { await page.goto(job.apply_url || job.url, { waitUntil: "domcontentloaded" }); await sleep(2500); r = await runForm(page, job, prep, cv, { dry }); }
    // anything the scripted path could not finish goes to the model-driven agent instead of a human
    if (r.status === "needs_manual" && !/checkpoint/i.test(r.note || "")) {
      const start = agentFrom || (job.source === "wellfound" ? job.url : lastUrl.v || job.apply_url || job.url);
      log(`  scripted path stopped (${(r.note || "").slice(0, 60)}); agent taking over at ${start.slice(0, 70)}`);
      for (const pg of ctx.pages()) if (pg !== page && pg !== ctx.pages()[0]) await pg.close().catch(() => {});
      await page.goto(start, { waitUntil: "domcontentloaded" }).catch(() => {});
      r = await agentApply(page, job, prep, cv, dry);
    }
    if (r.status === "needs_login") { blocked.add(job.source); log(`!! not logged in to ${job.source} — run: npm run login. Skipping ${job.source} for this run.`); }
    return r;
  } catch (e: any) {
    await shot(page, `error-${job.id}`); return { status: "failed", note: e.message.split("\n")[0].slice(0, 140) };
  } finally { for (const pg of ctx.pages()) if (pg !== ctx.pages()[0]) await pg.close().catch(() => {}); await jitter(3000, 9000); }
}
