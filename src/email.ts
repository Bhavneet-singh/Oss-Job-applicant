import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { db, profile, resume, now, today, jitter, log, p as rootPath, type Job } from "./db.ts";
import type { Prep } from "./tailor.ts";
import { ask } from "./llm.ts";

const page = async (u: string) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(12_000), headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/131 Safari/537.36" } }); return r.ok ? (await r.text()).toLowerCase() : ""; } catch { return ""; } };
/** Web search for published HR / careers / recruiter addresses. Each one is kept only if it really appears on the page it was cited from. Cached per company. */
async function searchContacts(company: string, domain: string): Promise<string[]> {
  const key = "contacts:" + company;
  const hit = db.prepare("SELECT data FROM research WHERE company=?").get(key) as any;
  if (hit) return JSON.parse(hit.data);
  let ok: string[] = [];
  try {
    const r = await ask<{ contacts: { email: string; source: string }[] }>(`Find publicly published email addresses for applying to or contacting hiring at "${company}"${domain ? ` (website ${domain})` : ""} in India: careers@/hr@/jobs@/talent@ style addresses, or named recruiters / HR / founders who posted their email for job applications. Use at most 4 web searches. Only report an address you actually saw written on a page, with that page's URL. Do not guess or construct addresses from patterns.
Answer with ONLY this JSON: {"contacts":[{"email":"...","source":"https://page-where-it-appears"}]}`, { web: true, timeoutMs: 150_000 });
    for (const c of (r.contacts || []).slice(0, 6)) {
      const e = String(c.email || "").toLowerCase().trim();
      if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) || JUNK.test(e)) continue;
      if ((await page(String(c.source))).includes(e)) ok.push(e);           // verified on the cited page
    }
  } catch (e: any) { log("  contact search failed:", company, e.message.slice(0, 60)); }
  db.prepare("INSERT OR REPLACE INTO research VALUES(?,?,?)").run(key, JSON.stringify(ok), now());
  return ok;
}

