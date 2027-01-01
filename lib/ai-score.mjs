// Pure Gemini AI song-scoring helpers (browser + Node safe, no Node-only imports).
// Handles request building, response validation/clamping, target selection,
// rubric blending (re-exported from derive.mjs), and UTC daily video-length budget tracking.

import { RUBRIC_ITEMS, GROUP_SONG_MIN_MEMBERS, effective, blendRubric } from "./derive.mjs";
import { RUBRIC_ANCHORS } from "./rubric-anchors.mjs";

export { blendRubric };

export const PROMPT_VERSION = 3;
export const DEFAULT_K = 5;
export const DEFAULT_DAILY_SECONDS = 25200; // 7 hours (under ~8h/day Gemini free-tier YouTube limit)
export const USAGE_RETENTION_DAYS = 7;
export const LONG_VIDEO_THRESHOLD_SEC = 720;
export const LONG_VIDEO_WINDOW_SEC = 600;
export const LONG_VIDEO_RETRY_OFFSET_SEC = 1200;
export const UNKNOWN_DURATION_ASSUMED_SEC = 300;

export const COUNTED_CATEGORIES = new Set(["solo_cover", "collab_cover", "live_special", "original"]);
export const ELIGIBLE_CATEGORIES = new Set([...COUNTED_CATEGORIES, "stream_song"]);

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const round1 = (x) => Math.round(x * 10) / 10;

const cmpDateDesc = (a, b) => {
  const pa = a.publishedAt ?? "";
  const pb = b.publishedAt ?? "";
  if (pa !== pb) return pa < pb ? 1 : -1;
  return a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0;
};

/** Whether a video's effective metadata qualifies for AI scoring (1-2 members, listed song, not deleted/private). */
export function isAiScoreEligible(video, override) {
  if (!video || video.status === "deleted" || video.status === "private") return false;
  const eff = effective(video, override);
  if (eff.excluded || eff.needsReview) return false;
  if (!ELIGIBLE_CATEGORIES.has(eff.category)) return false;
  return eff.members.length >= 1 && eff.members.length < GROUP_SONG_MIN_MEMBERS;
}

/** Long video (> 720s, or unknown duration for live_special) uses a 0s-600s clip window. */
export function isLongScoringVideo({ category, durationSec } = {}) {
  if (isNum(durationSec) && durationSec > LONG_VIDEO_THRESHOLD_SEC) return true;
  if (category === "live_special" && (!isNum(durationSec) || durationSec <= 0)) return true;
  return false;
}

/** Seconds sent to Gemini for daily budget accounting (600s window for long/live_special videos, durationSec else, 300s if unknown). */
export function estimateVideoRequestSeconds({ category, durationSec } = {}) {
  if (isLongScoringVideo({ category, durationSec })) return LONG_VIDEO_WINDOW_SEC;
  if (isNum(durationSec) && durationSec > 0) return durationSec;
  return UNKNOWN_DURATION_ASSUMED_SEC;
}

/** Normalize members input ([{ key, displayName }] or string[]) to [{ key, displayName }]. */
function normalizeMembers(members) {
  return (members ?? []).map((m) =>
    typeof m === "string" ? { key: m, displayName: m } : { key: m.key, displayName: m.displayName ?? m.key },
  );
}

/** Format full 10-item anchor guide (bands, observation points, misjudgments) from lib/rubric-anchors.mjs. */
function formatRubricGuide() {
  return RUBRIC_ITEMS.map((it, idx) => {
    const a = RUBRIC_ANCHORS[it.key];
    const bands = a.bands.map((b) => `    - ${b.range}: ${b.descriptor}`).join("\n");
    const obs = a.observationPoints.map((p, i) => `${i + 1}) ${p}`).join(" ");
    return [
      `${idx + 1}. ${it.key} (${it.label}, max ${it.max}, ${it.group})`,
      `  - 정의: ${a.definition}`,
      `  - 포함: ${a.include} / 제외: ${a.exclude}`,
      `  - 점수 구간:\n${bands}`,
      `  - 관찰 포인트: ${obs}`,
      `  - 흔한 오판: ${a.commonMisjudgments}`,
    ].join("\n");
  }).join("\n\n");
}

/**
 * Format an anonymized, spread subset (~5 rows) of memberRubric calibration scores,
 * excluding the member(s) currently being scored so the model cannot anchor on their prior.
 */
