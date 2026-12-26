import type { Page, Locator } from "playwright";
import { appendFileSync } from "node:fs";
import { profile, resume, sleep, setJob, p, type Job } from "../db.ts";
import { ask } from "../llm.ts";
import { extract, setField, SUCCESS, type Field, type Result } from "./form.ts";
import { latestMail, portalPassword, mailLinks, applyByEmail } from "../email.ts";
import type { Prep } from "../tailor.ts";

type Click = { id: string; text: string };
type Snap = { url: string; title: string; text: string; fields: Field[]; clicks: Click[]; root: Locator };

/** Compact description of the page for the model: form controls plus things that can be clicked. */
async function snapshot(page: Page): Promise<Snap> {
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  let frame = page.mainFrame(), max = -1;
  for (const fr of page.frames()) {                       // embedded application forms live in iframes
    const n = await fr.locator("input:visible, textarea:visible, select:visible, button:visible").count().catch(() => 0);
    if (n > max + 3) { max = n; frame = fr; }
  }
  const dlg = frame.locator("dialog[open], [role=dialog]:visible, [aria-modal=true]:visible").last();
  const root = (await dlg.isVisible().catch(() => false)) && (await dlg.locator("button:visible, input:visible").count()) > 1 ? dlg : frame.locator("body");
  const fields = await extract(root).catch(() => [] as Field[]);
  const clicks: Click[] = await root.evaluate((root: Element) => {
    const w = window as any; w.__ja = w.__ja || 0;
    const seen = new Set<string>(), out: { id: string; text: string; hot: boolean }[] = [];
    for (const e of Array.from(root.querySelectorAll('button, a[href], [role=button], [role=link], [role=tab], [role=menuitem], [role=option], input[type=submit], input[type=button], label[for]')) as HTMLElement[]) {
      const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2 || getComputedStyle(e).visibility === "hidden") continue;
      const text = ((e.innerText || (e as any).value || e.getAttribute("aria-label") || e.getAttribute("title") || "").replace(/\s+/g, " ").trim()).slice(0, 70);
      if (!text || seen.has(text) || (e as any).disabled) continue; seen.add(text);
      if (!e.getAttribute("data-ja")) e.setAttribute("data-ja", "c" + ++w.__ja);
      out.push({ id: e.getAttribute("data-ja")!, text, hot: /apply|sign|log ?in|creat|regist|next|continu|submit|upload|resume|cv|accept|agree|start|save|verify|confirm|manual|proceed|review|send|yes|no\b|add/i.test(text) });
    }
    return [...out.filter((o) => o.hot), ...out.filter((o) => !o.hot)].slice(0, 70).map(({ id, text }) => ({ id, text }));
  }).catch(() => []);
  const body = (await frame.locator("body").innerText({ timeout: 5000 }).catch(() => "")).replace(/\s+/g, " ");
  return { url: page.url(), title: await page.title().catch(() => ""), text: body.length > 2400 ? body.slice(0, 1900) + " … " + body.slice(-450) : body, fields, clicks, root };
}

/**
 * Fallback for anything the scripted filler cannot finish: the model looks at the page and decides the next actions
 * (create an account, log in, read the verification email, fill, upload, submit) until the application is confirmed.
 */
