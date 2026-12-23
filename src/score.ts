import { db, profile, resume, setJob, type Job } from "./db.ts";

const S = profile.search;
const ROLE = /(back\s*-?end|full\s*-?stack|software (engineer|developer)|sde|swe\b|member of technical staff|\bmts\b|platform engineer|api (engineer|developer)|node\.?js|java (developer|engineer)|python (developer|engineer)|typescript|ai engineer|agentic|gen\s*ai|llm|applied ai|ml platform|product engineer|founding engineer|application (engineer|developer))/i;
const SENIOR = /(senior|\bsr\b\.?|staff|principal|lead\b|manager|director|head of|architect|\bvp\b|\bii\b|\biii\b|\biv\b|\b[3-9]\b|sde[\s-]*(2|3|ii|iii)|engineer[\s-]*(ii|iii|2|3)\b|l[4-9]\b|intern\b|internship|trainee|apprentice)/i;
const OFF = /(front\s*-?end(?! and)|android|ios\b|mobile|qa\b|test|sdet|devops|sre\b|site reliability|security|data (analyst|scientist|engineer)|sales|support|solutions|embedded|firmware|hardware|salesforce|sap\b|servicenow|mainframe|network|\.net|php|ruby|scala\b|rust\b|c\+\+|golang|\bgo\b|designer|recruit|marketing|research scientist|mechanical|electrical)/i;
export const CITY = /(noida|gurgaon|gurugram|delhi|ncr|bengaluru|bangalore|hyderabad|secunderabad)/i;
const TARGET = /(noida|bengaluru|bangalore|hyderabad)/i;

export const titleOk = (t: string) => ROLE.test(t) && !SENIOR.test(t) && !OFF.test(t);
export const locOk = (l: string) => TARGET.test(l) || (/india/i.test(l) && /remote/i.test(l));

/** Lowest experience the JD asks for; null if it does not say. */
export function minYears(d: string): number | null {
  const hits: number[] = [];
  const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:-|–|to)?\s*(\d{1,2})?\s*\+?\s*(?:years?|yrs?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(d))) {
    const ctx = d.slice(Math.max(0, m.index - 80), m.index + 120).toLowerCase();
    const n = +m[1];
    if (n <= 15 && /experience|exp\b|hands-on|working|industry|professional|relevant/.test(ctx)) hits.push(n);
  }
  if (/fresher|freshers|new grad|recent graduate|0\s*-\s*\d\s*(years|yrs)|entry[- ]level/i.test(d)) hits.push(0);
  return hits.length ? Math.max(Math.min(...hits), hits[0] === 0 ? 0 : Math.min(...hits)) : null;
}

const skillSet: string[] = Object.values(resume.skills as Record<string, string[]>).flat().map((s) => s.toLowerCase());

export function scoreJob(j: Job): { score: number; skip?: string; min_years: number | null } {
  const yrs = minYears(j.description || "");
  if (!titleOk(j.title)) return { score: 0, skip: "title not a target role", min_years: yrs };
  if (!locOk(j.location)) return { score: 0, skip: "location " + j.location, min_years: yrs };
  if (yrs !== null && yrs > S.max_years_required) return { score: 0, skip: `needs ${yrs}+ years`, min_years: yrs };
  let s = 40;
  s += yrs === null ? 10 : yrs <= 1 ? 30 : yrs === 2 ? 18 : 4;                       // easiest first
  if (/(back\s*-?end|full\s*-?stack|sde[\s-]*1|engineer[\s-]*(i|1)\b|associate|junior|graduate|ai engineer|agentic)/i.test(j.title)) s += 15;
  const d = (j.description || "").toLowerCase();
  s += Math.min(20, skillSet.filter((k) => d.includes(k)).length * 2);                // overlap with real skills
  const ageH = j.posted_at ? (Date.now() - Date.parse(j.posted_at)) / 36e5 : 999;
  s += ageH < 24 ? 15 : ageH < 72 ? 10 : ageH < 168 ? 4 : 0;
  if (j.applicants != null) s += j.applicants < 25 ? 12 : j.applicants < 100 ? 6 : j.applicants >= 200 ? -6 : 0;
  s += ({ naukri: 10, greenhouse: 8, lever: 8, ashby: 8, wellfound: 6, linkedin: 4 } as any)[j.source] || 0;
  return { score: s, min_years: yrs };
}

export function scoreAll() {
  const rows = db.prepare("SELECT * FROM jobs WHERE status='new'").all() as unknown as Job[];
  let kept = 0;
  for (const j of rows) {
    const r = scoreJob(j);
    if (r.skip) setJob(j.id, { status: "skipped", reason: r.skip, score: 0, min_years: r.min_years });
    else { setJob(j.id, { score: r.score, min_years: r.min_years }); kept++; }
  }
  return { scored: rows.length, kept };
}