function formatCalibrationTable(calibration, excludeKeys = new Set()) {
  if (!calibration || typeof calibration !== "object") return "";
  const rows = [];
  for (const [key, entry] of Object.entries(calibration)) {
    if (excludeKeys.has(key)) continue;
    const items = entry?.items ?? entry;
    if (!items || !RUBRIC_ITEMS.every((it) => isNum(items[it.key]))) continue;
    const total = Math.round(RUBRIC_ITEMS.reduce((s, it) => s + items[it.key], 0) * 10) / 10;
    const vals = RUBRIC_ITEMS.map((it) => `${it.key} ${items[it.key]}`).join(", ");
    rows.push({ key, total, vals });
  }
  if (!rows.length) return "";
  rows.sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  let selected = rows;
  if (rows.length > 5) {
    const indices = [0, 1, 2, 3, 4].map((i) => Math.round((i * (rows.length - 1)) / 4));
    selected = indices.map((idx) => rows[idx]);
  }

  return [
    "Calibration scale reference (anonymized profiles on the exact same 100-point rubric scale; scored singer(s) excluded — use these solely to understand what scores on the scale represent, and do NOT copy or anchor on any single reference row):",
    ...selected.map((r, i) => `- Reference ${String.fromCharCode(65 + i)} (total ${r.total.toFixed(1)}): ${r.vals}`),
  ].join("\n");
}

/**
 * Build the Gemini v1beta generateContent request body for a single song video.
 * Passes the public YouTube URL via fileData, uses low media resolution (audio matters, not frames),
 * sets a videoMetadata window (default 0s-600s, or windowOffsetSec..+600s) for long videos (>720s or live_special with unknown duration),
 * and includes the full rubric anchor guide + optional memberRubric calibration table.
 */
export function buildScoringRequest({ videoId, title = "", members = [], category = "", durationSec = null, calibration = null, windowOffsetSec = 0 } = {}) {
  const memberList = normalizeMembers(members);
  const longVideo = isLongScoringVideo({ category, durationSec });
  const startSec = longVideo ? Math.max(0, Math.floor(Number(windowOffsetSec) || 0)) : 0;
  const endSec = longVideo ? startSec + LONG_VIDEO_WINDOW_SEC : 0;

  const filePart = {
    fileData: {
      fileUri: `https://www.youtube.com/watch?v=${videoId}`,
      mimeType: "video/*",
    },
    ...(longVideo
      ? { videoMetadata: { startOffset: `${startSec}s`, endOffset: `${endSec}s` } }
      : {}),
  };

  const memberLines = memberList.map((m) => `- "${m.key}": ${m.displayName}`).join("\n");
  const duetRule =
    memberList.length >= 2
      ? "This is a multi-singer song (duet). Identify and score EACH listed singer separately using their voice timbre, singing parts, title credits, or on-screen captions. If separating their voices is truly impossible, score the shared vocal performance for both members and set confidence to \"low\"."
      : "Score the listed singer based on their vocal performance in this video (set confidence to \"high\", \"medium\", or \"low\" depending on audio clarity).";

  const calibrationText = formatCalibrationTable(calibration, new Set(memberList.map((m) => m.key)));

  const promptText = [
    "You are an expert vocal evaluator. Listen carefully to the singing performance in this YouTube video and score each listed member on the 10-item vocal rubric.",
    "",
    `Video Title: ${title}`,
    `Category: ${category || "unknown"}`,
    longVideo
      ? (startSec === 0
          ? `Note: Only the first ${LONG_VIDEO_WINDOW_SEC}s window is provided.`
          : `Note: Only the ${startSec}s-${endSec}s window is provided.`)
      : "",
    "",
    "Members to score (use these exact keys):",
    memberLines,
    "",
    "Evaluation Rules (CRITICAL):",
    "- Judge ONLY the performance audible in this video.",
    "- Do NOT use prior knowledge of the singer's reputation or typical ability, and do NOT copy or anchor on any single calibration reference row.",
    "- Scores MUST reflect this specific recording's strengths and weaknesses; different songs by the same singer are expected to get different scores.",
    "- Use the full band range of the Rubric Anchor Guide across items (from <7.5 / <11.3 up to 9.5–10.0 / 14.3–15.0) rather than clustering near a single average.",
    "- For each member, output a short `rationale` string (Korean or English, <= 200 chars) citing concrete vocal evidence heard in this video.",
    "",
    "Rubric Anchor Guide (score each item from 0 to its max, up to 1 decimal place, strictly following the observable bands and avoiding the listed common misjudgments):",
    formatRubricGuide(),
    ...(calibrationText ? ["", calibrationText] : []),
    "",
    duetRule,
    "If the video contains no singing performance at all (e.g. pure talking, gaming, or announcement with no singing), set notSinging to true (you may omit members).",
    "Return JSON only matching the schema.",
  ]
    .filter((l) => l !== "")
    .join("\n");

  const itemsSchema = {
    type: "OBJECT",
    properties: Object.fromEntries(
      RUBRIC_ITEMS.map((it) => [it.key, { type: "NUMBER", minimum: 0, maximum: it.max }]),
    ),
    required: RUBRIC_ITEMS.map((it) => it.key),
  };

  const memberScoreSchema = {
    type: "OBJECT",
    properties: {
      items: itemsSchema,
      confidence: { type: "STRING", enum: ["high", "medium", "low"] },
      rationale: { type: "STRING" },
    },
    required: ["items", "confidence", "rationale"],
  };

  const responseSchema = {
    type: "OBJECT",
    properties: {
      notSinging: { type: "BOOLEAN" },
      members: {
        type: "OBJECT",
        properties: Object.fromEntries(memberList.map((m) => [m.key, memberScoreSchema])),
        required: memberList.map((m) => m.key),
      },
    },
    required: ["notSinging"],
  };

  return {
    contents: [
      {
        role: "user",
        parts: [filePart, { text: promptText }],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      mediaResolution: "MEDIA_RESOLUTION_LOW",
      responseSchema,
    },
  };
}

/** Extract parsed JSON payload from a raw Gemini generateContent envelope or direct JSON/object. */
function unwrapResponsePayload(json) {
  let payload = json;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch (e) {
      return { ok: false, error: `invalid JSON string: ${e.message}` };
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "response is not an object" };
  }
  if (Array.isArray(payload.candidates)) {
    const cand = payload.candidates[0];
    if (!cand) return { ok: false, error: "no candidates in response" };
    const parts = cand.content?.parts ?? [];
    const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
    if (!text) return { ok: false, error: `empty candidate text (finishReason: ${cand.finishReason ?? "unknown"})` };
    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    try {
      payload = JSON.parse(cleaned);
    } catch (e) {
      return { ok: false, error: `invalid candidate JSON: ${e.message}` };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, error: "candidate payload is not an object" };
    }
  }
  return { ok: true, payload };
}

