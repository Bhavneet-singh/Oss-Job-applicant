import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const p = (...s: string[]) => join(ROOT, ...s);
for (const d of ["data", "data/resumes", "data/llm"]) mkdirSync(p(d), { recursive: true });

// .env loader (no dependency)
if (existsSync(p(".env")))
  for (const l of readFileSync(p(".env"), "utf8").split("\n")) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }

export const profile = JSON.parse(readFileSync(p("config/profile.json"), "utf8"));
export const resume = JSON.parse(readFileSync(p("config/resume.json"), "utf8"));
export const companies: Record<string, string[]> = JSON.parse(readFileSync(p("config/companies.json"), "utf8"));

export const db = new DatabaseSync(p("data/jobs.db"));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000;
CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY, source TEXT, ext_id TEXT, key TEXT UNIQUE,
  title TEXT, company TEXT, location TEXT, url TEXT, apply_url TEXT, description TEXT,
  posted_at TEXT, applicants INTEGER, min_years INTEGER, score REAL,
  status TEXT DEFAULT 'new',      -- new | skipped | applied | needs_manual | failed
  reason TEXT, resume_path TEXT, prep TEXT, scraped_at TEXT, applied_at TEXT,
  UNIQUE(source, ext_id));
CREATE TABLE IF NOT EXISTS emails(
  id INTEGER PRIMARY KEY, job_id INTEGER, to_addr TEXT, kind TEXT,  -- cold | followup
  subject TEXT, body TEXT, message_id TEXT, sent_at TEXT, replied INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS research(company TEXT PRIMARY KEY, data TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS answers(label TEXT PRIMARY KEY, answer TEXT);
`);

export const now = () => new Date().toISOString();
export const today = () => now().slice(0, 10);
export const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const jitter = (a: number, b: number) => sleep(a + Math.random() * (b - a));
export const strip = (html: string) =>
  (html || "").replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&rsquo;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

export type Job = {
  id: number; source: string; ext_id: string; key: string; title: string; company: string; location: string;
  url: string; apply_url: string; description: string; posted_at: string; applicants: number | null;
  min_years: number | null; score: number; status: string; reason: string; resume_path: string; prep: string; applied_at: string;
};

export function addJob(j: Partial<Job>): boolean {
  const city = (j.location || "").split(",")[0];
  const key = [norm(j.company!), norm(j.title!), norm(city)].join("|");
  const r = db.prepare(`INSERT OR IGNORE INTO jobs(source,ext_id,key,title,company,location,url,apply_url,description,posted_at,applicants,scraped_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(j.source!, String(j.ext_id), key, j.title!.trim(), j.company!.trim(), j.location || "", j.url!, j.apply_url || j.url!,
    j.description || "", j.posted_at || "", j.applicants ?? null, now());
  return r.changes > 0;
}
export const setJob = (id: number, f: Record<string, any>) => {
  const k = Object.keys(f);
  db.prepare(`UPDATE jobs SET ${k.map((x) => x + "=?").join(",")} WHERE id=?`).run(...k.map((x) => f[x] ?? null), id);
};
export const log = (...a: any[]) => console.log(new Date().toTimeString().slice(0, 8), ...a);