const USER = process.env.GMAIL_USER, PASS = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s/g, "");
export const canMail = () => !!(USER && PASS);
const tx = () => nodemailer.createTransport({ service: "gmail", auth: { user: USER, pass: PASS } });
const EMAIL = /[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const JUNK = /(^(name|first\.?name|firstname\.?lastname|first\.last|your\.?(name|email)?|you|email|e-?mail|user(name)?|someone|john\.?doe|jane\.?doe|test|abc|xyz|xxx+)@|bug|report|care@|wecare|event|feedback|customer|service|enquir|inquir|investor|partner|marketing|grievance|complian|dpo@|ethics|vendor|procure|finance|payroll|newsletter|subscribe|no-?reply|donotreply|support|help|sales|privacy|legal|press|media|abuse|security|billing|accounts?@|admin|webmaster|example\.|sentry|wixpress|\.(png|jpe?g|gif|svg|webp)$|u003e|@2x)/i;
const HIRING = /(hr|career|job|talent|recruit|people|hiring|join|work|team|founder|hello|contact)/i;

/** Only addresses that are actually published: in the JD, or on the company's own site. Never guessed. */
export async function findContacts(job: Job, prep: Prep): Promise<string[]> {
  const found = new Set<string>((job.description.match(EMAIL) || []).map((e) => e.toLowerCase()));
  const domain = String(prep.research?.domain || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  if (domain && domain.includes(".") && domain !== "null") {
    await Promise.all(["", "/careers", "/jobs", "/contact", "/contact-us", "/about", "/about-us", "/team"].map(async (path) => {
      try {
        const txt = (await page(`https://${domain}${path}`)) || (await page(`https://www.${domain}${path}`));
        for (const e of txt.match(EMAIL) || []) if (e.endsWith(domain)) found.add(e);
      } catch {}
    }));
  }
  if (![...found].some((e) => !JUNK.test(e))) for (const e of await searchContacts(job.company, domain)) found.add(e);
  return [...found].filter((e) => !JUNK.test(e) && e !== USER)
    .filter((e) => !db.prepare("SELECT 1 FROM emails WHERE to_addr=? AND kind='cold'").get(e))
    .sort((a, b) => +HIRING.test(b.split("@")[0]) - +HIRING.test(a.split("@")[0])).slice(0, 2);
}
const greet = (addr: string) => { const l = addr.split("@")[0].split(/[._-]/)[0]; return /^[a-z]{3,}$/.test(l) && !HIRING.test(l) && !/^(info|mail|office|india)$/.test(l) ? l[0].toUpperCase() + l.slice(1) : "team"; };
const sentToday = () => (db.prepare("SELECT count(*) n FROM emails WHERE kind='cold' AND substr(sent_at,1,10)=?").get(today()) as any).n;

/** Companies the user asked to leave alone (profile.search.skip_companies): no applications, cold emails or follow-ups. */
export const paused = (company: string) => ((profile.search as any).skip_companies || []).some((c: string) => company.toLowerCase().includes(c.toLowerCase()));

export async function outreach(job: Job, prep: Prep, cv: string): Promise<number> {
  if (!canMail() || !prep.email?.body || paused(job.company)) return 0;
  let n = 0;
  for (const to of await findContacts(job, prep)) {
    if (sentToday() >= profile.search.daily_cold_emails) break;
    const body = prep.email.body.replace(/\{\{name\}\}/g, greet(to));
    try {
      const r = await tx().sendMail({ from: `${resume.name} <${USER}>`, to, subject: prep.email.subject, text: body, attachments: [{ filename: "Bhavneet_Singh_Resume.pdf", path: cv }] });
      db.prepare("INSERT INTO emails(job_id,to_addr,kind,subject,body,message_id,sent_at) VALUES(?,?,?,?,?,?,?)").run(job.id, to, "cold", prep.email.subject, body, r.messageId, now());
      log(`  emailed ${to}`); n++; await jitter(20_000, 60_000);
    } catch (e: any) { log("  email failed:", e.message.slice(0, 100)); }
  }
  return n;
}

/** A posting that says "mail your resume to ...": the application goes to that published address, resume attached. */
export async function applyByEmail(job: Job, prep: Prep, cv: string, to: string, subject = ""): Promise<boolean> {
  if (!canMail() || paused(job.company) || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(to) || JUNK.test(to)) return false;
  if (db.prepare("SELECT 1 FROM emails WHERE job_id=? AND to_addr=?").get(job.id, to)) return true;      // the cold email already went there with the resume
  const subj = subject || `Application for ${job.title} - ${resume.name}`;
  const body = (prep?.email?.body || `Hello,\n\nPlease find my resume attached for the ${job.title} role.\n\nRegards,\n${resume.name}`).replace(/\{\{name\}\}/g, greet(to));
  try {
    const r = await tx().sendMail({ from: `${resume.name} <${USER}>`, to, subject: subj, text: body, attachments: [{ filename: "Bhavneet_Singh_Resume.pdf", path: cv }] });
    db.prepare("INSERT INTO emails(job_id,to_addr,kind,subject,body,message_id,sent_at) VALUES(?,?,?,?,?,?,?)").run(job.id, to, "application", subj, body, r.messageId, now());
    log(`  application emailed to ${to}`); return true;
  } catch (e: any) { log("  application email failed:", e.message.slice(0, 100)); return false; }
}

/** One recorded email with the resume attached (referral requests and other one-off sends). */
export async function sendOne(jobId: number, to: string, kind: string, subject: string, body: string, cv: string): Promise<boolean> {
  if (!canMail() || JUNK.test(to) || sentToday() >= profile.search.daily_cold_emails || db.prepare("SELECT 1 FROM emails WHERE to_addr=?").get(to)) return false;
  const r = await tx().sendMail({ from: `${resume.name} <${USER}>`, to, subject, text: body, attachments: [{ filename: "Bhavneet_Singh_Resume.pdf", path: cv }] });
  db.prepare("INSERT INTO emails(job_id,to_addr,kind,subject,body,message_id,sent_at) VALUES(?,?,?,?,?,?,?)").run(jobId, to, kind, subject, body, r.messageId, now());
  log(`  ${kind} emailed ${to}`); return true;
}

async function markReplies() {
  const c = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: USER!, pass: PASS }, logger: false });
  await c.connect(); const lock = await c.getMailboxLock("INBOX");
  try {
    for (const e of db.prepare("SELECT DISTINCT to_addr, min(sent_at) s FROM emails WHERE replied=0 GROUP BY to_addr").all() as any[]) {
      const hits = await c.search({ from: e.to_addr, since: new Date(e.s) });
      if (hits && hits.length) db.prepare("UPDATE emails SET replied=1 WHERE to_addr=?").run(e.to_addr);
    }
  } finally { lock.release(); await c.logout().catch(() => {}); }
}

