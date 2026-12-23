import { addJob, db, profile, strip, sleep, jitter, log, setJob } from "../db.ts";
import { titleOk } from "../score.ts";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const LOC: Record<string, string> = { Noida: "Noida, Uttar Pradesh, India", Bengaluru: "Bengaluru, Karnataka, India", Hyderabad: "Hyderabad, Telangana, India" };

async function html(u: string): Promise<string> {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(u, { headers: { "user-agent": UA, "accept-language": "en-US,en" }, signal: AbortSignal.timeout(30_000) });
      if (r.ok) return await r.text();
      if (r.status === 400 || r.status === 404) return "";
    } catch {}
    await sleep(4000 * (i + 1));                       // 429 backoff
  }
  return "";
}
const pick = (s: string, re: RegExp) => strip((s.match(re) || [])[1] || "");

/** Public (no login) LinkedIn job search. Adds cards, then fetches descriptions for plausible titles. */
export async function scrapeLinkedin(pages = 4) {
  const S = profile.search; let added = 0;
  const secs = (S.linkedin_posted_within_hours || 24) * 3600;
  for (const city of S.cities) for (const role of S.roles) {
    for (let pg = 0; pg < pages; pg++) {
      const u = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(role)}&location=${encodeURIComponent(LOC[city] || city + ", India")}&f_TPR=r${secs}&f_E=1%2C2%2C3&sortBy=DD&start=${pg * 10}`;
      const cards = (await html(u)).split("<li>").slice(1);
      if (!cards.length) break;
      for (const c of cards) {
        const id = (c.match(/jobPosting:(\d+)/) || [])[1]; if (!id) continue;
        const title = pick(c, /base-search-card__title[^>]*>([\s\S]*?)<\/h3>/);
        if (!titleOk(title)) continue;
        if (addJob({ source: "linkedin", ext_id: id, title, company: pick(c, /base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/),
          location: pick(c, /job-search-card__location[^>]*>([\s\S]*?)<\/span>/), url: `https://www.linkedin.com/jobs/view/${id}`,
          posted_at: (c.match(/datetime="([^"]+)"/) || [])[1] || "" })) added++;
      }
      await jitter(600, 1500);
    }
  }
  // details
  const need = db.prepare("SELECT id, ext_id FROM jobs WHERE source='linkedin' AND status='new' AND (description IS NULL OR description='')").all() as any[];
  for (const j of need) {
    const d = await html(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${j.ext_id}`);
    if (!d) continue;
    const ap = pick(d, /num-applicants__caption[^>]*>([\s\S]*?)</);
    const n = +(ap.match(/\d+/) || [])[0];
    setJob(j.id, { description: pick(d, /show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/) || "(no description)", applicants: Number.isFinite(n) ? n : null });
    await jitter(500, 1200);
  }
  log(`linkedin: ${added} new jobs, ${need.length} descriptions fetched`);
  return added;
}
