import type { Page, Locator, Frame } from "playwright";
import { db, profile, resume, norm, sleep, log, type Job } from "../db.ts";
import { ask } from "../llm.ts";
import { shot } from "../browser.ts";
import type { Prep } from "../tailor.ts";

export type Field = { id: string; label: string; type: string; options?: { id: string; text: string }[]; required: boolean; value: string };
export type Result = { status: "applied" | "needs_manual" | "dry_ok" | "failed" | "needs_login"; note?: string };

export const lastUrl = { v: "" };   // where the scripted filler stopped, so the agent can take over from there
export const SUCCESS = /(application (has been |was |is )?(successfully )?(submitted|sent|received)|thank(s| you) for (applying|your application|your interest|submitting)|successfully applied|applied successfully|you('ve| have) (already |successfully )?applied|we('ve| have) received your application|your application (has been|was) sent)/i;
const CAPTCHA = /(verify you are human|i'm not a robot|security (code|check)|verification code|enter the code|complete the captcha|unusual activity)/i;

/** Reads every form control under root and tags it with data-ja so it can be addressed later. */
export async function extract(root: Locator): Promise<Field[]> {
  return root.evaluate((root: Element) => {
    const w = window as any; w.__ja = w.__ja || 0;
    const txt = (e: any) => ((e && (e.innerText || e.textContent)) || "").replace(/\s+/g, " ").trim();
    const vis = (e: Element) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none"; };
    const tag = (e: Element) => { if (!e.getAttribute("data-ja")) e.setAttribute("data-ja", "f" + ++w.__ja); return e.getAttribute("data-ja")!; };
    const own = (e: any) => {
      let l = e.labels && e.labels[0] ? txt(e.labels[0]) : "";
      if (!l && e.getAttribute("aria-labelledby")) l = e.getAttribute("aria-labelledby").split(" ").map((i: string) => txt(document.getElementById(i))).join(" ");
      if (!l) l = e.getAttribute("aria-label") || "";
      return l;
    };
    const around = (e: Element) => {
      const f = e.closest("fieldset"); if (f && f.querySelector("legend")) return txt(f.querySelector("legend"));
      let c = e.parentElement;
      for (let i = 0; i < 5 && c; i++, c = c.parentElement) { const t = txt(c); if (t && t.length > 2 && t.length < 320) return t; }
      return "";
    };
    const req = (e: any, label: string) => !!(e.required || e.getAttribute("aria-required") === "true" || /\*\s*$|\(required\)|\brequired\b/i.test(label));
    const out: any[] = [], groups: Record<string, any> = {};
    for (const e of Array.from(root.querySelectorAll('input,select,textarea,[contenteditable="true"]')) as any[]) {
      const t = (e.tagName === "INPUT" ? e.type || "text" : e.tagName === "SELECT" ? "select" : e.tagName === "TEXTAREA" ? "textarea" : "editable").toLowerCase();
      if (["hidden", "submit", "button", "image", "reset"].includes(t) || e.disabled) continue;
      if (t === "file") { out.push({ id: tag(e), label: (own(e) || around(e) || "file").slice(0, 300), type: "file", required: false, value: "" }); continue; }
      if (t === "radio" || t === "checkbox") {
        const holder = e.closest("label") || e.parentElement; if (!holder || !(vis(e) || vis(holder))) continue;
        const box = e.closest('fieldset,[role=radiogroup],[role=group]') || e.parentElement?.parentElement?.parentElement || e.parentElement;
        const key = t + ":" + (e.name || tag(box));
        const g = (groups[key] ||= { id: "g" + tag(e), type: t, options: [], required: false, value: "", box });
        const forL = e.id ? root.querySelector(`label[for="${CSS.escape(e.id)}"]`) : null;
        const text = txt(forL) || txt(e.closest("label")) || txt(e.nextElementSibling) || txt(e.parentElement?.nextElementSibling) || own(e) || txt(holder);
        const q = own(e); if (q && q !== text) g.question = q;      // some sites (LinkedIn) put the question on each input and the option text beside it
        g.options.push({ id: tag(e), text: text.slice(0, 160) });
        if (e.checked) g.value = text; if (e.required || e.getAttribute("aria-required") === "true") g.required = true;
        continue;
      }
      if (!vis(e) || e.readOnly && !e.getAttribute("role")) continue;
      if (e.getAttribute("aria-hidden") === "true" || (e.getAttribute("tabindex") === "-1" && e.getAttribute("role") !== "combobox")) continue;
      const combo = e.getAttribute("role") === "combobox" || e.getAttribute("aria-autocomplete") || e.getAttribute("aria-haspopup") === "listbox";
      const label = (own(e) || around(e) || e.placeholder || e.name || "").slice(0, 300);
      const f: any = { id: tag(e), label, type: combo ? "combobox" : t, required: req(e, label), value: t === "editable" ? txt(e) : e.value || "" };
      if (t === "select") {
        f.options = Array.from(e.options).map((o: any) => ({ id: o.value, text: txt(o) })).filter((o: any) => o.text);
        const sel = e.options[e.selectedIndex]; f.value = sel && sel.value && !/^(select|choose|please|--)/i.test(txt(sel)) ? txt(sel) : "";
      }
      if (combo) { const holder = e.closest('[class*="select"],[class*="Select"]'); const sv = holder && holder.querySelector('[class*="single-value"],[class*="singleValue"]'); if (sv) f.value = txt(sv); }
      out.push(f);
    }
    // dropdowns built from divs (Google Forms): a [role=listbox] holding [role=option] children
    for (const e of Array.from(root.querySelectorAll('div[role=listbox]')) as any[]) {
      if (!vis(e)) continue;
      const seen = new Set<string>(), options: any[] = [];
      for (const o of Array.from(e.querySelectorAll("[role=option]")) as any[]) { const v = o.getAttribute("data-value") || ""; if (v && !seen.has(v)) { seen.add(v); options.push({ id: v, text: v.slice(0, 160) }); } }
      if (!options.length) continue;
      const item = e.closest("[role=listitem]"), head = item && item.querySelector("[role=heading]");
      const label = (txt(head) || own(e) || "").slice(0, 300), sel = e.querySelector('[role=option][aria-selected="true"]');
      out.push({ id: tag(e), label, type: "listbox", required: e.getAttribute("aria-required") === "true" || /\*\s*$/.test(label), value: (sel && sel.getAttribute("data-value")) || "", options });
    }
    for (const g of Object.values(groups) as any[]) {
      let label = (g.box.querySelector && txt(g.box.querySelector("legend"))) || own(g.box) || g.question || "";
      if (!label) { let t = txt(g.box); for (const o of g.options) t = t.replace(o.text, ""); label = t.trim() || around(g.box); }
      if (g.type === "checkbox" && g.options.length === 1 && label.length < 3) label = g.options[0].text;
      out.push({ id: g.id, label: label.slice(0, 300), type: g.type, options: g.options, required: g.required || /\*/.test(label), value: g.value });
    }
    return out;
  });
}

// ---------- answers ----------
const P = profile; const unknown = (v: any) => !v || /FILL_ME/.test(String(v));
const RULES: [RegExp, () => string][] = [
  [/first name|given name/, () => P.first_name], [/last name|surname|family name/, () => P.last_name],
  [/(full|legal|your|candidate)?\s*name\b(?!.*(company|employer|college|school|university))/, () => `${P.first_name} ${P.last_name}`],
  [/e-?mail/, () => P.email], [/country code/, () => `India (${P.phone_country_code})`], [/phone|mobile|contact (number|no)|whatsapp/, () => P.phone],
  [/linkedin/, () => P.linkedin], [/github/, () => P.github], [/leetcode/, () => P.leetcode], [/portfolio|website|personal (site|url)|other (link|url)/, () => P.portfolio],
  [/current (company|employer|organi[sz]ation)|present employer/, () => P.current_company], [/current (title|designation|role|position)/, () => P.current_title],
  [/notice.*(days|number|weeks|months)/, () => (/immediate/i.test(P.notice_period) ? "0" : (String(P.notice_period).match(/\d+/) || [""])[0])],
  [/notice/, () => P.notice_period], [/current (ctc|salary|compensation)|ctc \(current|present ctc/, () => P.current_ctc_lpa],
  [/expected (ctc|salary|compensation)|salary expectation|compensation expectation|ctc \(expected/, () => P.expected_ctc_lpa],
  [/^country\b|country of residence/, () => P.country],
  [/(current|present)? ?(city|location)\b|where are you (based|located)|residence/, () => `${P.current_city}, ${P.current_state}, ${P.country}`],
  [/college|university|school|institut/, () => P.college], [/degree|qualification/, () => P.highest_degree],
  [/graduat\w* year|year of (graduation|passing)|passing year/, () => P.graduation_year], [/\b(10th|x(th)?|ssc|class 10|matric\w*|high school)\b.*(percent|marks|score|%)/, () => P.tenth_percentage || ""], [/\b(12th|xii(th)?|hsc|class 12|intermediate|senior secondary)\b.*(percent|marks|score|%)/, () => P.twelfth_percentage || ""], [/cgpa|gpa|percentage/, () => P.cgpa_or_percentage],
  [/postal|pin ?code|zip/, () => P.postal_code || ""], [/address( line)? ?2|street address 2|locality/, () => P.address_line_2 || ""],
  [/address( line)? ?1|street address|^address\b|permanent address|current address|mailing address/, () => P.address_line_1 || ""],
  [/date of birth|\bdob\b/, () => P.date_of_birth], [/gender/, () => P.gender], [/how did you (hear|find)|source of/, () => P.how_did_you_hear],
  [/total.*experience|years of (work |professional |relevant )?experience|overall experience|experience \(?in years/, () => P.total_experience_years],
];
function rule(f: Field): string | null {
  const l = norm(f.label).slice(0, 90);
  if (f.type === "textarea" || f.type === "checkbox") return null;
  for (const [re, v] of RULES) if (re.test(l)) { const x = v(); return unknown(x) ? null : String(x); }
  return null;
}
export function best(ans: string, opts: { id: string; text: string }[]) {
  const a = norm(ans); if (!a) return null;
  return opts.find((o) => norm(o.text) === a) || opts.find((o) => norm(o.text).startsWith(a) || a.startsWith(norm(o.text)) && norm(o.text).length > 2)
    || opts.find((o) => norm(o.text).includes(a) || (a.includes(norm(o.text)) && norm(o.text).length > 3)) || null;
}

export async function answers(fields: Field[], job: Job, prep?: Prep, forced = new Set<string>()): Promise<Record<string, string>> {
  const res: Record<string, string> = {}, askFor: Field[] = [];
  for (const f of fields) {
    if (forced.has(f.id)) { askFor.push(f); continue; }
    const key = norm(f.label) + "|" + (f.options || []).map((o) => norm(o.text)).join(",");
    const r = rule(f);
    if (r !== null && (!f.options || best(r, f.options))) { res[f.id] = r; continue; }
    const c = db.prepare("SELECT answer FROM answers WHERE label=?").get(key) as any;
    if (c) { res[f.id] = c.answer; continue; }
    askFor.push(f);
  }
  if (askFor.length) {
    try {
      const out = await ask<{ answers: Record<string, string> }>(`You are filling a job application form for the candidate below. Answer every field truthfully from PROFILE and RESUME.

RULES
- select / radio / checkbox fields: answer with the EXACT text of one option (for multi-choice checkboxes, the single best option).
- Consent, privacy policy, terms, "I confirm the information is true" checkboxes: pick the agreeing option.
- Optional demographic questions (race, ethnicity, disability, veteran status, sexual orientation): pick "Prefer not to say"/"Decline" if offered.
- "Years of experience with X": a plain number. "1" if X literally appears in RESUME, otherwise "0" — never claim experience with a technology, domain or tool that RESUME does not mention, even if the job requires it. Total experience: "${P.total_experience_years}".
- Yes/No about having a skill or meeting a requirement: answer honestly from the resume.
- Willing to relocate / work from office / work in shifts / join immediately-type questions: "Yes" unless PROFILE says otherwise. Needs visa sponsorship in India: "No".
- Numeric fields (type number): digits only. Salary in LPA unless the label asks for INR per annum (then full rupees).
- Free-text questions (why this company, cover letter, about you): 50-90 words, specific, plain language, using COMPANY NOTES when relevant, only true claims.
- "Do you know anyone who works here / were you referred / have you worked here before": "No".
- If PROFILE has FILL_ME or no information: for a required field give the most neutral honest answer ("Prefer not to say", "Negotiable", "NA"); for an optional field answer "".

PROFILE ${JSON.stringify({ ...P, search: undefined, _note: undefined })}
RESUME ${JSON.stringify({ summary: resume.summary, skills: resume.skills, experience: resume.experience, projects: resume.projects, education: resume.education })}
JOB ${job.title} at ${job.company} (${job.location})
COMPANY NOTES ${JSON.stringify(prep?.research || {})}

FIELDS ${JSON.stringify(askFor.map((f) => ({ id: f.id, label: f.label, type: f.type, required: f.required, options: f.options?.map((o) => o.text) })))}

Answer with ONLY this JSON: {"answers":{"<id>":"<answer>"}}`, { timeoutMs: 120_000 });
      for (const f of askFor) {
        const a = String(out.answers?.[f.id] ?? "").trim(); res[f.id] = a;
        if (a && a.length <= 80 && f.type !== "textarea" && f.label.length > 3 && !forced.has(f.id) && !/FILL_ME/.test(JSON.stringify(P)))
          db.prepare("INSERT OR REPLACE INTO answers VALUES(?,?)").run(norm(f.label) + "|" + (f.options || []).map((o) => norm(o.text)).join(","), a);
      }
    } catch (e: any) { log("  form llm failed:", e.message.slice(0, 80)); }
  }
  return res;
}

// ---------- filling ----------
/** Dropdown widgets only reveal their choices when opened: open each once so the answer can be an exact option. */
async function enrich(page: Page, root: Locator, fields: Field[]) {
  for (const f of fields) {
    if (f.type !== "combobox" || f.value) continue;
    const el = root.locator(`[data-ja="${f.id}"]`).first();
    try {
      await el.click({ timeout: 3000 }); await sleep(450);
      const texts = (await page.locator("[role=option]:visible").allInnerTexts()).map((t) => t.trim()).filter(Boolean);
      if (texts.length && texts.length <= 80) f.options = texts.map((t, i) => ({ id: String(i), text: t.slice(0, 160) }));
      await page.keyboard.press("Escape"); await sleep(120);
    } catch {}
  }
}

export async function setField(page: Page, root: Locator, f: Field, a: string) {
  const el = root.locator(`[data-ja="${f.id}"]`).first();
  if (f.type === "select") { const o = best(a, f.options!); if (o) await el.selectOption(o.id); return; }
  if (f.type === "radio" || f.type === "checkbox") {
    const o = best(a, f.options!) || (f.type === "checkbox" && f.options!.length === 1 && /^(yes|true|agree|i agree|accept)/i.test(a) ? f.options![0] : null);
    if (!o) return;
    const inp = root.locator(`[data-ja="${o.id}"]`).first();
    await inp.check({ timeout: 3000 }).catch(async () => { await inp.evaluate((e: any) => (e.closest("label") || e).click()); });
    return;
  }
  if (f.type === "listbox") {
    const o = best(a, f.options!); if (!o) return;
    await el.click(); await sleep(900);
    const opt = page.locator(`[role=option][data-value=${JSON.stringify(o.id)}]:visible`).last();
    await opt.click({ timeout: 4000 }).catch(async () => { await page.keyboard.press("Escape"); }); await sleep(600);
    return;
  }
  if (f.type === "combobox" && f.options) {
    const o = best(a, f.options); if (!o) return;
    await el.click(); await sleep(400);
    await page.locator("[role=option]:visible").nth(+o.id).click({ timeout: 3000 }).catch(async () => { await page.keyboard.press("Escape"); });
    return;
  }
  if (f.type === "combobox") {
    await el.click(); await el.fill("").catch(() => {});
    await el.pressSequentially(a.split(",")[0].slice(0, 40), { delay: 40 }); await sleep(1200);
    const opts = page.locator("[role=option]:visible"); const n = await opts.count();
    if (n) { const texts = await opts.allInnerTexts(); const b = best(a, texts.map((t, i) => ({ id: String(i), text: t }))); await opts.nth(b ? +b.id : 0).click().catch(() => {}); }
    else { await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); }
    return;
  }
  if (f.type === "editable") { await el.click(); await page.keyboard.type(a, { delay: 15 }); return; }
  if (f.type === "date") { const m = a.match(/(\d{2})\/(\d{2})\/(\d{4})/); await el.fill(m ? `${m[3]}-${m[2]}-${m[1]}` : a).catch(() => {}); return; }
  await el.fill(f.type === "number" ? (a.match(/\d+(\.\d+)?/) || [""])[0] : f.type === "tel" ? a.replace(/[^\d+]/g, "") : a);
  await el.dispatchEvent("blur").catch(() => {});
}

/** Validation messages shown next to individual fields after a failed Next/Submit. */
async function fieldErrors(root: Locator): Promise<Record<string, string>> {
  return root.evaluate((root: Element) => {
    const out: Record<string, string> = {};
    for (const e of Array.from(root.querySelectorAll("[data-ja]")) as HTMLElement[]) {
      let c: HTMLElement | null = e.parentElement, msg = "";
      for (let i = 0; i < 4 && c && !msg; i++, c = c.parentElement) {
        if (c.querySelectorAll("[data-ja]").length > 6) break;
        const m = Array.from(c.querySelectorAll('[role=alert],[class*="error"],[class*="Error"],[class*="feedback"],[id*="error"]')) as HTMLElement[];
        const desc = [e, e.closest("fieldset")].map((x) => (x && x.getAttribute("aria-describedby")) || "").join(" ").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)).filter(Boolean) as HTMLElement[];
        const dm = desc.map((x) => (x.innerText || "").trim()).filter((t) => /invalid|required|enter|must|whole|decimal|select|larger|smaller|valid/i.test(t)).join(" ");
        if (dm) { msg = dm; break; }
        msg = m.filter((x) => x.getBoundingClientRect().height > 0).map((x) => (x.innerText || "").trim()).filter((t) => t && t.length < 200).join(" ");
      }
      if (!msg && e.getAttribute("aria-invalid") === "true") msg = "invalid value";
      if (msg) out[e.getAttribute("data-ja")!] = msg.slice(0, 200);
    }
    return out;
  }).catch(() => ({}));
}

/** The form may be in a dialog or an embedded iframe: pick the place with the most controls. */
async function pickRoot(page: Page, scope?: string): Promise<Locator> {
  if (scope) {
    const all = page.locator(scope); const n = await all.count();
    for (let i = 0; i < n; i++) { const d = all.nth(i); if ((await d.isVisible().catch(() => false)) && (await d.locator("button:visible").count()) > 1) return d; }
  }
  let bestF: Frame = page.mainFrame(), max = -1;
  for (const fr of page.frames()) {
    const n = await fr.locator("input:visible, textarea:visible, select:visible").count().catch(() => 0);
    if (n > max) { max = n; bestF = fr; }
  }
  return bestF.locator("body");
}

const NEXT = /^(next|continue|review|proceed|save (and|&) (continue|next)|next step|continue to next step|review your application)\b/i;
const FINAL = /^(submit application|submit|send application|send|apply now|apply|finish|complete application|submit your application)\s*$/i;
const START = /^(apply( now| for this job| to this job)?|i'm interested|start application|apply with resume|apply manually)\s*$/i;

async function button(root: Locator, re: RegExp): Promise<Locator | null> {
  const c = root.locator('button:visible, [role=button]:visible, input[type=submit]:visible, a[class*="btn"]:visible, a[class*="button"]:visible');
  const n = Math.min(await c.count(), 80);
  for (let i = n - 1; i >= 0; i--) {
    const b = c.nth(i); const t = ((await b.innerText().catch(() => "")) || (await b.getAttribute("value").catch(() => "")) || (await b.getAttribute("aria-label").catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (re.test(t) && (await b.isEnabled().catch(() => false))) return b;
  }
  return null;
}

export async function runForm(page: Page, job: Job, prep: Prep | undefined, resumePath: string, o: { dry?: boolean; scope?: string } = {}): Promise<Result> {
  let lastSig = "", stuck = 0, sawFields = false, uploaded = false, errs: Record<string, string> = {};
  for (let step = 0; step < 14; step++) {
    await page.waitForLoadState("domcontentloaded").catch(() => {}); await sleep(1500);
    lastUrl.v = page.url();
    const bodyText = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
    if (sawFields && SUCCESS.test(bodyText)) return { status: "applied" };
    if (/checkpoint|challenge|captcha/i.test(page.url())) return { status: "needs_manual", note: "captcha/checkpoint" };
    const root = await pickRoot(page, o.scope);
    const fields = await extract(root).catch(() => [] as Field[]);
    if (!fields.length) {
      if (!sawFields && SUCCESS.test(bodyText)) return { status: "applied", note: "already applied" };
      const s = await button(root, START);
      if (s && step < 3) { const [pop] = await Promise.all([page.context().waitForEvent("page", { timeout: 4000 }).catch(() => null), s.click().catch(() => {})]); if (pop) page = pop; continue; }
      if (!sawFields) return { status: "needs_manual", note: "no form found at " + page.url().slice(0, 400) };
    }
    sawFields ||= fields.length > 0;
    // resume upload: first file input that is not a cover letter
    const file = fields.find((f) => f.type === "file" && /resume|cv\b|curriculum/i.test(f.label)) || fields.find((f) => f.type === "file" && !/cover|photo|picture|transcript/i.test(f.label));
    if (file) await root.locator(`[data-ja="${file.id}"]`).first().setInputFiles(resumePath).then(() => { uploaded = true; return sleep(2500); }).catch(() => {});
    else if (!uploaded) {                          // some sites only create the file input when "Upload resume" is clicked
      const up = await button(root, /^upload (a )?(new )?(resume|cv)/i) || (await root.locator("label:visible").filter({ hasText: /^\s*upload (a )?(new )?(resume|cv)/i }).count() ? root.locator("label:visible").filter({ hasText: /^\s*upload (a )?(new )?(resume|cv)/i }).first() : null);
      if (up) {
        const [fc] = await Promise.all([page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null), up.click().catch(() => {})]);
        if (fc) { await fc.setFiles(resumePath); uploaded = true; await sleep(3000); }
      }
    }
    const sigLabels = fields.map((f) => f.label).join("|").slice(0, 400);
    // fields the site rejected on the previous attempt are answered again, with the site's message as a hint
    const bad = new Set<string>();
    for (const f of fields) { const e = errs[f.id] || (f.options || []).map((o) => errs[o.id]).find(Boolean); if (e && f.type !== "file") { bad.add(f.id); f.label = `${f.label} [previous answer "${f.value}" was rejected: ${e}]`; f.value = ""; } }
    errs = {};
    const todo = fields.filter((f) => f.type !== "file" && !f.value && f.label);
    await enrich(page, root, todo);
    const ans = todo.length ? await answers(todo, job, prep, bad) : {};
    for (const f of todo) { const a = ans[f.id]; if (!a) continue; await setField(page, root, f, a).catch((e) => log(`  could not fill "${f.label.slice(0, 40)}": ${e.message.split("\n")[0].slice(0, 60)}`)); await sleep(150 + Math.random() * 300); }

    const next = await button(root, NEXT), fin = next ? null : await button(root, FINAL);
    if (process.env.JA_DEBUG) log(`  step ${step}: ${fields.map((f) => `${f.type}:${f.label.slice(0, 30)}=${f.value.slice(0, 15)}`).join(" | ")} || next=${next ? await next.innerText().catch(() => "?") : "-"} fin=${fin ? "yes" : "-"}`);
    if (!next && !fin) return { status: "needs_manual", note: "no submit button found" };
    if (fin && o.dry) { return { status: "dry_ok", note: `filled ${fields.length} fields, stopped before submit` }; }
    await (next || fin)!.click().catch(() => {});
    await sleep(3000); await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    const after = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
    if (SUCCESS.test(after)) { await shot(page, `applied-${job.id}-${job.company}`); return { status: "applied" }; }
    if (fin && CAPTCHA.test(after)) { await shot(page, `captcha-${job.id}`); return { status: "needs_manual", note: "captcha or email verification code" }; }
    const sig = page.url() + "|" + sigLabels;
    if (sig === lastSig) {
      errs = await fieldErrors(root);
      if (process.env.JA_DEBUG) log("  field errors:", JSON.stringify(errs).slice(0, 400), "| page says:", (await root.innerText().catch(() => "")).split("\n").filter((l) => /enter|valid|required|must|whole|larger|decimal|select an|please/i.test(l)).join(" / ").slice(0, 500));
      if (++stuck >= 3) {
        const errs = (await root.locator('[role=alert]:visible, [class*="error"]:visible, [class*="invalid"]:visible').allInnerTexts().catch(() => [] as string[])).join("; ").replace(/\s+/g, " ").slice(0, 160);
        await shot(page, `stuck-${job.id}-${job.company}`); return { status: "needs_manual", note: "form would not advance: " + (errs || "unknown validation error") };
      }
    } else stuck = 0;
    lastSig = sig;
  }
  return { status: "needs_manual", note: "too many steps" };
}
