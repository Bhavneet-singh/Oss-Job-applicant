import { chromium } from "playwright";
import { db, resume, profile, p, now, setJob, log, type Job } from "./db.ts";
import { ask } from "./llm.ts";

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const baseText = JSON.stringify(resume).toLowerCase();

/** ~1 minute of web research per company, cached forever. */
export async function research(company: string, title: string): Promise<any> {
  const hit = db.prepare("SELECT data FROM research WHERE company=?").get(company) as any;
  if (hit) return JSON.parse(hit.data);
  let r: any = {};
  try {
    r = await ask(`Research the company "${company}" (hiring for "${title}" in India). Spend at most 3 web searches.
Find: its website domain, what it builds, its backend tech stack if public, and what candidates who got shortlisted/interviewed there for engineering roles did differently (from Glassdoor/AmbitionBox/LinkedIn posts/Reddit/blogs) or what its hiring posts say it values.
Answer with ONLY this JSON: {"domain":"example.com or null","what_they_do":"one sentence","stack":["..."],"shortlist_tips":["up to 3 concrete, sourced observations"],"hook":"one specific, true thing about the company a candidate could mention in a cold email"}`,
      { web: true, timeoutMs: 150_000 });
  } catch (e: any) { log("research failed for", company, e.message.slice(0, 80)); }
  db.prepare("INSERT OR REPLACE INTO research VALUES(?,?,?)").run(company, JSON.stringify(r), now());
  return r;
}

export type Prep = { fit: boolean; fit_reason: string; headline: string; summary: string; skills: Record<string, string[]>;
  bullets: Record<string, string[]>; project_order: string[]; jd_keywords: string[]; email: { subject: string; body: string }; research?: any };