export async function agentApply(page: Page, job: Job, prep: Prep | undefined, cv: string, dry: boolean): Promise<Result> {
  const ctx = page.context(), started = Date.now(), history: string[] = []; let mail = "", seenMail = "", lastKey = "", same = 0;
  const P = { ...profile, search: undefined, _note: undefined };
  const BOARD = /linkedin\.com|naukri\.com|wellfound\.com/, pw = portalPassword();
  const trace = (m: string) => { try { appendFileSync(p("data", "agent.log"), `${new Date().toISOString().slice(0, 19)} #${job.id} ${job.company} | ${m.split(pw).join("***")}\n`); } catch {} };
  const confirmedByMail = async () => {                    // many portals confirm only by email
    const m = (await latestMail(started)).split("\n").filter((l) => /thank(s| you) for (applying|completing your application)|application (was |has been )?(received|submitted|sent)|successfully submitted|received your application/i.test(l));
    const co = job.company.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)[0] || "";
    return m.some((l) => co && l.toLowerCase().includes(co));
  };
  let saved = false;
  for (let step = 0; step < 45 && Date.now() - started < 18 * 60_000; step++) {
    const last = ctx.pages().at(-1); if (last && last !== page && !last.isClosed()) page = last;   // follow new tabs
    await sleep(1800);
    const s = await snapshot(page);
    if (!saved && /^https:/.test(s.url) && !BOARD.test(s.url)) { saved = true; if (!job.apply_url || BOARD.test(job.apply_url)) setJob(job.id, { apply_url: s.url }); }   // retries start on the company's site
    let out: any;
    try {
      out = await ask(`You operate a web browser to submit ONE job application for a candidate, with no human available. Decide the next actions on the current page.

GOAL: get the application for "${job.title}" at "${job.company}" submitted and confirmed.${dry ? '\nDRY RUN: do everything EXCEPT the final submit click. When only the final submit remains, answer status "ready".' : ""}

HOW
- If the site needs an account: create one (or log in if it says the account exists) with email ${profile.email} and password ${portalPassword()}. If an account already exists and this password is rejected, do NOT reset its password: answer status "blocked" with reason "existing account, password unknown".
- If it asks for an email verification code or to click a link sent by email: use action {"type":"email"} — the newest emails will be shown to you on the next step. Then type the code, or open an emailed link with {"type":"goto","url":"LINK1"} — use the LINKn name shown in the email, never retype the long URL. "goto" also works for a page of the company's own careers site when clicking cannot get there.
- Prefer "apply manually"/"upload resume"/"autofill with resume" over signing in with LinkedIn/Google/Apple. Dismiss cookie banners. Skip optional steps (job alerts, talent community, surveys).
- Fill every required field truthfully from PROFILE and RESUME. Never claim a skill or experience RESUME does not show. Years with a technology: "1" if in RESUME else "0". Optional demographic questions: decline to answer. Consent/terms checkboxes: accept. Unknown referral: "No".
- For select/radio/checkbox use the EXACT option text. Upload the resume with {"type":"upload","id":"<file field or upload button id>"}.
- Up to 12 actions per step, in order; put a navigation click (Next/Continue/Submit/Sign in) LAST because the page changes after it.
- status "done" only when the page shows a confirmation that the application was received; copy that sentence into "evidence".
- A job board (Naukri, LinkedIn, etc.) showing "Applied" for a job whose real application is on the company's own site does NOT count: the application must be submitted on the company's site. Do not go looking at application-history pages.
- Apply ONLY to this exact role. If the company's site does not list it, answer "blocked" with reason "job closed: not listed on the company site"; never apply to a different role instead.
- On wellfound.com the Apply click can submit at once: the button becomes an "Undo" countdown and then "✓ Applied". "✓ Applied" on the job's own Wellfound page is the confirmation: answer "done" with evidence "✓ Applied". Never click Undo.
- If the company takes applications ONLY by email ("send your resume to ..."), answer status "email" with "to": the address exactly as printed on the page, and "subject": the subject line the page asks for (or ""). If the printed address is visibly misspelt, answer "blocked" instead.
- A Google Form that asks to sign in to Google: answer "blocked" with reason "Google sign-in needed (run npm run login once)".
- status "blocked" if it truly cannot continue without a human: visible CAPTCHA/puzzle, SMS/phone OTP, job closed, or the same step failed repeatedly. Give the reason.

PROFILE ${JSON.stringify(P)}
RESUME ${JSON.stringify({ summary: resume.summary, skills: resume.skills, experience: resume.experience, projects: resume.projects, education: resume.education })}
COMPANY NOTES ${JSON.stringify(prep?.research || {})}

PREVIOUS STEPS (oldest first)
${history.slice(-8).join("\n") || "(none)"}
${mail ? "\nNEWEST EMAILS\n" + mail : ""}

CURRENT PAGE
url: ${s.url}
title: ${s.title}
text: ${s.text}
FIELDS ${JSON.stringify(s.fields.map((f) => ({ id: f.id, label: f.label.slice(0, 140), type: f.type, required: f.required || undefined, value: f.value ? f.value.slice(0, 60) : undefined, options: f.options?.slice(0, 40).map((o) => o.text.slice(0, 60)) })))}
CLICKABLE ${JSON.stringify(s.clicks)}

Answer with ONLY this JSON:
{"thought":"one short sentence","actions":[{"type":"fill","id":"f1","value":"..."},{"type":"click","id":"c3"},{"type":"upload","id":"f9"},{"type":"email"},{"type":"goto","url":"https://..."},{"type":"wait"}],"status":"continue|done|ready|blocked|email","evidence":"","reason":"","to":"","subject":""}`, { timeoutMs: 150_000 });
    } catch (e: any) { history.push(`step ${step}: model error ${e.message.slice(0, 50)}`); if (++same > 2) break; continue; }

    trace(`${step} ${s.url.slice(0, 80)} | f${s.fields.length} c${s.clicks.length} | ${out.thought} | ${JSON.stringify(out.actions || []).slice(0, 400)} | ${out.status} ${out.reason || out.evidence || ""}`);
    if (out.status === "email") {                             // posting that only takes applications by email
      const to = String(out.to || "").toLowerCase().trim(), html = (await page.content().catch(() => "")).toLowerCase();
      if (!to || !(s.text.toLowerCase().includes(to) || html.includes(to))) { history.push(`step ${step}: the address ${to} is not printed on this page; open the page that shows it or report blocked`); continue; }
      if (dry) return { status: "dry_ok", note: `agent: would apply by email to ${to}` };
      if (await applyByEmail(job, prep, cv, to, String(out.subject || ""))) return { status: "applied", note: `agent: applied by email to ${to}` };
      return { status: "needs_manual", note: `agent: email-only application to ${to} could not be sent` };
    }
    if (out.status === "done") {
      const ev = String(out.evidence || "").toLowerCase().trim();
      if (/wellfound\.com\/jobs\//.test(s.url) && /✓\s*Applied/.test(s.text)) return { status: "applied", note: "agent (wellfound shows Applied)" };
      if (SUCCESS.test(s.text) || (ev.length >= 12 && s.text.toLowerCase().includes(ev))) return { status: "applied", note: "agent" };
      if (await confirmedByMail()) return { status: "applied", note: "agent (confirmed by email)" };
      history.push(`step ${step}: you said done but the page does not show that confirmation text; keep going or report blocked`); continue;
    }
    if (out.status === "ready" && dry) return { status: "dry_ok", note: "agent reached final submit" };
    if (out.status === "blocked") return { status: /no longer accepting|job (is |has been )?(closed|removed|expired)|position (is |has been )?(closed|filled)|posting (is |has )?(closed|expired)/i.test(out.reason || "") ? "failed" : "needs_manual", note: "agent: " + String(out.reason || "blocked").slice(0, 120) };

    const acts: any[] = Array.isArray(out.actions) ? out.actions.slice(0, 12) : [], done: string[] = [];
    mail = "";
    for (const a of acts) {
      try {
        const f = s.fields.find((x) => x.id === a.id), c = s.clicks.find((x) => x.id === a.id), el = s.root.locator(`[data-ja="${a.id}"]`).first();
        if (a.type === "fill" && f) { await setField(page, s.root, f, String(a.value ?? "")); done.push(`fill "${f.label.slice(0, 30)}"`); }
        else if (a.type === "upload") {
          if (f && f.type === "file") await el.setInputFiles(cv);
          else { const [fc] = await Promise.all([page.waitForEvent("filechooser", { timeout: 6000 }), el.click()]); await fc.setFiles(cv); }
          await sleep(3000); done.push("upload resume");
        }
        else if (a.type === "click" && (c || f)) {
          if (dry && c && /^(submit( application)?|send application|apply)$/i.test(c.text) && s.fields.length > 2) return { status: "dry_ok", note: "agent reached final submit" };
          await el.click({ timeout: 8000 }).catch(() => el.evaluate((e: any) => e.click())); await sleep(2500); done.push(`click "${(c?.text || f?.label || "").slice(0, 30)}"`);
        }
        else if (a.type === "email") { await sleep(12_000); mail = await latestMail(started - 60_000); seenMail += mail; done.push("read email"); }
        else if (a.type === "goto" && /^LINK\d+$/i.test(String(a.url || "").trim()) && mailLinks[+String(a.url).replace(/\D/g, "") - 1]) { await page.goto(mailLinks[+String(a.url).replace(/\D/g, "") - 1], { waitUntil: "domcontentloaded" }); await sleep(6000); done.push("goto " + a.url); }
        else if (a.type === "goto" && /^https:\/\//.test(a.url || "") && (seenMail.includes(String(a.url).slice(0, 40)) || !BOARD.test(a.url))) { await page.goto(a.url, { waitUntil: "domcontentloaded" }); done.push("goto " + String(a.url).slice(0, 60)); }
        else if (a.type === "wait") { await sleep(5000); done.push("wait"); }
        else done.push(`unknown element ${a.id}`);
      } catch (e: any) { done.push(`FAILED ${a.type} ${a.id}: ${e.message.split("\n")[0].slice(0, 60)}`); }
    }
    history.push(`step ${step} on ${s.url.slice(0, 70)}: ${out.thought || ""} -> ${done.join("; ") || "no actions"}`); trace(`   -> ${done.join("; ")}`);
    const key = s.url + "|" + JSON.stringify(acts).slice(0, 300);
    if (key === lastKey) { if (++same >= 3) return { status: "needs_manual", note: "agent: repeating the same step without progress" }; } else same = 0;
    lastKey = key;
  }
  if (!dry && await confirmedByMail()) return { status: "applied", note: "agent (confirmed by email)" };
  return { status: "needs_manual", note: "agent: ran out of steps/time" };
}
