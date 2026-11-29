// scripts/post.js
// Sends messages from the workflow to QuarryAI: node scripts/post.js phase <building|testing> | build_failed | report
// Only the per-run token is used. Nothing else secret exists in this repository.
import { existsSync, readFileSync, statSync } from "node:fs";

const { CALLBACK_URL, RUN_ID, TOKEN, GITHUB_RUN_ID } = process.env;
const [action, arg] = process.argv.slice(2);
const read = (p, max = 200_000) => (existsSync(p) ? readFileSync(p, "utf8").slice(-max) : "");

async function send(body) {
  for (let i = 1; i <= 4; i++) {
    try {
      const r = await fetch(CALLBACK_URL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ run_id: RUN_ID, ...body }) });
      if (r.ok) return;
      console.error(`QuarryAI answered ${r.status}`);
      if (r.status === 401 || r.status === 404) return; // the token expired or the run is gone: retrying will not help
    } catch (e) { console.error("send failed:", e.message); }
    await new Promise((res) => setTimeout(res, 2000 * i));
  }
}

if (action === "phase") {
  await send({ action: "phase", phase: arg, workflow_run_id: Number(GITHUB_RUN_ID) });
} else if (action === "build_failed") {
  await send({ action: "build_failed", log: read("build.log") });
} else if (action === "report") {
  const serverLog = read("server.log");
  let report;
  try { report = JSON.parse(read("report.json", 2_000_000)); } catch { report = null; }
  // No report from the bot (the server or the bot never got going): say exactly that, no fake results.
  if (!report) {
    const errors = serverLog.split("\n").filter((l) => /ERROR|Exception|Could not load/.test(l)).slice(0, 10);
    report = { server: { started: /Done \(/.test(serverLog), errors }, tests: [] };
  }
  const body = { action: "report", report, server_log: serverLog, bot_log: read("bot.log") };
  try {
    const jarPath = read("jar.path").trim();
    if (jarPath && statSync(jarPath).size <= 2_000_000) { body.jar_base64 = readFileSync(jarPath).toString("base64"); body.jar_name = jarPath.split("/").pop(); }
  } catch { /* no jar to attach */ }
  await send(body);
} else {
  console.error("unknown action");
  process.exit(1);
}