/**
 * Parse, validate, clamp to [0, max], and round to 1 decimal a Gemini scoring response.
 * Accepts either a Gemini generateContent envelope or the parsed JSON payload directly.
 * @returns {{ ok: boolean, notSinging?: boolean, scores: Record<string, { items: object, confidence: string }> | null, error: string | null }}
 */
export function parseScoringResponse(json, members) {
  const unwrapped = unwrapResponsePayload(json);
  if (!unwrapped.ok) return { ok: false, scores: null, error: unwrapped.error };
  const { payload } = unwrapped;

  if (payload.notSinging === true) {
    return { ok: true, notSinging: true, scores: {}, error: null };
  }

  const expectedKeys = normalizeMembers(members).map((m) => m.key);
  if (!expectedKeys.length) return { ok: false, scores: null, error: "no expected members provided" };
  if (!payload.members || typeof payload.members !== "object" || Array.isArray(payload.members)) {
    return { ok: false, scores: null, error: "missing members object" };
  }

  const scores = {};
  for (const key of expectedKeys) {
    const entry = payload.members[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, scores: null, error: `missing member: ${key}` };
    }
    const rawItems = entry.items;
    if (!rawItems || typeof rawItems !== "object" || Array.isArray(rawItems)) {
      return { ok: false, scores: null, error: `missing items for member: ${key}` };
    }
    const items = {};
    for (const it of RUBRIC_ITEMS) {
      const val = rawItems[it.key];
      if (!isNum(val)) {
        return { ok: false, scores: null, error: `invalid number for ${key}.${it.key}` };
      }
      const clamped = Math.min(it.max, Math.max(0, val));
      items[it.key] = round1(clamped);
    }
    const confidence =
      entry.confidence === "high" || entry.confidence === "medium" || entry.confidence === "low"
        ? entry.confidence
        : "medium";
    const rawRationale = typeof entry.rationale === "string" ? entry.rationale.trim() : "";
    const rationale = rawRationale ? rawRationale.slice(0, 200) : undefined;
    scores[key] = {
      items,
      confidence,
      ...(rationale !== undefined ? { rationale } : {}),
    };
  }

  return { ok: true, notSinging: false, scores, error: null };
}

