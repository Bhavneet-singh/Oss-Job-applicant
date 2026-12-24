# Oss-Job-applicant

Finds backend / full-stack / AI-backend jobs in Noida, Bengaluru and Hyderabad, tailors the resume per job, applies, cold-emails published contacts, and follows up after 7 days.

## One-time setup
0. `npm install && npx playwright install chromium`, then copy `config/profile.example.json` → `config/profile.json`, `config/resume.example.json` → `config/resume.json`, `.env.example` → `.env` and fill them with your own details. Needs Node 22+ and the Claude Code CLI (`claude`) logged in.
1. `config/profile.json` — replace every `FILL_ME` (notice period and CTC are mandatory; the run refuses to start without them).
2. `.env` — put a Gmail app password in `GMAIL_APP_PASSWORD` (https://myaccount.google.com/apppasswords). Without it, emails are skipped.
3. `npm run login` — sign in to LinkedIn, Naukri, Wellfound in the window that opens, then close it.

## Daily
- `npm start` — scrape → rank (easiest first) → tailor → apply (up to 50) → cold email (up to 30) → follow-ups → status table.
- `npm run dry` — same, but fills forms and stops before submit.
- `npm run status` — what was applied, what needs a manual click, who was emailed, who replied.
- `npm run report` — applications per day by source (and emails sent), printed as a table and saved to `data/report.csv`.
- `npm run followup` — only the 7-day follow-ups.
- `npm run email` — cold-email applied companies that have not been emailed yet.
- `npm run job -- retry [--only <company>]` — let the agent retry everything that was left unfinished.
- `npm run job -- daily --limit 10 --no-scrape` — any command with options.

## Where things are
- `config/resume.json` — the only facts tailoring may use. `aliases_also_true` lists wording that is allowed although not literally in the resume.
- `config/companies.json` — company boards on Greenhouse / Lever / Ashby.
- `data/jobs.db` — everything (SQLite). `data/resumes/` — tailored PDFs. `data/browser/` — saved logins.

## How applying works
1. A scripted filler handles LinkedIn Easy Apply, Naukri and standard ATS forms.
2. If it cannot finish, a model-driven agent takes over in the same browser: it reads the page, creates a portal account if needed (password kept in `.env` as `PORTAL_PASSWORD`), reads verification codes from Gmail, fills, uploads and submits.
3. Only a visible CAPTCHA, an SMS code, or an existing account with an unknown password is left unfinished; the reason is stored in the database.

## Notes
- Automating LinkedIn and Naukri is against their terms of service and can get an account restricted. Use at your own risk.
- Resumes are only reordered and rephrased from `config/resume.json`; skills are never invented.

## Daily schedule

`daily.sh` runs the full daily job and then retries anything left unfinished. To run it every day at 10:00, add this line with `crontab -e` (use your own path):

```
0 10 * * * /path/to/job-applicant/daily.sh
```

Output goes to `data/run.log` and `data/retry.log`. If a run is already going, the new one exits. If your Node is not at the path set in `daily.sh`, edit its `PATH` line.
