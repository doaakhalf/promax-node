import crypto from "crypto";
import { StreamClient } from "@stream-io/node-sdk";

/**
 * Video room helper. Provider is Stream Video when STREAM_API_KEY and
 * STREAM_API_SECRET are set. Jitsi is used only when ALLOW_JITSI_FALLBACK=true
 * (the offline demo); otherwise joining fails until Stream is configured.
 * Only this file knows about the provider.
 *
 * Recording, broadcasting, transcription and screen sharing are always OFF.
 */
const roomPrefix = () => process.env.VIDEO_ROOM_PREFIX || "promax-live";
const jitsiUrl = () => (process.env.VIDEO_BASE_URL || "https://meet.jit.si").replace(/\/+$/, "");
const CALL_TYPE = "default";
const MAX_TOKEN_TTL_SECONDS = 60 * 60;

const useStream = () => Boolean(process.env.STREAM_API_KEY && process.env.STREAM_API_SECRET);

let streamClient = null;
const getStream = () => {
  if (!streamClient) streamClient = new StreamClient(process.env.STREAM_API_KEY, process.env.STREAM_API_SECRET);
  return streamClient;
};

export const createRoomId = () => `${roomPrefix()}-${crypto.randomBytes(16).toString("hex")}`;

const SECURE_CALL_SETTINGS = {
  recording: { mode: "disabled" },
  broadcasting: { enabled: false },
  transcription: { mode: "disabled" },
  screensharing: { enabled: false },
  backstage: { enabled: false },
  // Session is 60 min and the room opens 10 min early; keep a small buffer.
  limits: { max_participants: 2, max_duration_seconds: 75 * 60 },
};

/**
 * What the mobile app needs to open the call. The room id is secret
 * (unguessable) and is only returned to the coach / athlete of that session.
 * Async because Stream needs the users + call to exist before a token is used.
 */
export const buildJoinPayload = async ({ roomId, userId, displayName, isCoach, coachId, athleteId, endAt }) => {
  const role = isCoach ? "coach" : "athlete";

  if (!useStream()) {
    // Jitsi is only for the offline demo. Never serve it by accident in production.
    if (process.env.ALLOW_JITSI_FALLBACK !== "true") {
      throw new Error(
        "Video provider is not configured: set STREAM_API_KEY and STREAM_API_SECRET"
      );
    }
    return {
      provider: "jitsi",
      serverUrl: jitsiUrl(),
      roomId,
      url: `${jitsiUrl()}/${roomId}`,
      displayName,
      role,
      config: {
        fileRecordingsEnabled: false,
        liveStreamingEnabled: false,
        localRecording: { disable: true },
        startWithAudioMuted: false,
        startWithVideoMuted: false,
        prejoinPageEnabled: false,
        disableInviteFunctions: true,
      },
      interfaceConfig: {
        TOOLBAR_BUTTONS: ["microphone", "camera", "hangup", "chat", "tileview", "fullscreen"],
      },
      secureScreenRequired: true,
    };
  }

  const client = getStream();
  const uid = String(userId);

  // The call must not outlive the session: cap it at the time left (+1 min).
  const secondsLeft = endAt ? Math.floor((new Date(endAt).getTime() - Date.now()) / 1000) : null;
  const callSettings = secondsLeft
    ? {
        ...SECURE_CALL_SETTINGS,
        limits: {
          ...SECURE_CALL_SETTINGS.limits,
          max_duration_seconds: Math.max(60, Math.min(SECURE_CALL_SETTINGS.limits.max_duration_seconds, secondsLeft + 60)),
        },
      }
    : SECURE_CALL_SETTINGS;
  const members = [coachId, athleteId].filter(Boolean).map((id) => ({ user_id: String(id), role: "call_member" }));

  await client.upsertUsers([{ id: uid, name: displayName || role, role: "user" }]);
  const call = client.video.call(CALL_TYPE, roomId);
  await call.getOrCreate({
    data: {
      created_by_id: uid,
      members: members.filter((m) => m.user_id === uid),
      settings_override: callSettings,
    },
  });
  // Only the two participants may ever be members of this call.
  const other = members.find((m) => m.user_id !== uid);
  if (other) {
    await client.upsertUsers([{ id: other.user_id, role: "user" }]).catch(() => {});
    await call.updateCallMembers({ update_members: [other, ...members.filter((m) => m.user_id === uid)] }).catch(() => {});
  }

  // Valid for at most one hour, and never past the end of the session.
  const untilEnd = endAt ? Math.floor((new Date(endAt).getTime() - Date.now()) / 1000) : MAX_TOKEN_TTL_SECONDS;
  const ttl = Math.max(60, Math.min(MAX_TOKEN_TTL_SECONDS, untilEnd));

  return {
    provider: "stream",
    apiKey: process.env.STREAM_API_KEY,
    callType: CALL_TYPE,
    callId: roomId,
    roomId,
    token: client.generateUserToken({ user_id: uid, validity_in_seconds: ttl }),
    user: { id: uid, name: displayName, role },
    displayName,
    role,
    secureScreenRequired: true,
  };
};

/**
 * Ends the call for everyone (kicks anyone still inside). Called once the
 * session time is over. Best effort: a missing / already ended call is fine.
 */
export const endCall = async (roomId) => {
  if (!useStream() || !roomId) return false;
  try {
    await getStream().video.call(CALL_TYPE, roomId).end();
    return true;
  } catch (err) {
    return false;
  }
};

// Stream stores times in nanoseconds; normalise to a Date (or null).
const toDate = (v) => {
  if (!v) return null;
  if (typeof v === "number") return new Date(v > 1e15 ? v / 1e6 : v > 1e12 ? v : v * 1000);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Provider-side facts about the call (when the room really started / ended).
 * Best effort: returns null when Stream is not configured or the call is gone.
 */
export const getCallSessionInfo = async (roomId) => {
  if (!useStream()) return null;
  try {
    const { call } = await getStream().video.call(CALL_TYPE, roomId).get();
    const startedAt = toDate(call.session?.started_at);
    const endedAt = toDate(call.session?.ended_at || call.ended_at);
    return {
      provider: "stream",
      startedAt,
      endedAt,
      durationSeconds: startedAt && endedAt ? Math.round((endedAt - startedAt) / 1000) : null,
      maxDurationSeconds: call.settings?.limits?.max_duration_seconds ?? null,
    };
  } catch (err) {
    return null;
  }
};