/** Words that look like tech/proper nouns in tailored text must already exist in the base resume. */
function invented(text: string, orig: string, missing: string[]): string | null {
  const low = text.toLowerCase();
  for (const k of missing) if (k.length > 1 && new RegExp(`(^|[^a-z0-9])${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(low)) return k;
  for (const n of text.match(/\d+(\.\d+)?/g) || []) if (!orig.includes(n)) return "number " + n;
  for (const m of text.matchAll(/(?<=[a-z,;:)] )([A-Z][A-Za-z0-9+#.]*[A-Za-z0-9+#]|[A-Z]{2,})/g)) if (!baseText.includes(m[1].toLowerCase())) return m[1];
  return null;
}

export async function tailor(job: Job): Promise<Prep> {
  const res = await research(job.company, job.title);
  const out = await ask<Prep>(`You tailor a resume to a job description so it passes ATS keyword screening and a recruiter's 10-second skim.

HARD RULES
- Use ONLY facts, skills, tools, numbers and companies present in RESUME. Never add a technology, metric or claim that is not there. If the JD wants something the candidate lacks, leave it out.
- You may reorder, merge, shorten and rephrase using the JD's own wording where it truthfully describes the same work.
- Keep every experience and project; same number of bullets or fewer per entry. Put the most JD-relevant bullets first. Start bullets with strong verbs.
- "skills": same category names as RESUME, items taken only from RESUME, most JD-relevant first.
- "headline": a short title matching the JD's role name (e.g. "Backend Software Engineer", "Full Stack Engineer", "Software Engineer — Backend & AI").
- "summary": 2-3 lines, first person implied, mirrors the JD's top requirements that the candidate truly meets.
- "fit": a stretch is fine, the candidate wants to apply broadly. Set false ONLY when the JD explicitly demands 4 or more years, or it is a different discipline (frontend-only, QA, data science, DevOps, non-engineering).
- "email": a cold email to a recruiter/engineer at the company. Under 110 words, plain text, starts with "Hi {{name}},". Say which role was applied for, 2 concrete proof points from RESUME that match the JD, one specific line using COMPANY NOTES if it has a real hook (skip it if empty), and ask for a short chat or a referral to the right person. No flattery, no buzzwords. Sign off with the candidate's name, phone, LinkedIn and GitHub links. Subject under 9 words.

RESUME
${JSON.stringify(resume)}

JOB: ${job.title} at ${job.company} (${job.location})
${(job.description || "").slice(0, 7000)}

COMPANY NOTES
${JSON.stringify(res)}

Answer with ONLY this JSON:
{"fit":true,"fit_reason":"...","headline":"...","summary":"...","skills":{"<category>":["..."]},"bullets":{"<experience or project id>":["..."]},"project_order":["<project id>"],"jd_keywords":["hard skills/tools the JD names"],"email":{"subject":"...","body":"..."}}`);

  // ---- enforce the no-invention rule in code ----
  const missing = (out.jd_keywords || []).filter((k) => !baseText.includes(k.toLowerCase()));
  const allSkills = Object.values(resume.skills as Record<string, string[]>).flat();
  const skills: Record<string, string[]> = {};
  for (const cat of Object.keys(resume.skills)) {
    const got = (out.skills?.[cat] || []).filter((s) => allSkills.some((b) => b.toLowerCase() === String(s).toLowerCase()));
    skills[cat] = [...new Set([...got, ...resume.skills[cat]])].filter((s, i, a) => a.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i);
  }
  out.skills = skills;
  const bullets: Record<string, string[]> = {};
  for (const e of [...resume.experience, ...resume.projects]) {
    const nb = out.bullets?.[e.id]; const orig = e.bullets.join(" ");
    const bad = !Array.isArray(nb) || !nb.length || nb.length > e.bullets.length ? "shape" : nb.map((b) => invented(b, orig, missing)).find(Boolean);
    if (bad) log(`  guard: kept original bullets for ${e.id} (${bad})`);
    bullets[e.id] = bad ? e.bullets : nb;
  }
  out.bullets = bullets;
  const sBad = invented(out.summary || "", resume.summary + baseText, missing);
  if (!out.summary || sBad) { if (sBad) log(`  guard: kept original summary (${sBad})`); out.summary = resume.summary; }
  if (!out.headline || invented(out.headline, "", missing) || out.headline.length > 60) out.headline = resume.headline;
  out.project_order = (out.project_order || []).filter((id) => resume.projects.some((x: any) => x.id === id));
  out.research = res;
  return out;
}

function html(t: Prep, fs: number) {
  const R = resume;
  const links = Object.entries(R.links).map(([k, v]) => `<a href="${v}">${k}</a>`).join(" | ");
  const projects = [...t.project_order.map((id) => R.projects.find((x: any) => x.id === id)), ...R.projects.filter((x: any) => !t.project_order.includes(x.id))];
  const ul = (id: string) => `<ul>${t.bullets[id].map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`;
  return `<!doctype html><meta charset="utf-8"><style>
@page{size:A4;margin:11mm 13mm}
body{font:${fs}pt/1.32 "Liberation Serif","Times New Roman",serif;color:#111;margin:0}
h1{font-size:${fs + 9}pt;text-align:center;margin:0}
.c{text-align:center} a{color:#0b4ea2;text-decoration:none}
h2{font-size:${fs + 1.5}pt;border-bottom:1px solid #333;margin:7pt 0 3pt;padding-bottom:1pt}
.r{display:flex;justify-content:space-between;gap:8pt} .r b{font-weight:700} .s{font-style:italic;color:#333}
ul{margin:1pt 0 4pt;padding-left:13pt} li{margin:0 0 .5pt} p{margin:3pt 0}
</style>
<h1>${esc(R.name)}</h1>
<div class="c">${esc(t.headline)}</div>
<div class="c">${esc(R.location)}</div>
<div class="c">${esc(R.phone)} | <a href="mailto:${R.email}">${R.email}</a> | ${links}</div>
<p>${esc(t.summary)}</p>
<h2>Technical Skills</h2>${Object.entries(t.skills).map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(v.join(", "))}</div>`).join("")}
<h2>Experience</h2>${R.experience.map((e: any) => `<div class="r"><span><b>${esc(e.company)}</b> — ${esc(e.role)}</span><span>${esc(e.dates)}</span></div><div class="s">${esc(e.sub)}</div>${ul(e.id)}`).join("")}
<h2>Selected Projects</h2>${projects.map((e: any) => `<div class="r"><span><b>${esc(e.name)}</b></span><span class="s">${esc(e.stack)}</span></div>${ul(e.id)}`).join("")}
<h2>Education</h2><div class="r"><span><b>${esc(R.education.school)}</b></span><span>${esc(R.education.dates)}</span></div><div>${esc(R.education.degree)}</div><div>${esc(R.education.extra)}</div>`;
}

/** Renders a one-page PDF, shrinking the font until it fits. */
export async function renderPdf(t: Prep, file: string) {
  const b = await chromium.launch(); const page = await b.newPage();
  try {
    for (const fs of [10.5, 10, 9.6, 9.2, 8.8]) {
      await page.setContent(html(t, fs));
      const buf = await page.pdf({ path: file, format: "A4", printBackground: true, preferCSSPageSize: true });
      if ((buf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length <= 1) break;
    }
  } finally { await b.close(); }
  return file;
}

export async function prepare(job: Job): Promise<Prep> {
  const t = await tailor(job);
  const file = p("data/resumes", `Bhavneet_Singh_${(job.company + "_" + job.title).replace(/[^a-z0-9]+/gi, "_").slice(0, 60)}_${job.id}.pdf`);
  if (t.fit !== false) await renderPdf(t, file);
  setJob(job.id, { prep: JSON.stringify(t), resume_path: t.fit !== false ? file : null, ...(t.fit === false ? { status: "skipped", reason: "llm: " + (t.fit_reason || "").slice(0, 120) } : {}) });
  return t;
}
