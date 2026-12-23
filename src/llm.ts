import { spawn } from "node:child_process";
import { p } from "./db.ts";

/** Runs the Claude Code CLI headless and returns the JSON object found in its answer. */
export function ask<T = any>(prompt: string, opts: { web?: boolean; timeoutMs?: number; model?: string } = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const args = ["-p", "--model", opts.model || "sonnet", "--output-format", "json"];
    if (opts.web) args.push("--allowedTools", "WebSearch", "WebFetch"); else args.push("--tools", "");
    const env = { ...process.env }; delete env.CLAUDECODE;
    const c = spawn("claude", args, { cwd: p("data/llm"), env });
    let out = "", err = "";
    const t = setTimeout(() => { c.kill(); reject(new Error("llm timeout")); }, opts.timeoutMs || 180_000);
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => { clearTimeout(t); reject(e); });
    c.on("close", () => {
      clearTimeout(t);
      try {
        const text: string = JSON.parse(out).result || "";
        const a = text.indexOf("{"), b = text.lastIndexOf("}");
        resolve(JSON.parse(text.slice(a, b + 1)));
      } catch (e) { reject(new Error("llm bad output: " + (err || out).slice(0, 300))); }
    });
    c.stdin.end(prompt);
  });
}

export async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const res: R[] = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}
