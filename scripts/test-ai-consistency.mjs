#!/usr/bin/env node
// Read-only AI scoring consistency benchmark (writes ZERO files).
// Evaluates already-scored official songs 3 ways via Gemini:
//   (a) normal request, (b) title-blind (title: ""), and (c) repeat unchanged.
//
// Usage: node scripts/test-ai-consistency.mjs [--limit 5]
// Env: GEMINI_API_KEY (required to call API; exits cleanly with code 0 if unset)
//      GEMINI_MODEL (default "gemini-2.5-flash")

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { redactKey } from "../lib/collector.mjs";
import { COUNTED_CATEGORIES, buildScoringRequest, parseScoringResponse } from "../lib/ai-score.mjs";
import { RUBRIC_ITEMS, effective, isGroupSong } from "../lib/derive.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VIDEOS_PATH = path.join(ROOT, "data", "videos.json");
const OVERRIDES_PATH = path.join(ROOT, "data", "overrides.json");
const LOCK_PATH = path.join(ROOT, "data", "channels-lock.json");
const RATINGS_PATH = path.join(ROOT, "data", "ratings.json");
const AI_SCORES_PATH = path.join(ROOT, "data", "ai-scores.json");

const DEFAULT_MODEL = "gemini-2.5-flash";
const DEFAULT_LIMIT = 5;

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const hasAllItems = (items) => !!items && RUBRIC_ITEMS.every((it) => isNum(items[it.key]));
const sumItems = (items) => Math.round(RUBRIC_ITEMS.reduce((s, it) => s + items[it.key], 0) * 10) / 10;
const fmtDelta = (d) => (d === null ? "n/a" : `${d >= 0 ? "+" : ""}${d.toFixed(1)}`);

export function parseArgs(argv) {
  const o = { limit: DEFAULT_LIMIT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--limit") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) o.limit = Math.floor(n);
    } else if (a.startsWith("--limit=")) {
      const n = Number(a.split("=")[1]);
      if (Number.isFinite(n) && n >= 0) o.limit = Math.floor(n);
    } else {
      console.warn(`[warn] unknown option ignored: ${a}`);
    }
  }
  return o;
}

async function readJson(p, fallback) {
  try {
    return JSON.parse((await readFile(p, "utf8")).replace(/^\uFEFF/, ""));
  } catch (e) {
    if (fallback !== undefined && e?.code === "ENOENT") return fallback;
    throw e;
  }
}

export function pickBenchmarkTargets(videos, overrides, lock, aiScores, limit = DEFAULT_LIMIT) {
  const vMap = videos?.videos ?? {};
  const ovMap = overrides?.videos ?? {};
  const aiMap = aiScores?.videos ?? {};
  const memberMap = new Map(
    (lock?.channels ?? []).filter((c) => c.type === "member").map((c) => [c.key, c]),
  );

  const candidates = [];
  for (const [id, v] of Object.entries(vMap)) {
    const videoId = v?.videoId ?? id;
    if (!v || v.status === "deleted" || v.status === "private") continue;
    const eff = effective(v, ovMap[videoId]);
    if (eff.excluded || eff.needsReview || !COUNTED_CATEGORIES.has(eff.category)) continue;
    if (eff.members.length < 1 || isGroupSong(eff.members)) continue;

    const ai = aiMap[videoId];
    if (!ai || ai.skipped || !ai.members) continue;
    if (!eff.members.every((m) => hasAllItems(ai.members[m]?.items))) continue;

    candidates.push({
      videoId,
      title: v.title ?? "",
      category: eff.category,
      publishedAt: v.publishedAt ?? null,
      durationSec: isNum(v.durationSec) ? v.durationSec : null,
      members: eff.members.map((k) => ({ key: k, displayName: memberMap.get(k)?.displayName ?? k })),
      existingMembers: ai.members,
    });
  }

  candidates.sort((a, b) => {
    const pa = a.publishedAt ?? "";
    const pb = b.publishedAt ?? "";
    if (pa !== pb) return pa < pb ? 1 : -1;
    return a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0;
  });

  return candidates.slice(0, Math.max(0, limit));
}

async function callGemini({ apiKey, model, body, fetchImpl = fetch }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    if (res.status !== 200) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    return await res.json();
  } catch (e) {
    throw new Error(redactKey(e?.message ?? String(e), apiKey));
  }
}

async function evaluateVariant({ apiKey, model, target, title, calibration }) {
  const body = buildScoringRequest({
    videoId: target.videoId,
    title,
    members: target.members,
    category: target.category,
    durationSec: target.durationSec,
    calibration,
  });
  const json = await callGemini({ apiKey, model, body });
  const parsed = parseScoringResponse(json, target.members);
  if (!parsed.ok) throw new Error(parsed.error);
  if (parsed.notSinging) throw new Error("model returned notSinging=true");
  return parsed.scores;
}