const isCurrentVersion = (v) => v === PROMPT_VERSION || v === "import-v1";

/**
 * Pick eligible songs not yet scored with the current PROMPT_VERSION (and not skipped under current PROMPT_VERSION).
 * Priority: counted categories first, then stream_song; within each tier, greedy round-robin
 * fewest-scored-member-first (ties broken by publishedAt DESC, then videoId ASC).
 */
export function pickScoreTargets(videos, overrides, lock, aiScores, { limit } = {}) {
  const vMap = videos?.videos ?? videos ?? {};
  const ovMap = overrides?.videos ?? overrides ?? {};
  const aiMap = aiScores?.videos ?? {};
  const cutoffMs = aiScores?.scoreSince ? Date.parse(aiScores.scoreSince) : NaN;
  const memberMap = new Map(
    (lock?.channels ?? []).filter((c) => c.type === "member").map((c) => [c.key, c]),
  );

  const scoredCounts = new Map();
  const candidates = [];
  for (const [id, v] of Object.entries(vMap)) {
    const videoId = v?.videoId ?? id;
    const ov = ovMap[videoId];
    if (!isAiScoreEligible(v, ov)) continue;

    const eff = effective(v, ov);
    const existing = aiMap[videoId];
    if (existing && !existing.skipped && existing.members) {
      for (const m of eff.members) {
        const mem = existing.members[m];
        if (!mem?.items) continue;
        const ver = mem.promptVersion ?? existing.promptVersion;
        if (isCurrentVersion(ver)) {
          scoredCounts.set(m, (scoredCounts.get(m) ?? 0) + 1);
        }
      }
    }

    if (Number.isFinite(cutoffMs)) {
      const seenMs = v?.firstSeenAt ? Date.parse(v.firstSeenAt) : NaN;
      if (!Number.isFinite(seenMs) || seenMs <= cutoffMs) continue;
    }

    if (existing?.skipped) {
      const canRetryWindow =
        existing.skipped === "not_singing" &&
        !existing.retriedWindow &&
        isLongScoringVideo({ category: eff.category, durationSec: isNum(v.durationSec) ? v.durationSec : null });
      if (existing.promptVersion === PROMPT_VERSION && !canRetryWindow) continue;
    } else if (existing?.members) {
      const allCovered = eff.members.every((m) => {
        const mem = existing.members[m];
        if (!mem?.items) return false;
        const ver = mem.promptVersion ?? existing.promptVersion;
        return isCurrentVersion(ver);
      });
      if (allCovered) continue;
    }

    candidates.push({
      videoId,
      title: v.title ?? "",
      category: eff.category,
      members: eff.members.map((k) => ({ key: k, displayName: memberMap.get(k)?.displayName ?? k })),
      publishedAt: v.publishedAt ?? null,
      durationSec: isNum(v.durationSec) ? v.durationSec : null,
      _tier: COUNTED_CATEGORIES.has(eff.category) ? 0 : 1,
    });
  }

  const hasLimit = limit !== undefined && limit !== null;
  const maxTargets = hasLimit ? Math.max(0, Math.floor(Number(limit) || 0)) : Infinity;
  if (maxTargets === 0) return [];

  const tier0 = candidates.filter((c) => c._tier === 0).sort(cmpDateDesc);
  const tier1 = candidates.filter((c) => c._tier === 1).sort(cmpDateDesc);

  const ordered = [];
  for (const tierList of [tier0, tier1]) {
    const remaining = [...tierList];
    while (remaining.length > 0 && ordered.length < maxTargets) {
      let bestIdx = 0;
      let bestMin = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        let minCount = Infinity;
        for (const m of remaining[i].members) {
          const c = scoredCounts.get(m.key) ?? 0;
          if (c < minCount) minCount = c;
        }
        if (minCount < bestMin) {
          bestMin = minCount;
          bestIdx = i;
          if (bestMin === 0) break;
        }
      }
      const [picked] = remaining.splice(bestIdx, 1);
      for (const m of picked.members) {
        scoredCounts.set(m.key, (scoredCounts.get(m.key) ?? 0) + 1);
      }
      const { _tier, ...clean } = picked;
      ordered.push(clean);
    }
    if (ordered.length >= maxTargets) break;
  }

  return ordered;
}