/** One status-check email per contact, 7+ days after the cold email, unless they already replied. */
export async function followups(dry = false) {
  const stale = db.prepare(`SELECT company,title,url,substr(applied_at,1,10) d FROM jobs j WHERE status='applied' AND applied_at < datetime('now','-7 days')
    AND NOT EXISTS(SELECT 1 FROM emails e WHERE e.job_id=j.id)`).all() as any[];
  if (stale.length) { console.log("\nApplied 7+ days ago with no email contact — check these on the portal:"); for (const s of stale) console.log(`- ${s.d} ${s.company} — ${s.title}  ${s.url}`); }
  if (!canMail()) return log("follow-ups skipped: GMAIL_APP_PASSWORD not set in .env");
  await markReplies().catch((e) => log("reply check failed:", e.message.slice(0, 80)));
  const due = (db.prepare(`SELECT e.*, j.title, j.company, j.resume_path FROM emails e JOIN jobs j ON j.id=e.job_id
    WHERE e.kind='cold' AND e.replied=0 AND e.sent_at < datetime('now','-7 days')
    AND NOT EXISTS(SELECT 1 FROM emails f WHERE f.job_id=e.job_id AND f.to_addr=e.to_addr AND f.kind='followup')`).all() as any[]).filter((d) => !paused(d.company));
  log(`follow-ups due: ${due.length}`);
  for (const d of due) {
    const body = `Hi ${greet(d.to_addr)},\n\nFollowing up on my application for the ${d.title} role at ${d.company}, sent on ${d.sent_at.slice(0, 10)}. I'm still very interested and would appreciate knowing where it stands, or who the right person to speak with is.\n\nMy resume is attached again for convenience.\n\nThanks,\n${resume.name}\n${resume.phone}`;
    if (dry) { console.log(`[dry] would follow up with ${d.to_addr} about ${d.company}`); continue; }
    try {
      const r = await tx().sendMail({ from: `${resume.name} <${USER}>`, to: d.to_addr, subject: "Re: " + d.subject, text: body, inReplyTo: d.message_id, references: d.message_id,
        attachments: d.resume_path ? [{ filename: "Bhavneet_Singh_Resume.pdf", path: d.resume_path }] : [] });
      db.prepare("INSERT INTO emails(job_id,to_addr,kind,subject,body,message_id,sent_at) VALUES(?,?,?,?,?,?,?)").run(d.job_id, d.to_addr, "followup", "Re: " + d.subject, body, r.messageId, now());
      log(`  followed up with ${d.to_addr}`); await jitter(20_000, 50_000);
    } catch (e: any) { log("  follow-up failed:", e.message.slice(0, 100)); }
  }
}

/** Cold-emails every applied / needs-manual job that has not been emailed yet (used when email was off during the run). */
export async function backfill() {
  if (!canMail()) return log("emails skipped: Gmail login not configured in .env");
  try { await tx().verify(); } catch (e: any) { return log("emails skipped: Gmail rejected the login —", e.message.slice(0, 80)); }
  const rows = db.prepare(`SELECT * FROM jobs j WHERE status IN ('applied','needs_manual') AND prep IS NOT NULL AND resume_path IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM emails e WHERE e.job_id=j.id) ORDER BY applied_at`).all() as unknown as Job[];
  let n = 0;
  for (const j of rows) { if (sentToday() >= profile.search.daily_cold_emails) break; n += await outreach(j, JSON.parse(j.prep), j.resume_path).catch(() => 0); }
  log(`cold emails sent: ${n} (jobs checked: ${rows.length}; only published addresses are used)`);
}

/** One password for accounts the tool creates on company career portals. Generated once and kept in .env. */
export function portalPassword(): string {
  if (!process.env.PORTAL_PASSWORD) {
    process.env.PORTAL_PASSWORD = "Jb!" + randomBytes(9).toString("base64url") + "7a";
    appendFileSync(rootPath(".env"), `\n# password used for accounts created on company career portals\nPORTAL_PASSWORD=${process.env.PORTAL_PASSWORD}\n`);
  }
  return process.env.PORTAL_PASSWORD;
}

/** Newest inbox emails since a moment in time (verification codes and links for portal sign-ups). */
/** Full URLs of links offered to the agent as LINK1, LINK2…: long one-time links get mangled when a model retypes them. */
export const mailLinks: string[] = [];
export async function latestMail(sinceMs: number): Promise<string> {
  if (!canMail()) return "(cannot read email: Gmail app password not configured)";
  const c = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: USER!, pass: PASS }, logger: false });
  const out: string[] = [];
  try {
    await c.connect(); const lock = await c.getMailboxLock("INBOX");
    try {
      const ids = ((await c.search({ since: new Date(sinceMs - 864e5) })) || []).slice(-8);
      for await (const m of c.fetch(ids, { source: true, internalDate: true })) {
        if (+new Date(m.internalDate as any) < sinceMs) continue;
        const mp = await simpleParser(m.source as Buffer);
        const links = [...String(mp.html || "").matchAll(/href="(https:[^"]+)"/g)].map((x) => x[1].replace(/&amp;/g, "&")).filter((u) => /verif|confirm|activat|token|code|valid|auth|reset|signup|register|sign-?in|login|magic|action/i.test(u)).slice(0, 3)
          .map((u) => { mailLinks.push(u); return `LINK${mailLinks.length} = ${u.slice(0, 160)}${u.length > 160 ? "…" : ""}`; });
        out.push(`from: ${mp.from?.text} | subject: ${mp.subject} | body: ${(mp.text || String(mp.html || "").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")).replace(/\s+/g, " ").trim().slice(0, 700)}${links.length ? " | links: " + links.join(" , ") : ""}`);
      }
    } finally { lock.release(); }
  } catch (e: any) { return "(email read failed: " + e.message.slice(0, 60) + ")"; }
  finally { await c.logout().catch(() => {}); }
  return out.slice(-4).join("\n") || "(no new email yet — use the email action again in a moment)";
}
