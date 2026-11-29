// bot/index.js
// QuarryTestBot: joins the local Paper server, runs test-plan.json with lib.js, and writes report.json.
// Environment: SERVER_LOG, MC_FIFO, CALLBACK_URL, BOT_AI_URL, TOKEN, RUN_ID, MAX_SECONDS. No AI key is ever present here:
// the bot asks QuarryAI (bot-ai) to judge a step, using the per-run token.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import mineflayer from "mineflayer";
import { Vec3 } from "vec3";
import { runPlan, serverErrors } from "./lib.js";

const { SERVER_LOG = "server.log", MC_FIFO = "server/cmd.fifo", CALLBACK_URL, BOT_AI_URL, TOKEN, RUN_ID } = process.env;
const MAX_SECONDS = Number(process.env.MAX_SECONDS || 240);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); try { appendFileSync("bot.log", line + "\n"); } catch { /* ignore */ } };
const readLog = () => (existsSync(SERVER_LOG) ? readFileSync(SERVER_LOG, "utf8") : "");
const plan = JSON.parse(readFileSync("test-plan.json", "utf8"));
const startedAt = Date.now();

const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ run_id: RUN_ID, ...body }) });
const consoleCmd = (c) => appendFileSync(MC_FIFO, c.replace(/^\//, "") + "\n");

function writeReport(tests, extraErrors = []) {
  const slog = readLog();
  writeFileSync("report.json", JSON.stringify({ server: { started: /Done \(/.test(slog), errors: [...extraErrors, ...serverErrors(slog)].slice(0, 10) }, tests }, null, 2));
}
const allBlocked = (why) => plan.tests.map((t) => ({ id: t.id, status: "blocked", evidence: [], note: why, duration_s: 0 }));

// ---- join the server
const bot = mineflayer.createBot({ host: "127.0.0.1", port: 25565, username: "QuarryTestBot", auth: "offline" });
const chat = [];
bot.on("messagestr", (m) => { if (m.trim()) chat.push(m); });
bot.on("kicked", (r) => log(`kicked: ${JSON.stringify(r)}`));
bot.on("error", (e) => log(`bot error: ${e.message}`));

let joined = false;
const joinTimeout = setTimeout(() => { if (!joined) { log("the bot could not join in time"); writeReport(allBlocked("The bot could not join the server in time (this Minecraft version may not be supported by the bot yet)."), []); process.exit(0); } }, 60_000);
await new Promise((resolve) => bot.once("spawn", resolve));
joined = true; clearTimeout(joinTimeout);
log(`spawned at ${bot.entity.position}`);

// ---- setup: op the bot and run the plan's setup commands from the server console
consoleCmd("op QuarryTestBot");
await sleep(1500);
for (const c of plan.setup?.commands_before ?? []) { consoleCmd(c); await sleep(400); }
consoleCmd("gamemode survival QuarryTestBot");
await sleep(3000); // let the chunks and the ground settle

// ---- the adapter lib.js uses
const base = bot.entity.position.floored();
const at = (dx, dy, dz) => base.offset(dx, dy, dz);
const find = (item) => bot.inventory.items().find((i) => i.name === item.replace(/^minecraft:/, ""));
const adapter = {
  chat: (t) => bot.chat(t),
  chatLines: () => chat,
  position: () => ({ x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }),
  serverLog: readLog,
  async move(dx, dz) {
    const target = bot.entity.position.offset(dx, 0, dz);
    const limit = Date.now() + 6000 + Math.hypot(dx, dz) * 400;
    bot.setControlState("forward", true); bot.setControlState("sprint", true);
    try {
      while (Date.now() < limit && Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z) > 1) {
        await bot.lookAt(new Vec3(target.x, bot.entity.position.y + 1.6, target.z), true); await sleep(100);
      }
    } finally { bot.setControlState("forward", false); bot.setControlState("sprint", false); }
    if (Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z) > 2) throw new Error("the bot could not walk there");
  },
  lookAt: (dx, dy, dz) => bot.lookAt(at(dx, dy, dz).offset(0.5, 0.5, 0.5), true),
  async placeBlock(dx, dy, dz, item) {
    const it = find(item); if (!it) throw new Error(`no ${item} in the inventory`);
    await bot.equip(it, "hand");
    const ref = bot.blockAt(at(dx, dy - 1, dz)); if (!ref || ref.name === "air") throw new Error("nothing to place the block on");
    await bot.placeBlock(ref, new Vec3(0, 1, 0));
  },
  async breakBlock(dx, dy, dz) { const b = bot.blockAt(at(dx, dy, dz)); if (!b || b.name === "air") throw new Error("there is no block to break"); await bot.dig(b); },
  async useItem(item) { const it = find(item); if (!it) throw new Error(`no ${item} in the inventory`); await bot.equip(it, "hand"); bot.activateItem(); },
  async openContainer(dx, dy, dz) { const b = bot.blockAt(at(dx, dy, dz)); if (!b) throw new Error("no container there"); const w = await bot.openContainer(b); w.close(); },
  inventoryCount: (item) => bot.inventory.items().filter((i) => i.name === item.replace(/^minecraft:/, "")).reduce((n, i) => n + i.count, 0),
  blockName: (dx, dy, dz) => bot.blockAt(at(dx, dy, dz))?.name ?? "unknown",
};

// ---- live snapshots (a small status payload every 2 seconds)
let current = {};
const timer = setInterval(() => {
  const p = bot.entity?.position;
  post(CALLBACK_URL, { action: "snapshot", live: { ...current, pos: p ? [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10, Math.round(p.z * 10) / 10] : null, health: bot.health, food: bot.food, chat: chat.slice(-5).map((s) => s.slice(0, 120)), elapsed_s: Math.round((Date.now() - startedAt) / 1000) } }).catch(() => {});
}, 2000);

const ai = async (req) => {
  try { const r = await post(BOT_AI_URL, req); return await r.json(); }
  catch { return { verdict: "blocked", reason: "Could not reach the AI judge.", evidence: "" }; }
};

const tests = await runPlan({ adapter, plan, ai, log, snapshot: (s) => { current = s; }, deadline: startedAt + MAX_SECONDS * 1000 });
clearInterval(timer);
writeReport(tests);
log(`done: ${tests.filter((t) => t.status === "passed").length}/${tests.length} passed`);
bot.quit();
setTimeout(() => process.exit(0), 500);