// ---------------------------------------------------------------- daily UTC budget helpers

export function utcDayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return d.toISOString().slice(0, 10);
}

/** Keep only the last `keepDays` UTC days relative to `todayKey` (sorted chronologically). */
export function pruneUsage(usage, todayKey, keepDays = USAGE_RETENTION_DAYS) {
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(todayMs)) return {};
  const cutoffKey = new Date(todayMs - (keepDays - 1) * 86400e3).toISOString().slice(0, 10);
  const out = {};
  for (const k of Object.keys(usage ?? {}).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
    if (k < cutoffKey) continue;
    const u = usage[k];
    const seconds = isNum(u?.seconds) && u.seconds >= 0 ? u.seconds : 0;
    const requests = isNum(u?.requests) && u.requests >= 0 ? u.requests : 0;
    out[k] = { seconds, requests };
  }
  return out;
}

export function canSpendBudget(usage, todayKey, addSeconds, dailyLimitSeconds = DEFAULT_DAILY_SECONDS) {
  const used = isNum(usage?.[todayKey]?.seconds) ? usage[todayKey].seconds : 0;
  return used + addSeconds <= dailyLimitSeconds;
}

export function recordUsage(usage, todayKey, addSeconds, keepDays = USAGE_RETENTION_DAYS) {
  const pruned = pruneUsage(usage, todayKey, keepDays);
  const prev = pruned[todayKey] ?? { seconds: 0, requests: 0 };
  pruned[todayKey] = {
    seconds: prev.seconds + addSeconds,
    requests: prev.requests + 1,
  };
  return pruneUsage(pruned, todayKey, keepDays);
}

// ---------------------------------------------------------------- stable serialization

function canonicalMemberEntry(entry) {
  const items = {};
  for (const it of RUBRIC_ITEMS) {
    if (entry?.items && it.key in entry.items) items[it.key] = entry.items[it.key];
  }
  const rawRationale = typeof entry?.rationale === "string" ? entry.rationale.trim() : "";
  const rationale = rawRationale ? rawRationale.slice(0, 200) : "";
  return {
    items,
    confidence: entry?.confidence ?? "medium",
    ...(rationale ? { rationale } : {}),
    ...(entry?.scoredAt ? { scoredAt: entry.scoredAt } : {}),
    ...(entry?.model ? { model: entry.model } : {}),
    ...(entry?.promptVersion != null ? { promptVersion: entry.promptVersion } : {}),
  };
}

function canonicalVideoEntry(entry) {
  if (entry?.skipped) {
    return {
      scoredAt: entry.scoredAt,
      ...(entry.promptVersion != null ? { promptVersion: entry.promptVersion } : {}),
      skipped: entry.skipped,
      ...(entry.retriedWindow ? { retriedWindow: true } : {}),
      ...(entry.failCount != null ? { failCount: entry.failCount } : {}),
    };
  }
  if (!entry?.members && entry?.failCount != null) {
    return {
      ...(entry.promptVersion != null ? { promptVersion: entry.promptVersion } : {}),
      failCount: entry.failCount,
      ...(entry.lastErrorAt ? { lastErrorAt: entry.lastErrorAt } : {}),
    };
  }
  const members = {};
  for (const m of Object.keys(entry?.members ?? {}).sort()) {
    members[m] = canonicalMemberEntry(entry.members[m]);
  }
  return {
    scoredAt: entry.scoredAt,
    model: entry.model,
    promptVersion: entry.promptVersion,
    members,
  };
}

export function serializeAiScoresDoc({ schemaVersion = 1, model, promptVersion = PROMPT_VERSION, scoreSince = null, updatedAt = null, usage = {}, videos = {} } = {}) {
  const sortedVideos = {};
  for (const id of Object.keys(videos).sort()) {
    sortedVideos[id] = canonicalVideoEntry(videos[id]);
  }
  const sortedUsage = {};
  for (const day of Object.keys(usage ?? {}).sort()) {
    const u = usage[day];
    sortedUsage[day] = { seconds: u?.seconds ?? 0, requests: u?.requests ?? 0 };
  }
  const doc = {
    schemaVersion,
    model,
    promptVersion,
    ...(scoreSince != null ? { scoreSince } : {}),
    updatedAt,
    usage: sortedUsage,
    videos: sortedVideos,
  };
  return JSON.stringify(doc, null, 2) + "\n";
}
