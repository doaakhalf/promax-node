// Local video-call smoke test for Stream. Run: npm run test:stream-call
// Uses the real videoRoomService, so it checks keys, call creation and tokens.
import http from "http";
import { createRoomId, buildJoinPayload } from "../services/videoRoomService.js";

const PORT = Number(process.env.PORT_TEST || 4310);
const roomId = createRoomId();
const coachId = "aaaaaaaaaaaaaaaaaaaaaaa1";
const athleteId = "aaaaaaaaaaaaaaaaaaaaaaa2";
const endAt = new Date(Date.now() + 60 * 60 * 1000);
const make = (userId, displayName, isCoach) =>
  buildJoinPayload({ roomId, userId, displayName, isCoach, coachId, athleteId, endAt });

const joins = { coach: await make(coachId, "Test Coach", true), athlete: await make(athleteId, "Test Athlete", false) };
if (joins.coach.provider !== "stream") {
  console.error("Stream keys missing: got provider =", joins.coach.provider);
  process.exit(1);
}

const page = (who) => `<!doctype html><meta charset=utf-8><title>Stream test: ${who}</title>
<style>body{font-family:system-ui;margin:16px}video{width:320px;background:#000;margin:4px;border-radius:8px}#log{white-space:pre;font-size:12px}</style>
<h3>You are: ${who}</h3><button id=leave>Leave</button> <button id=rejoin style="display:none">Rejoin</button><div id=v></div><div id=log></div>
<script type=module>
import { StreamVideoClient } from "https://esm.sh/@stream-io/video-client@1";
const j = ${JSON.stringify("__J__")};
const log = (m) => (document.getElementById("log").textContent += m + "\\n");
try {
  const client = new StreamVideoClient({ apiKey: j.apiKey, user: j.user, token: j.token });
  const call = client.call(j.callType, j.callId);
  await call.join({ create: false });
  log("joined " + j.callId);
  call.state.callingState$.subscribe((s) => log("callingState: " + s));
  call.camera.state.status$.subscribe((s) => log("camera: " + s));
  call.microphone.state.status$.subscribe((s) => log("mic: " + s));
  try { await call.camera.enable(); } catch (e) { log("CAMERA ERROR: " + (e.message || e)); }
  try { await call.microphone.enable(); } catch (e) { log("MIC ERROR: " + (e.message || e)); }
  client.on("error", (e) => log("client error: " + JSON.stringify(e)));
  call.on("call.ended", () => log("call ended by server"));
  const els = new Map();
  call.state.participants$.subscribe((ps) => {
    // Drop tiles of participants who left (closed tab / Leave).
    const live = new Set(ps.map((p) => p.sessionId));
    for (const [sid, v] of els) {
      if (!live.has(sid)) { v.remove(); els.delete(sid); log("participant left"); }
    }
    for (const p of ps) {
      if (els.has(p.sessionId)) continue;
      const v = document.createElement("video"); v.autoplay = true; v.playsInline = true; v.muted = p.isLocalParticipant;
      document.getElementById("v").append(v); els.set(p.sessionId, v);
      call.bindVideoElement(v, p.sessionId, "videoTrack");
      if (!p.isLocalParticipant) { const a = document.createElement("audio"); document.body.append(a); call.bindAudioElement(a, p.sessionId); }
      log("participant: " + p.name);
    }
  });
  document.getElementById("leave").onclick = async () => {
    try {
      log("leaving..."); await call.leave(); log("left");
      document.getElementById("v").innerHTML = ""; els.clear();
      document.getElementById("leave").style.display = "none";
      document.getElementById("rejoin").style.display = "";
    } catch (e) { log("LEAVE ERROR: " + (e.message || e)); }
  };
  document.getElementById("rejoin").onclick = async () => {
    try {
      log("rejoining...");
      await call.join({ create: false });
      await call.camera.enable(); await call.microphone.enable();
      document.getElementById("rejoin").style.display = "none";
      document.getElementById("leave").style.display = "";
      log("rejoined");
    } catch (e) { log("REJOIN ERROR: " + (e.message || e)); }
  };
} catch (e) { log("ERROR: " + (e.message || e)); }
</script>`;

http
  .createServer((req, res) => {
    const who = new URL(req.url, "http://x").searchParams.get("who");
    if (!joins[who]) {
      res.setHeader("content-type", "text/html");
      return res.end(`<h3>Open both:</h3><a href="/?who=coach" target=_blank>coach</a> | <a href="/?who=athlete" target=_blank>athlete</a>`);
    }
    res.setHeader("content-type", "text/html");
    res.end(page(who).replace('"__J__"', JSON.stringify(joins[who])));
  })
  .listen(PORT, () => {
    console.log(`Call created: ${roomId}`);
    console.log(`Open in two tabs (or one in incognito):\n  http://localhost:${PORT}/?who=coach\n  http://localhost:${PORT}/?who=athlete`);
  });
