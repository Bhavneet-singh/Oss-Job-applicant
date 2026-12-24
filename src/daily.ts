import { db, profile, setJob, now, today, log, type Job } from "./db.ts";
import { pool } from "./llm.ts";
import { prepare, type Prep } from "./tailor.ts";
import { applyJob } from "./apply/sites.ts";
import { outreach, followups, canMail, backfill } from "./email.ts";
import { closeBrowser } from "./browser.ts";

export async function daily(o: { dry: boolean; limit: number }) {
  const blanks = ["notice_period", "expected_ctc_lpa", "current_ctc_lpa"].filter((k) => /FILL_ME/.test(profile[k]));
  if (blanks.length && !o.dry) { log(`STOP: fill ${blanks.join(", ")} in config/profile.json first — forms ask for these and a wrong answer would go out on every application. (npm run dry works without them.)`); return; }
  if (!canMail()) log("note: GMAIL_APP_PASSWORD missing in .env — cold emails and follow-ups are off for this run.");

  const done = (db.prepare("SELECT count(*) n FROM jobs WHERE status='applied' AND substr(applied_at,1,10)=?").get(today()) as any).n;
  const want = Math.max(0, o.limit - done);
  if (!want) return log(`already applied to ${done} today.`);
  // easiest first, at most 3 per company per day
  const per: Record<string, number> = {};
  const skip: string[] = ((profile.search as any).skip_companies || []).map((c: string) => c.toLowerCase());   // companies the user asked to leave alone
  const cands = (db.prepare("SELECT * FROM jobs WHERE status='new' ORDER BY score DESC LIMIT ?").all(want * 4) as unknown as Job[])
    .filter((j) => !skip.some((c) => j.company.toLowerCase().includes(c)))
    .filter((j) => (per[j.company] = (per[j.company] || 0) + 1) <= 3).slice(0, Math.ceil(want * 1.6));
  log(`${cands.length} candidates for ${want} applications${o.dry ? " (DRY RUN: nothing is submitted or emailed)" : ""}`);

  log("tailoring resumes + researching companies…");
  const preps = await pool(cands, 3, async (j) => {
    try { const t = j.prep ? (JSON.parse(j.prep) as Prep) : await prepare(j); log(`  ${t.fit === false ? "skip" : "ready"}: ${j.company} — ${j.title}`); return t; }
    catch (e: any) { log(`  prep failed: ${j.company} — ${e.message.slice(0, 80)}`); return null; }
  });

  const sum = { applied: 0, needs_manual: 0, failed: 0, dry_ok: 0, needs_login: 0, emails: 0 };
  for (let i = 0; i < cands.length && sum.applied + sum.dry_ok < want; i++) {
    const j = cands[i], t = preps[i]; if (!t || t.fit === false) continue;
    const cv = (db.prepare("SELECT resume_path r FROM jobs WHERE id=?").get(j.id) as any).r;
    log(`applying: ${j.company} — ${j.title} [${j.source}]`);
    const r = await applyJob(j, t, cv, o.dry);
    sum[r.status]++; log(`  -> ${r.status}${r.note ? " (" + r.note + ")" : ""}`);
    if (o.dry) { setJob(j.id, { reason: `dry: ${r.status} ${r.note || ""}` }); continue; }
    if (r.status === "needs_login") continue;
    setJob(j.id, { status: r.status, reason: r.note || "", applied_at: now() });
    if (r.status === "applied" || r.status === "needs_manual") sum.emails += await outreach(j, t, cv).catch(() => 0);
  }
  await closeBrowser();
  if (!o.dry) await backfill().catch((e) => log("email backfill failed:", e.message));
  if (!o.dry) await followups().catch((e) => log("follow-ups failed:", e.message));
  log("SUMMARY", JSON.stringify(sum));
}
