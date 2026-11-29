// bot/lib.js
// The test runner. It knows nothing about Minecraft itself: everything it does goes through an "adapter" (see index.js),
// so the same code can be tested with a fake one. Rules it follows:
//  - A test that could not run is "blocked", never "passed".
//  - Every pass carries evidence (a chat line, a log line, a measured value).
//  - Plain checks are decided here. The AI is asked only when a chat message did not match word for word.

const lower = (s) => String(s ?? "").toLowerCase();
const r1 = (n) => Math.round(n * 10) / 10;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const strip = (n) => lower(n).replace(/^minecraft:/, "");
const fmt = (p) => `(${r1(p.x)}, ${r1(p.y)}, ${r1(p.z)})`;

export async function runPlan({ adapter, plan, ai, snapshot = () => {}, log = () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), deadline = Infinity }) {
  const endPos = { start: adapter.position() };
  const results = [];
  for (const test of plan.tests) {
    if (now() > deadline) {
      results.push({ id: test.id, status: "blocked", evidence: [], note: "The time limit was reached before this test ran.", duration_s: 0 });
      continue;
    }
    results.push(await runTest(test, { adapter, ai, snapshot, log, now, sleep, endPos }));
    endPos[test.id] = adapter.position();
  }
  return results;
}

async function runTest(test, ctx) {
  const { adapter, snapshot, log, now } = ctx;
  const t0 = now();
  const checks = [];
  let blocker = null;
  let since = adapter.chatLines().length; // chat lines before this index belong to earlier steps
  for (let i = 0; i < test.steps.length; i++) {
    const step = test.steps[i];
    snapshot({ test: test.id, step: i + 1, of: test.steps.length, type: step.type });
    log(`${test.id} step ${i + 1}: ${step.type}`);
    try {
      const out = await doStep(step, { ...ctx, test, since });
      if (out && out.since !== undefined) since = out.since;
      if (out && out.status) checks.push(out);
    } catch (e) {
      blocker = `Step ${i + 1} (${step.type}) could not run: ${e.message}`;
      break;
    }
  }
  const failed = checks.filter((c) => c.status === "failed");
  const blocked = checks.filter((c) => c.status === "blocked");
  let status, note = "";
  if (failed.length) { status = "failed"; note = failed[0].note || ""; }
  else if (blocker) { status = "blocked"; note = blocker; }
  else if (checks.length === 0) { status = "blocked"; note = "This test has no check, so nothing could be verified."; }
  else if (blocked.length) { status = "blocked"; note = blocked[0].note || ""; }
  else status = "passed";
  return { id: test.id, status, evidence: checks.flatMap((c) => c.evidence || []).slice(0, 8), note, duration_s: r1((now() - t0) / 1000) };
}

