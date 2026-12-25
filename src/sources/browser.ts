import { addJob, db, profile, setJob, jitter, log, strip } from "../db.ts";
import { browser } from "../browser.ts";
import { titleOk } from "../score.ts";

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

async function naukri() {
  const c = await browser(); const page = await c.newPage(); let added = 0;
  const S = profile.search;
  for (const city of S.cities) for (const role of S.roles) for (const exp of [0, 1, 2]) for (const pg of [1, 2]) {
    const u = `https://www.naukri.com/${slug(role)}-jobs-in-${slug(city === "Bengaluru" ? "bangalore" : city)}${pg > 1 ? "-" + pg : ""}?experience=${exp}&jobAge=${(S as any).naukri_job_age_days || 7}`;
    try {
      await page.goto(u, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".srp-jobtuple-wrapper, [class*=jobTuple]", { timeout: 12_000 });
    } catch { log("naukri: no results/blocked for", role, city); continue; }
    const cards = await page.$$eval(".srp-jobtuple-wrapper, [class*=jobTupleWrapper]", (els) => els.map((e) => {
      const t = (s: string) => (e.querySelector(s) as HTMLElement)?.innerText?.trim() || "";
      const a = e.querySelector("a.title, a[class*=title]") as HTMLAnchorElement;
      return { id: e.getAttribute("data-job-id") || "", title: a?.innerText?.trim() || "", url: a?.href || "", company: t("a.comp-name, [class*=comp-name]"),
        exp: t(".expwdth, [class*=exp-wrap]"), loc: t(".locWdth, [class*=loc-wrap]"), snip: t(".job-desc, [class*=job-desc]"), when: t(".job-post-day, [class*=job-post-day]") };
    }));
    for (const k of cards) {
      if (!k.url || !titleOk(k.title)) continue;
      const days = /just now|today|few hours/i.test(k.when) ? 0 : +(k.when.match(/\d+/) || [3])[0];
      if (addJob({ source: "naukri", ext_id: k.id || k.url.split("?")[0].split("-").pop()!, title: k.title, company: k.company, location: k.loc, url: k.url.split("?")[0],
        description: `Experience required: ${k.exp.replace(/yrs?/i, "years")} of experience.\n${k.snip}`, posted_at: new Date(Date.now() - days * 864e5).toISOString() })) added++;
    }
    await jitter(1500, 3500);
  }
  // full descriptions for the ones that survived title filter
  const need = db.prepare("SELECT id,url,description FROM jobs WHERE source='naukri' AND status='new' AND length(description)<600 LIMIT 120").all() as any[];
  for (const j of need) {
    try {
      await page.goto(j.url, { waitUntil: "domcontentloaded" });
      const d = await page.locator("[class*=dang-inner-html], .job-desc, [class*=JDC__dang]").first().innerText({ timeout: 8000 });
      const stats = await page.locator("[class*=jhc__stat]").allInnerTexts().catch(() => [] as string[]);
      const ap = +(stats.join(" ").match(/Applicants:?\s*([\d,]+)/i)?.[1] || "").replace(/,/g, "");
      setJob(j.id, { description: j.description.split("\n")[0] + "\n" + strip(d), applicants: ap || null });
    } catch {}
    await jitter(1200, 2500);
  }
  await page.close(); log(`naukri: ${added} new jobs, ${need.length} descriptions`);
}

async function wellfound() {
  const c = await browser(); const page = await c.newPage(); let added = 0;
  for (const city of profile.search.cities) for (const role of ["backend-engineer", "full-stack-engineer", "software-engineer"]) {
    try {
      await page.goto(`https://wellfound.com/role/l/${role}/${slug(city === "Bengaluru" ? "bangalore" : city)}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('a[href*="/jobs/"]', { timeout: 12_000 });
    } catch { log("wellfound: blocked or empty for", role, city); continue; }
    const cards = await page.$$eval('a[href*="/jobs/"]', (as) => as.map((a) => {
      const box = a.closest("div[class*=mb-6], div[data-test*=StartupResult], li, section") as HTMLElement | null;
      return { url: (a as HTMLAnchorElement).href, title: (a as HTMLElement).innerText.trim(), company: (box?.querySelector("h2, a[href*='/company/']") as HTMLElement)?.innerText?.trim() || "" };
    }));
    for (const k of cards) {
      const id = (k.url.match(/\/jobs\/(\d+)/) || [])[1];
      if (!id || !titleOk(k.title) || !k.company) continue;   // without the company name the job cannot be researched or found again
      if (addJob({ source: "wellfound", ext_id: id, title: k.title, company: k.company, location: city + ", India", url: k.url.split("?")[0], posted_at: new Date().toISOString() })) added++;
    }
    await jitter(2000, 4000);
  }
  const need = db.prepare("SELECT id,url FROM jobs WHERE source='wellfound' AND status='new' AND (description IS NULL OR description='') LIMIT 60").all() as any[];
  for (const j of need) {
    try { await page.goto(j.url, { waitUntil: "domcontentloaded" }); setJob(j.id, { description: (await page.locator("main").innerText({ timeout: 8000 })).slice(0, 8000) }); } catch {}
    await jitter(1500, 3000);
  }
  await page.close(); log(`wellfound: ${added} new jobs`);
}

export async function scrapeLoggedIn(only?: string) {
  if (!only || only === "naukri") await naukri().catch((e) => log("naukri failed:", e.message));
  if (!only || only === "wellfound") await wellfound().catch((e) => log("wellfound failed:", e.message));
}
