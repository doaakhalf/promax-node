// Serves a join page for the demo session, using REAL Stream video.
// Joins/leaves go through the demo API (so the admin call report is filled in).
// Run outside the sandbox: npm run live-call
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import * as flow from "./flow.mjs";
import { RUNTIME_DIR } from "./config.mjs";
import { buildJoinPayload } from "../services/videoRoomService.js";

const PORT = 4311;
const sessions = [].concat(JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "live-call.json"), "utf8")));
const pick = (url) => sessions[Number(url.searchParams.get("s") ?? sessions.length - 1)] || sessions[sessions.length - 1];
const st = () => flow.state();
const who = (w) =>
  w === "coach"
    ? { key: "coach", id: st().coach.id, name: "Coach", isCoach: true }
    : { key: "A", id: st().athletes.A.id, name: st().athletes.A.name || "Athlete", isCoach: false };

const page = (w, n) => `<!doctype html><meta charset=utf-8><title>Live session: ${w}</title>
<style>body{font-family:system-ui;margin:16px}video{width:320px;background:#000;margin:4px;border-radius:8px}#log{white-space:pre;font-size:12px}button{font-size:16px;margin-right:6px}</style>
<h3>You are: ${w}</h3>
<button id=join>Join</button><button id=leave style="display:none">Leave</button><div id=v></div><div id=log></div>
<script type=module>
import { StreamVideoClient } from "https://esm.sh/@stream-io/video-client@1";
const W = ${JSON.stringify(w)};
const log = (m) => (document.getElementById("log").textContent += m + "\\n");
let call = null, client = null; const els = new Map();
const api = async (path) => { const r = await fetch(path + "?who=" + W + "&s=" + ${n}, { method: "POST" }); const j = await r.json(); if (!r.ok) throw new Error(j.message || r.status); return j; };
const show = (joined) => {
  document.getElementById("join").style.display = joined ? "none" : "";
  document.getElementById("leave").style.display = joined ? "" : "none";
};
document.getElementById("join").onclick = async () => {
  try {
    const j = await api("/api/join");
    document.getElementById("join").textContent = "Rejoin";
    client = client || new StreamVideoClient({ apiKey: j.apiKey, user: j.user, token: j.token });
    call = client.call(j.callType, j.callId);
    call.state.participants$.subscribe((ps) => {
      const live = new Set(ps.map((p) => p.sessionId));
      for (const [sid, v] of els) if (!live.has(sid)) { v.remove(); els.delete(sid); }
      for (const p of ps) {
        if (els.has(p.sessionId)) continue;
        const v = document.createElement("video"); v.autoplay = true; v.playsInline = true; v.muted = p.isLocalParticipant;
        document.getElementById("v").append(v); els.set(p.sessionId, v);
        call.bindVideoElement(v, p.sessionId, "videoTrack");
        if (!p.isLocalParticipant) { const a = document.createElement("audio"); document.body.append(a); call.bindAudioElement(a, p.sessionId); }
      }
    });
    await call.join({ create: false });
    await call.camera.enable(); await call.microphone.enable();
    show(true); log("joined");
  } catch (e) { log("JOIN ERROR: " + (e.message || e)); }
};
document.getElementById("leave").onclick = async () => {
  try {
    await call.leave(); await api("/api/leave");
    document.getElementById("v").innerHTML = ""; els.clear(); show(false); log("left");
  } catch (e) { log("LEAVE ERROR: " + (e.message || e)); }
};
</script>`;

const json = (res, code, body) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const w = url.searchParams.get("who");
    const info = pick(url);
    const n = sessions.indexOf(info);
    try {
      if (url.pathname === "/api/join" && req.method === "POST") {
        const me = who(w);
        const out = await flow.liveJoin(me.key, info.sessionId); // records presence in the demo
        const payload = await buildJoinPayload({
          roomId: out.join.roomId,
          userId: me.id,
          displayName: me.name,
          isCoach: me.isCoach,
          coachId: st().coach.id,
          athleteId: st().athletes.A.id,
          endAt: info.endAt,
        });
        return json(res, 200, payload);
      }
      if (url.pathname === "/api/leave" && req.method === "POST") {
        await flow.liveLeave(who(w).key, info.sessionId);
        return json(res, 200, { ok: true });
      }
      if (w === "coach" || w === "athlete") {
        res.setHeader("content-type", "text/html");
        return res.end(page(w, n));
      }
      res.setHeader("content-type", "text/html");
      res.end(
        sessions
          .map((x, i) => `<h3>Session ${i + 1}: ${x.startAt}</h3><p><a href="/?who=coach&s=${i}" target=_blank>Join as coach</a><br><a href="/?who=athlete&s=${i}" target=_blank>Join as athlete</a></p>`)
          .join("")
      );
    } catch (e) {
      json(res, 400, { message: e.message });
    }
  })
  .listen(PORT, () => {
    sessions.forEach((x, i) => {
      console.log(`Session ${i + 1} starts ${x.startAt} (joining opens 10 min before)`);
      console.log(`  Coach:   http://localhost:${PORT}/?who=coach&s=${i}`);
      console.log(`  Athlete: http://localhost:${PORT}/?who=athlete&s=${i}`);
    });
  });