async function doStep(step, c) {
  const { adapter, sleep } = c;
  const act = async (fn) => { await fn(); await sleep(300); return { since: adapter.chatLines().length }; };
  switch (step.type) {
    case "chat_command": return act(() => adapter.chat(step.command));
    case "chat_say": return act(() => adapter.chat(step.text));
    case "move": return act(() => adapter.move(step.dx || 0, step.dz || 0));
    case "look_at": return act(() => adapter.lookAt(step.dx, step.dy, step.dz));
    case "place_block": return act(() => adapter.placeBlock(step.dx, step.dy, step.dz, step.item));
    case "break_block": return act(() => adapter.breakBlock(step.dx, step.dy, step.dz));
    case "use_item": return act(() => adapter.useItem(step.item));
    case "open_container": return act(() => adapter.openContainer(step.dx, step.dy, step.dz));
    case "wait": await sleep(step.seconds * 1000); return null;
    case "expect_chat": return expectChat(step, c);
    case "expect_position_near": {
      const o = c.endPos[step.origin];
      if (!o) return { status: "blocked", evidence: [], note: `There is no recorded position for "${step.origin}".` };
      const p = adapter.position(), d = dist(p, o);
      return d <= step.radius
        ? { status: "passed", evidence: [`position ${fmt(p)} is ${r1(d)} blocks from ${step.origin} ${fmt(o)} (allowed ${step.radius})`] }
        : { status: "failed", evidence: [`position ${fmt(p)} is ${r1(d)} blocks from ${step.origin} ${fmt(o)} (allowed ${step.radius})`], note: `The bot was ${r1(d)} blocks from ${step.origin}.` };
    }
    case "expect_inventory": {
      const n = adapter.inventoryCount(step.item);
      return n >= step.min
        ? { status: "passed", evidence: [`inventory holds ${n} ${step.item}`] }
        : { status: "failed", evidence: [`inventory holds ${n} ${step.item}, expected at least ${step.min}`], note: `Expected ${step.min} ${step.item}, found ${n}.` };
    }
    case "expect_block": {
      const name = adapter.blockName(step.dx, step.dy, step.dz);
      return strip(name) === strip(step.name)
        ? { status: "passed", evidence: [`block at offset (${step.dx}, ${step.dy}, ${step.dz}) is ${name}`] }
        : { status: "failed", evidence: [`block at offset (${step.dx}, ${step.dy}, ${step.dz}) is ${name}, expected ${step.name}`], note: `Found ${name}, expected ${step.name}.` };
    }
    case "read_server_log": {
      const line = adapter.serverLog().split("\n").find((l) => lower(l).includes(lower(step.contains)));
      if (step.should_exist === false) {
        return line ? { status: "failed", evidence: [`server log: ${line.trim().slice(0, 250)}`], note: "A line that should not appear was in the server log." } : { status: "passed", evidence: [`server log has no line containing "${step.contains}"`] };
      }
      return line ? { status: "passed", evidence: [`server log: ${line.trim().slice(0, 250)}`] } : { status: "failed", evidence: [`no server log line contains "${step.contains}"`], note: `The server log never showed "${step.contains}".` };
    }
    default: throw new Error(`unknown step type ${step.type}`);
  }
}

async function expectChat(step, c) {
  const { adapter, sleep, now } = c;
  const want = lower(step.contains);
  const end = now() + step.timeout_s * 1000;
  for (;;) {
    const hit = adapter.chatLines().slice(c.since).find((l) => lower(l).includes(want));
    if (hit) return { status: "passed", evidence: [`chat: '${hit.slice(0, 250)}'`] };
    if (now() >= end) break;
    await sleep(250);
  }
  // No word-for-word match. The AI may still see that the message is what the test meant, but it must quote what the bot saw.
  const seen = adapter.chatLines().slice(c.since).slice(-15);
  if (!hasAi(c)) return { status: "failed", evidence: [`no chat message contained "${step.contains}"`], note: `Expected a message containing "${step.contains}".` };
  const v = await c.ai({ test: { id: c.test.id, title: c.test.title }, step, observation: seen.length ? `Chat lines after the last action:\n${seen.join("\n")}` : "No chat messages arrived after the last action.", server_log_tail: adapter.serverLog().split("\n").slice(-25).join("\n") });
  if (v.verdict === "passed") return { status: "passed", evidence: [`chat/log: ${v.evidence}`] };
  if (v.verdict === "blocked") return { status: "blocked", evidence: [], note: v.reason || "The AI could not judge this step." };
  return { status: "failed", evidence: [v.evidence ? `observed: ${v.evidence}` : `no chat message contained "${step.contains}"`], note: v.reason || `Expected a message containing "${step.contains}".` };
}
const hasAi = (c) => typeof c.ai === "function";

// Lines of the server log that point at a problem (kept short; the full log is attached to the run).
export function serverErrors(log) {
  return log.split("\n").filter((l) => /\[ERROR\]|Exception|Could not load|Error occurred/.test(l)).map((l) => l.trim().slice(0, 300)).slice(0, 10);
}