function summarizeDrifts(values) {
  if (!values.length) return { n: 0, mae: null, maxDrift: null };
  const abs = values.map((v) => Math.abs(v));
  const mae = abs.reduce((s, v) => s + v, 0) / abs.length;
  const maxDrift = Math.max(...abs);
  return { n: abs.length, mae, maxDrift };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    console.log("GEMINI_API_KEY is not set; skipping AI consistency benchmark.");
    console.log("To run (read-only, writes zero files):");
    console.log("  GEMINI_API_KEY=<your-key> node scripts/test-ai-consistency.mjs [--limit 5]");
    return;
  }

  const model = (process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const [videos, overrides, lock, ratings, aiScores] = await Promise.all([
    readJson(VIDEOS_PATH),
    readJson(OVERRIDES_PATH, { schemaVersion: 1, videos: {} }),
    readJson(LOCK_PATH),
    readJson(RATINGS_PATH, { memberRubric: {} }),
    readJson(AI_SCORES_PATH, { schemaVersion: 1, videos: {} }),
  ]);

  const calibration = ratings?.memberRubric ?? null;
  const targets = pickBenchmarkTargets(videos, overrides, lock, aiScores, opts.limit);
  if (!targets.length) {
    console.log("No already-scored official songs found in data/ai-scores.json.");
    return;
  }

  console.log(`== AI consistency benchmark (model: ${model}, songs: ${targets.length}, read-only) ==`);
  console.log("videoId     | member           | stored | (a) norm | (b) blind | (c) repeat | d(a-st) | d(b-a) | d(c-a)");
  console.log("------------|------------------|--------|----------|-----------|------------|---------|--------|-------");

  const normVsStored = [];
  const blindVsNorm = [];
  const repeatVsNorm = [];

  for (const t of targets) {
    let norm = null;
    let blind = null;
    let repeat = null;
    try {
      norm = await evaluateVariant({ apiKey, model, target: t, title: t.title, calibration });
      blind = await evaluateVariant({ apiKey, model, target: t, title: "", calibration });
      repeat = await evaluateVariant({ apiKey, model, target: t, title: t.title, calibration });
    } catch (e) {
      console.log(`${t.videoId} | ERROR: ${redactKey(e?.message ?? String(e), apiKey)}`);
      continue;
    }

    for (const m of t.members) {
      const storedTotal = sumItems(t.existingMembers[m.key].items);
      const aTotal = sumItems(norm[m.key].items);
      const bTotal = sumItems(blind[m.key].items);
      const cTotal = sumItems(repeat[m.key].items);
      const dNormStored = aTotal - storedTotal;
      const dBlindNorm = bTotal - aTotal;
      const dRepeatNorm = cTotal - aTotal;

      normVsStored.push(dNormStored);
      blindVsNorm.push(dBlindNorm);
      repeatVsNorm.push(dRepeatNorm);

      console.log(
        `${t.videoId.padEnd(11)} | ${m.key.slice(0, 16).padEnd(16)} | ` +
        `${storedTotal.toFixed(1).padStart(6)} | ${aTotal.toFixed(1).padStart(8)} | ` +
        `${bTotal.toFixed(1).padStart(9)} | ${cTotal.toFixed(1).padStart(10)} | ` +
        `${fmtDelta(dNormStored).padStart(7)} | ${fmtDelta(dBlindNorm).padStart(6)} | ${fmtDelta(dRepeatNorm).padStart(6)}`,
      );
    }
  }

  console.log("");
  console.log("Summary (total rubric points, 0-100 scale):");
  console.log("Comparison               | N  | MAE   | Max Drift");
  console.log("-------------------------|----|-------|----------");
  for (const [label, vals] of [
    ["(a) Normal vs Stored", normVsStored],
    ["(b) Title-blind vs (a)", blindVsNorm],
    ["(c) Repeat vs (a)", repeatVsNorm],
  ]) {
    const s = summarizeDrifts(vals);
    const maeStr = s.mae === null ? "n/a  " : s.mae.toFixed(2).padStart(5);
    const maxStr = s.maxDrift === null ? "n/a      " : s.maxDrift.toFixed(2).padStart(9);
    console.log(`${label.padEnd(24)} | ${String(s.n).padStart(2)} | ${maeStr} | ${maxStr}`);
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((e) => {
    console.error("fatal:", redactKey(e?.message ?? String(e), process.env.GEMINI_API_KEY || ""));
    process.exit(1);
  });
}
