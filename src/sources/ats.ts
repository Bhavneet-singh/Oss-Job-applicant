import { addJob, companies, strip, log } from "../db.ts";
import { pool } from "../llm.ts";
import { titleOk, locOk } from "../score.ts";

const get = async (u: string) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(30_000) }); return r.ok ? await r.json() : null; } catch { return null; } };
const nice = (s: string) => s.replace(/softwareprivatelimited$/, "").replace(/[-.]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

async function greenhouse(slug: string) {
  const j = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`); let n = 0;
  for (const x of j?.jobs || []) {
    const loc = x.location?.name || "";
    if (!titleOk(x.title) || !locOk(loc)) continue;
    const d = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${x.id}`);
    if (addJob({ source: "greenhouse", ext_id: `${slug}/${x.id}`, title: x.title, company: x.company_name || nice(slug), location: loc, url: x.absolute_url, apply_url: `https://job-boards.greenhouse.io/${slug}/jobs/${x.id}`,
      description: strip(strip(d?.content || "")), posted_at: x.first_published || x.updated_at })) n++;
  }
  return n;
}
async function lever(slug: string) {
  const j = await get(`https://api.lever.co/v0/postings/${slug}?mode=json`); let n = 0;
  for (const x of Array.isArray(j) ? j : []) {
    const loc = [x.categories?.location, ...(x.categories?.allLocations || [])].filter(Boolean).join(", ");
    if (!titleOk(x.text) || !locOk(loc)) continue;
    const desc = [x.descriptionPlain, ...(x.lists || []).map((l: any) => l.text + "\n" + strip(l.content)), x.additionalPlain].join("\n");
    if (addJob({ source: "lever", ext_id: `${slug}/${x.id}`, title: x.text, company: nice(slug), location: loc, url: x.hostedUrl, apply_url: x.applyUrl,
      description: desc, posted_at: new Date(x.createdAt).toISOString() })) n++;
  }
  return n;
}
async function ashby(slug: string) {
  const j = await get(`https://api.ashbyhq.com/posting-api/job-board/${slug}`); let n = 0;
  for (const x of j?.jobs || []) {
    const loc = [x.location, ...(x.secondaryLocations || []).map((s: any) => s.location)].filter(Boolean).join(", ");
    if (!x.isListed || !titleOk(x.title) || !locOk(loc)) continue;
    if (addJob({ source: "ashby", ext_id: `${slug}/${x.id}`, title: x.title, company: nice(slug), location: loc, url: x.jobUrl, apply_url: x.applyUrl,
      description: x.descriptionPlain, posted_at: x.publishedAt })) n++;
  }
  return n;
}

export async function scrapeAts() {
  const tasks = [
    ...(companies.greenhouse || []).map((s) => () => greenhouse(s)),
    ...(companies.lever || []).map((s) => () => lever(s)),
    ...(companies.ashby || []).map((s) => () => ashby(s)),
  ];
  const r = await pool(tasks, 8, (t) => t().catch(() => 0));
  const n = r.reduce((a, b) => a + b, 0);
  log(`ats: ${n} new jobs from ${tasks.length} boards`);
  return n;
}
