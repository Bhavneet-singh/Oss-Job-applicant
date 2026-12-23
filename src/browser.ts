import { chromium, type BrowserContext, type Page } from "playwright";
import { p, log } from "./db.ts";

let ctx: BrowserContext | null = null;
/** One persistent browser profile: log in once (npm run login) and every later run reuses the session. */
export async function browser(headed = process.env.HEADED === "1"): Promise<BrowserContext> {
  if (ctx) return ctx;
  ctx = await chromium.launchPersistentContext(p("data/browser"), {
    headless: !headed, channel: "chromium", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
    ignoreDefaultArgs: ["--enable-automation"],
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  await ctx.addInitScript("globalThis.__name = globalThis.__name || ((f) => f); Object.defineProperty(navigator, \"webdriver\", { get: () => undefined });");
  ctx.setDefaultTimeout(15_000);
  return ctx;
}
export const closeBrowser = async () => { await ctx?.close().catch(() => {}); ctx = null; };
export const shot = async (_page: Page, _name: string) => "";   // screenshots are off: results are recorded in data/jobs.db only

export async function login() {
  const c = await browser(true);
  for (const u of ["https://www.linkedin.com/login", "https://www.naukri.com/nlogin/login", "https://wellfound.com/login", "https://accounts.google.com/"]) {
    const pg = await c.newPage(); await pg.goto(u, { waitUntil: "domcontentloaded" }).catch(() => {});
  }
  log("Sign in to LinkedIn, Naukri, Wellfound and Google (for applications that are Google Forms) in the four tabs, then CLOSE THE BROWSER WINDOW. The session is saved in data/browser.");
  await new Promise<void>((r) => c.on("close", () => r()));
  log("saved.");
}
