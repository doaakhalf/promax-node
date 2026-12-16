// Fresh demo with ONE real live session starting in a few minutes (real clock).
// Run inside the sandbox: npm run live-call:setup
import fs from "node:fs";
import path from "node:path";
import * as flow from "./flow.mjs";
import { reset, setDemoTime } from "./stack.mjs";
import { RUNTIME_DIR } from "./config.mjs";

const ADD = process.argv.includes("--add");
const FILE = path.join(RUNTIME_DIR, "live-call.json");
// Date is faked inside the sandbox; performance.timeOrigin is the real clock.
const realNow = () => performance.timeOrigin + performance.now();
if (!ADD) {
  await reset();
  setDemoTime(new Date(realNow()).toISOString()); // demo clock = real clock
}

// Next quarter hour that is at least 2 minutes away.
const QUARTER = 15 * 60 * 1000;
const NOW = process.argv.includes("--now");
// --now: starts in ~1 minute (whole minute). Otherwise the next quarter hour.
const startAt = NOW
  ? new Date(Math.ceil((realNow() + 60 * 1000) / 60000) * 60000)
  : new Date(Math.ceil((realNow() + 2 * 60 * 1000) / QUARTER) * QUARTER);

if (!ADD) {
  await flow.liveEnableCoach(400);
  await flow.livePurchase("A", 8);
  await flow.liveConfirmPackage("A");
}
await flow.liveSetSlots([startAt.toISOString()]);
const info = await flow.liveCoachInfo("A");
const slot = info.slots.find((s) => new Date(s.startAt).getTime() === startAt.getTime());
if (!slot) throw new Error("Slot not found in coach info");
const session = await flow.liveBook("A", slot._id);

const previous = ADD && fs.existsSync(FILE) ? [].concat(JSON.parse(fs.readFileSync(FILE, "utf8"))) : [];
const entry = { sessionId: session.id, startAt: session.startAt, endAt: session.endAt };
fs.writeFileSync(FILE, JSON.stringify([...previous, entry], null, 2));
console.log(`Session ${session.id} starts at ${startAt.toISOString()}`);
