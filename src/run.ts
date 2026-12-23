import { db, log, profile } from "./db.ts";
import { scoreAll } from "./score.ts";

const [cmd = "daily", ...rest] = process.argv.slice(2);
const flag = (f: string) => rest.includes("--" + f);
const opt = (f: string, d: number) => { const i = rest.indexOf("--" + f); return i >= 0 ? +rest[i + 1] : d; };

async function scrape() {
  const { scrapeAts } = await import("./sources/ats.ts");
  const { scrapeLinkedin } = await import("./sources/linkedin.ts");
  const only = rest.find((r) => !r.startsWith("--"));
  const jobs: Promise<any>[] = [];
  if (!only || only === "ats") jobs.push(scrapeAts().catch((e) => log("ats failed:", e.message)));
  if (!only || only === "linkedin") jobs.push(scrapeLinkedin().catch((e) => log("linkedin failed:", e.message)));
  await Promise.all(jobs);
  if (!only || only === "naukri" || only === "wellfound") {
    const { scrapeLoggedIn } = await import("./sources/browser.ts");
    await scrapeLoggedIn(only).catch((e) => log("browser sources failed:", e.message));
  }
  log("scored:", JSON.stringify(scoreAll()));
}

function status() {
  const by = db.prepare("SELECT status, source, count(*) n FROM jobs GROUP BY 1,2 ORDER BY 1,2").all();
  console.table(by);
  const q = flag("all") ? "status!='skipped'" : "status IN ('applied','needs_manual','failed')";
  const rows = db.prepare(`SELECT j.id, substr(company,1,22) company, substr(title,1,38) title, substr(location,1,16) loc, source, round(score) score, status,
    substr(coalesce(applied_at,''),1,10) applied, (SELECT count(*) FROM emails e WHERE e.job_id=j.id AND kind='cold') mails,
    (SELECT count(*) FROM emails e WHERE e.job_id=j.id AND kind='followup') fups, (SELECT max(replied) FROM emails e WHERE e.job_id=j.id) replied,
    substr(coalesce(reason,''),1,40) note FROM jobs j WHERE ${q} ORDER BY applied_at DESC, score DESC LIMIT ${opt("limit", 80)}`).all();
  console.table(rows);
  const man = db.prepare("SELECT company, title, apply_url, resume_path FROM jobs WHERE status='needs_manual' ORDER BY applied_at DESC LIMIT 30").all() as any[];
  if (man.length) { console.log("\nApply by hand (resume already tailored):"); for (const m of man) console.log(`- ${m.company} — ${m.title}\n  ${m.apply_url}\n  ${m.resume_path || ""}`); }
}

if (cmd === "scrape") await scrape();
else if (cmd === "status") status();
else if (cmd === "login") { const { login } = await import("./browser.ts"); await login(); }
else if (cmd === "followup") { const { followups } = await import("./email.ts"); await followups(flag("dry")); }
else if (cmd === "email") { const { backfill } = await import("./email.ts"); await backfill(); }
else if (cmd === "mark") { db.prepare("UPDATE jobs SET status=?, reason='marked by hand' WHERE id=?").run(rest[1], +rest[0]); status(); }
else if (cmd === "one") {
  const { prepare } = await import("./tailor.ts"); const { applyJob } = await import("./apply/sites.ts");
  const j = db.prepare("SELECT * FROM jobs WHERE id=?").get(+rest[0]) as any;
  const t = j.prep ? JSON.parse(j.prep) : await prepare(j);
  console.log(JSON.stringify(await applyJob(j, t, (db.prepare("SELECT resume_path r FROM jobs WHERE id=?").get(j.id) as any).r, flag("dry"))));
}
else if (cmd === "retry") {            // run the agent over everything that was left for a human
  const { applyJob } = await import("./apply/sites.ts"); const { closeBrowser } = await import("./browser.ts"); const { setJob, now } = await import("./db.ts");
  const only = rest.includes("--only") ? rest[rest.indexOf("--only") + 1].toLowerCase() : "";
  const rows = (db.prepare("SELECT * FROM jobs WHERE status='needs_manual' AND prep IS NOT NULL AND resume_path IS NOT NULL ORDER BY score DESC LIMIT ?").all(opt("limit", 40)) as any[])
    .filter((j) => !only || (j.company + " " + j.source).toLowerCase().includes(only));
  for (const j of rows) {
    const from = (String(j.reason || "").match(/https:\/\/\S+/) || [])[0];
    log(`retry: ${j.company} — ${j.title}`);
    const r = await applyJob(j, JSON.parse(j.prep), j.resume_path, flag("dry"), j.apply_url && !/linkedin\.com|naukri\.com/.test(j.apply_url) ? j.apply_url : from || j.url);
    log(`  -> ${r.status} ${r.note || ""}`);
    if (!flag("dry")) setJob(j.id, { status: r.status === "needs_login" ? "needs_manual" : r.status, reason: r.note || "", ...(r.status === "applied" ? { applied_at: now() } : {}) });
  }
  await closeBrowser(); status();
}
else if (cmd === "daily") {
  const { daily } = await import("./daily.ts");
  if (!flag("no-scrape")) await scrape();
  await daily({ dry: flag("dry"), limit: opt("limit", profile.search.daily_applications) });
  status();
} else console.log("commands: login | scrape [ats|linkedin|naukri|wellfound] | daily [--dry] [--limit N] [--no-scrape] | followup | status [--all] | mark <id> <status>");
process.exit(0);
