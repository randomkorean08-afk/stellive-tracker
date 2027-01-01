import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PROMPT_VERSION,
  isAiScoreEligible,
  buildScoringRequest,
  parseScoringResponse,
  blendRubric,
  pickScoreTargets,
  serializeAiScoresDoc,
  estimateVideoRequestSeconds,
  canSpendBudget,
  recordUsage,
  pruneUsage,
  utcDayKey,
} from "../lib/ai-score.mjs";
import {
  RUBRIC_ITEMS,
  MIN_CALIBRATION_MEMBERS,
  MIN_CALIBRATION_SONGS,
  MAX_CALIBRATION_SCALE,
  computeAiCalibration,
  deriveAll,
} from "../lib/derive.mjs";
import { RUBRIC_ANCHORS } from "../lib/rubric-anchors.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";
import { readJson } from "./load.mjs";

const channels = readJson("data/channels-lock.json");
const videos = readJson("data/videos.json");
const overrides = readJson("data/overrides.json");
const ratings = readJson("data/ratings.json");
const baseline = readJson("data/baseline/baseline-2026-11-17.json");
const realAiScores = readJson("data/ai-scores.json");

const sampleItems = (v = 8.0) => ({
  vocalization: Math.min(15, v + 4),
  pitch: v,
  rhythm: v,
  range: v,
  volume: v,
  tone: v,
  technique: v,
  expression: v,
  breath: v,
  live: Math.min(5, v / 2),
});

test("buildScoringRequest: YouTube fileData, generationConfig, schema, long-video offsets, full anchors, and calibration", () => {
  assert.equal(PROMPT_VERSION, 3);
  const shortReq = buildScoringRequest({
    videoId: "R_B4tmy2DVA",
    title: "출항 Cover",
    members: [{ key: "akane-lize", displayName: "아카네 리제" }],
    category: "solo_cover",
    durationSec: 245,
    calibration: ratings.memberRubric,
  });
  const part0 = shortReq.contents[0].parts[0];
  assert.deepEqual(part0.fileData, {
    fileUri: "https://www.youtube.com/watch?v=R_B4tmy2DVA",
    mimeType: "video/*",
  });
  assert.equal(part0.videoMetadata, undefined, "short video has no startOffset/endOffset");
  assert.equal(shortReq.generationConfig.temperature, 0);
  assert.equal(shortReq.generationConfig.responseMimeType, "application/json");
  assert.equal(shortReq.generationConfig.mediaResolution, "MEDIA_RESOLUTION_LOW");
  // notSinging:true must not force dummy member scores
  assert.deepEqual(shortReq.generationConfig.responseSchema.required, ["notSinging"]);
  assert.deepEqual(shortReq.generationConfig.responseSchema.properties.members.required, ["akane-lize"]);
  const lizeSchema = shortReq.generationConfig.responseSchema.properties.members.properties["akane-lize"];
  assert.deepEqual(lizeSchema.properties.items.required, RUBRIC_ITEMS.map((i) => i.key));
  assert.equal(lizeSchema.properties.rationale.type, "STRING");
  assert.ok(lizeSchema.required.includes("rationale"));

  // Prompt contains anti-anchoring instructions, full anchor bands, observation points, common misjudgments,
  // and an anonymized, spread calibration table that excludes the scored member(s) and leaks no member names/keys.
  const promptText = shortReq.contents[0].parts[1].text;
  assert.match(promptText, /Judge ONLY the performance/i);
  assert.match(promptText, /Do NOT use prior knowledge/i);
  assert.match(promptText, /different songs by the same singer are expected to get different scores/i);
  assert.match(promptText, /full band range/i);
  assert.match(promptText, /rationale/i);

  for (const it of RUBRIC_ITEMS) {
    const anchor = RUBRIC_ANCHORS[it.key];
    for (const band of anchor.bands) {
      assert.ok(promptText.includes(band.range) && promptText.includes(band.descriptor), `missing band ${it.key} ${band.range}`);
    }
    assert.ok(promptText.includes(anchor.commonMisjudgments), `missing misjudgment for ${it.key}`);
  }
  assert.ok(promptText.includes("스튜디오 보정 편향") && promptText.includes("믹싱 게인 편향"));

  const calStart = promptText.indexOf("Calibration scale reference");
  const calEnd = promptText.indexOf("\nScore the listed singer");
  assert.ok(calStart > 0 && calEnd > calStart, "calibration section present");
  const calSection = promptText.slice(calStart, calEnd);
  const calRows = calSection.split("\n").filter((l) => l.startsWith("- Reference "));
  assert.equal(calRows.length, 5, "keeps ~5 spread calibration rows");
  assert.ok(!calSection.includes("(total 95.8)"), "excluded scored member akane-lize (95.8) from calibration table");
  for (const ch of channels.channels.filter((c) => c.type === "member")) {
    assert.ok(!calSection.includes(ch.key), `calibration table must not contain member key ${ch.key}`);
    assert.ok(!calSection.includes(ch.displayName), `calibration table must not contain member name ${ch.displayName}`);
  }

  // Long video (> 720s) gets 0s-600s videoMetadata, and duet excludes both scored members from calibration
  const longReq = buildScoringRequest({
    videoId: "LongVid1234",
    title: "긴 커버",
    members: [
      { key: "akane-lize", displayName: "아카네 리제" },
      { key: "shirayuki-hina", displayName: "시라유키 히나" },
    ],
    category: "collab_cover",
    durationSec: 900,
    calibration: ratings.memberRubric,
  });
  assert.deepEqual(longReq.contents[0].parts[0].videoMetadata, { startOffset: "0s", endOffset: "600s" });
  const longText = longReq.contents[0].parts[1].text;
  assert.match(longText, /confidence.*low/i);
  const duetCalStart = longText.indexOf("Calibration scale reference");
  const duetCalEnd = longText.indexOf("\nThis is a multi-singer song");
  const duetCalSection = longText.slice(duetCalStart, duetCalEnd);
  assert.ok(!duetCalSection.includes("(total 95.8)") && !duetCalSection.includes("(total 91.5)"), "duet excludes both scored members");
  for (const ch of channels.channels.filter((c) => c.type === "member")) {
    assert.ok(!duetCalSection.includes(ch.key), `duet calibration table must not contain ${ch.key}`);
    assert.ok(!duetCalSection.includes(ch.displayName), `duet calibration table must not contain ${ch.displayName}`);
  }

  // live_special with unknown duration gets 0s-600s window
  const liveReq = buildScoringRequest({
    videoId: "LiveVid1234",
    title: "3D 라이브",
    members: [{ key: "akane-lize", displayName: "아카네 리제" }],
    category: "live_special",
    durationSec: null,
  });
  assert.deepEqual(liveReq.contents[0].parts[0].videoMetadata, { startOffset: "0s", endOffset: "600s" });
  assert.match(liveReq.contents[0].parts[1].text, /first 600s window/);

  // Long video with windowOffsetSec: 1200 gets 1200s-1800s window and matching note
  const retryReq = buildScoringRequest({
    videoId: "LiveVid1234",
    title: "3D 라이브",
    members: [{ key: "akane-lize", displayName: "아카네 리제" }],
    category: "live_special",
    durationSec: null,
    windowOffsetSec: 1200,
  });
  assert.deepEqual(retryReq.contents[0].parts[0].videoMetadata, { startOffset: "1200s", endOffset: "1800s" });
  assert.match(retryReq.contents[0].parts[1].text, /1200s-1800s/);
});

test("parseScoringResponse: validates, clamps, rounds to 1 decimal, handles notSinging and rejects bad data", () => {
  const members = [{ key: "akane-lize", displayName: "아카네 리제" }];

  // Valid Gemini envelope with out-of-range values & decimals
  const envelope = {
    candidates: [{
      content: {
        parts: [{
          text: JSON.stringify({
            members: {
              "akane-lize": {
                items: {
                  vocalization: 18.44, // clamped to 15
                  pitch: -2.1,         // clamped to 0
                  rhythm: 9.26,        // rounded to 9.3
                  range: 8.74,
                  volume: 9.0,
                  tone: 9.95,          // rounded to 10.0
                  technique: 9.1,
                  expression: 9.2,
                  breath: 8.5,
                  live: 7.2,           // clamped to 5
                },
                confidence: "high",
              },
            },
            notSinging: false,
          }),
        }],
      },
    }],
  };
  const ok = parseScoringResponse(envelope, members);
  assert.equal(ok.ok, true);
  assert.equal(ok.notSinging, false);
  assert.equal(ok.scores["akane-lize"].items.vocalization, 15);
  assert.equal(ok.scores["akane-lize"].items.pitch, 0);
  assert.equal(ok.scores["akane-lize"].items.rhythm, 9.3);
  assert.equal(ok.scores["akane-lize"].items.range, 8.7);
  assert.equal(ok.scores["akane-lize"].items.tone, 10);
  assert.equal(ok.scores["akane-lize"].items.live, 5);
  assert.equal(ok.scores["akane-lize"].confidence, "high");
  assert.equal(ok.scores["akane-lize"].rationale, undefined, "missing rationale tolerated");

  // rationale handling: trims <= 200 chars, clamps > 200 chars, ignores blank/non-string
  const withRationale = parseScoringResponse({
    notSinging: false,
    members: {
      "akane-lize": {
        items: sampleItems(8.5),
        confidence: "medium",
        rationale: "  후렴 고음 안정적이고 호흡 지지력이 좋음  ",
      },
    },
  }, members);
  assert.equal(withRationale.ok, true);
  assert.equal(withRationale.scores["akane-lize"].rationale, "후렴 고음 안정적이고 호흡 지지력이 좋음");

  const longRationale = parseScoringResponse({
    notSinging: false,
    members: {
      "akane-lize": {
        items: sampleItems(8.5),
        confidence: "high",
        rationale: "a".repeat(250),
      },
    },
  }, members);
  assert.equal(longRationale.ok, true);
  assert.equal(longRationale.scores["akane-lize"].rationale.length, 200);

  const blankRationale = parseScoringResponse({
    notSinging: false,
    members: {
      "akane-lize": {
        items: sampleItems(8.5),
        confidence: "high",
        rationale: "   ",
      },
    },
  }, members);
  assert.equal(blankRationale.ok, true);
  assert.equal(blankRationale.scores["akane-lize"].rationale, undefined);

  // serializeAiScoresDoc keeps rationale when present
  const serialized = JSON.parse(serializeAiScoresDoc({
    model: "gemini-flash-latest",
    videos: {
      R_B4tmy2DVA: {
        scoredAt: "2026-11-30T00:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: PROMPT_VERSION,
        members: withRationale.scores,
      },
    },
  }));
  assert.equal(serialized.videos.R_B4tmy2DVA.members["akane-lize"].rationale, "후렴 고음 안정적이고 호흡 지지력이 좋음");

  // notSinging
  const ns = parseScoringResponse({ members: {}, notSinging: true }, members);
  assert.equal(ns.ok, true);
  assert.equal(ns.notSinging, true);

  // Missing member
  const missing = parseScoringResponse({ members: {} }, members);
  assert.equal(missing.ok, false);

  // NaN / non-numeric item
  const badItems = sampleItems(8);
  badItems.pitch = "9.5";
  assert.equal(parseScoringResponse({ members: { "akane-lize": { items: badItems, confidence: "high" } } }, members).ok, false);
  badItems.pitch = NaN;
  assert.equal(parseScoringResponse({ members: { "akane-lize": { items: badItems, confidence: "high" } } }, members).ok, false);

  // Invalid JSON
  assert.equal(parseScoringResponse("{not-json", members).ok, false);
});

test("blendRubric: n=0 returns exact prior, K=5 weighting, and no-prior mean", () => {
  const prior = ratings.memberRubric["akane-lize"].items;
  const exact = blendRubric(prior, [], 5);
  assert.deepEqual(exact, prior);
  assert.notEqual(exact, prior, "returns a fresh object");

  const song1 = sampleItems(8.0);
  const song2 = sampleItems(10.0);
  const blended = blendRubric(prior, [song1, song2], 5);
  for (const it of RUBRIC_ITEMS) {
    const expected = (prior[it.key] * 5 + song1[it.key] + song2[it.key]) / 7;
    assert.ok(Math.abs(blended[it.key] - expected) < 1e-12, it.key);
  }

  // Without prior
  assert.equal(blendRubric(null, [], 5), null);
  const meanOnly = blendRubric(null, [song1, song2], 5);
  for (const it of RUBRIC_ITEMS) {
    assert.ok(Math.abs(meanOnly[it.key] - (song1[it.key] + song2[it.key]) / 2) < 1e-12, it.key);
  }
});

test("pickScoreTargets: eligibility, priority, scoreSince cutoff, and promptVersion", () => {
  const mk = (id, cat, members, publishedAt, firstSeenAt, extra = {}) => ({
    videoId: id,
    title: `Title ${id}`,
    publishedAt,
    firstSeenAt,
    status: extra.status ?? "active",
    durationSec: extra.durationSec ?? null,
    auto: {
      category: cat,
      members,
      reviewRequired: extra.reviewRequired ?? false,
      reviewReasons: [],
    },
  });

  const vDoc = {
    videos: {
      old1aaaaaaa: mk("old1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-27T23:59:59Z"), // before cutoff
      eq1aaaaaaaa: mk("eq1aaaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T00:00:00Z"), // equal cutoff -> excluded (strictly after)
      grp1aaaaaaa: mk("grp1aaaaaaa", "original", ["akane-lize", "shirayuki-hina", "ayatsuno-yuni"], "2026-11-29", "2026-11-28T01:00:00Z"), // 3 members -> excluded
      exc1aaaaaaa: mk("exc1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z"), // override exclude -> excluded
      rev1aaaaaaa: mk("rev1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z", { reviewRequired: true }), // needsReview -> excluded
      del1aaaaaaa: mk("del1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z", { status: "deleted" }),
      prv1aaaaaaa: mk("prv1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z", { status: "private" }),
      done1aaaaaa: mk("done1aaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z"),
      imp1aaaaaaa: mk("imp1aaaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z"),
      skip1aaaaaa: mk("skip1aaaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T01:00:00Z"),
      stale1aaaaa: mk("stale1aaaaa", "original", ["akane-lize"], "2026-11-28", "2026-11-28T01:00:00Z"), // old promptVersion -> re-picked
      botV2aaaaaa: mk("botV2aaaaaa", "solo_cover", ["akane-lize"], "2026-11-28T12:00:00Z", "2026-11-28T01:00:00Z"), // v2 bot entry -> re-picked under v3
      soloNewaaaa: mk("soloNewaaaa", "solo_cover", ["akane-lize"], "2026-11-29", "2026-11-28T02:00:00Z"),
      streamNewaa: mk("streamNewaa", "stream_song", ["akane-lize"], "2026-11-30", "2026-11-28T03:00:00Z"), // newer date, lower priority than counted
      duetOldaaaa: mk("duetOldaaaa", "collab_cover", ["akane-lize", "shirayuki-hina"], "2026-11-27", "2026-11-28T02:00:00Z"),
    },
  };
  const ovDoc = { videos: { exc1aaaaaaa: { exclude: true } } };
  const aiDoc = {
    scoreSince: "2026-11-28T00:00:00Z",
    videos: {
      done1aaaaaa: { scoredAt: "2026-11-28T02:00:00Z", model: "m", promptVersion: PROMPT_VERSION, members: {} },
      imp1aaaaaaa: { scoredAt: "2026-11-28T02:00:00Z", model: "external-import", promptVersion: "import-v1", members: {} },
      skip1aaaaaa: { scoredAt: "2026-11-28T02:00:00Z", promptVersion: PROMPT_VERSION, skipped: "not_singing" },
      stale1aaaaa: { scoredAt: "2026-11-28T02:00:00Z", model: "m", promptVersion: 0, members: {} },
      botV2aaaaaa: { scoredAt: "2026-11-28T02:00:00Z", model: "gemini-flash-latest", promptVersion: 2, members: { "akane-lize": { items: sampleItems(8) } } },
      staleSkipaa: { scoredAt: "2026-11-28T02:00:00Z", promptVersion: 1, skipped: "not_singing" },
    },
  };
  vDoc.videos.staleSkipaa = mk("staleSkipaa", "original", ["akane-lize"], "2026-11-27T12:00:00Z", "2026-11-28T01:00:00Z");
  vDoc.videos.done1aaaaaa.auto.members = ["akane-lize"];
  aiDoc.videos.done1aaaaaa.members = { "akane-lize": { items: sampleItems(8) } };
  aiDoc.videos.imp1aaaaaaa.members = { "akane-lize": { items: sampleItems(8) } };

  assert.equal(isAiScoreEligible(vDoc.videos.streamNewaa), false, "stream_song is never AI-eligible");
  const targets = pickScoreTargets(vDoc, ovDoc, channels, aiDoc);
  assert.deepEqual(
    targets.map((t) => t.videoId),
    ["duetOldaaaa", "soloNewaaaa", "botV2aaaaaa", "stale1aaaaa", "staleSkipaa"],
    "counted fewest-scored-member-first (duetOldaaaa brings in 0-scored shirayuki-hina); excludes stream_song; respects scoreSince, promptVersion, import-v1, group, excluded, review, deleted/private",
  );
  assert.equal(targets.find((t) => t.videoId === "duetOldaaaa").members[1].displayName, "시라유키 히나");
  assert.equal(pickScoreTargets(vDoc, ovDoc, channels, aiDoc, { limit: 2 }).length, 2);
});

test("budget helpers: window length accounting, limit check, day rollover, and 7-day pruning", () => {
  assert.equal(estimateVideoRequestSeconds({ category: "solo_cover", durationSec: 210 }), 210);
  assert.equal(estimateVideoRequestSeconds({ category: "solo_cover", durationSec: 900 }), 600);
  assert.equal(estimateVideoRequestSeconds({ category: "live_special", durationSec: null }), 600);
  // Unknown-length songs are estimated at 300 s since fix/score-rate-limit (live_special remains 600 s above).
  assert.equal(estimateVideoRequestSeconds({ category: "solo_cover", durationSec: null }), 300);

  const day1 = utcDayKey("2026-11-28T10:00:00Z");
  const day2 = utcDayKey("2026-11-29T00:01:00Z");
  let usage = {
    "2026-11-19": { seconds: 100, requests: 1 },
    "2026-11-22": { seconds: 200, requests: 1 },
  };
  usage = recordUsage(usage, day1, 500);
  assert.equal(usage["2026-11-19"], undefined, "older than 7 days pruned");
  assert.equal(usage["2026-11-22"].seconds, 200, "7th day kept");
  assert.deepEqual(usage[day1], { seconds: 500, requests: 1 });
  assert.equal(canSpendBudget(usage, day1, 200, 600), false);
  assert.equal(canSpendBudget(usage, day1, 100, 600), true);
  assert.equal(canSpendBudget(usage, day2, 500, 600), true, "new UTC day resets budget");

  const pruned = pruneUsage(usage, "2026-11-30", 7);
  assert.equal(pruned["2026-11-22"], undefined, "2026-11-22 pruned once today is 2026-11-30");
  assert.equal(pruned[day1].seconds, 500);
});

test("deriveAll: absent aiScores is byte-identical; provided aiScores blends eligible songs only", () => {
  const baseArgs = { channels, videos, overrides, ratings, baseline };
  const withoutAi = deriveAll(baseArgs);
  assert.equal(JSON.stringify(withoutAi), JSON.stringify(deriveAll({ ...baseArgs, aiScores: null })));
  assert.equal("aiSongsN" in withoutAi.memberCards[0], false);

  const emptyAi = deriveAll({ ...baseArgs, aiScores: { schemaVersion: 1, videos: {} } });
  for (const c of emptyAi.memberCards) {
    assert.equal(c.aiSongsN, 0);
    const orig = withoutAi.memberCards.find((x) => x.key === c.key);
    assert.equal(c.rubricTotal, orig.rubricTotal);
    assert.equal(c.rankA, orig.rankA);
  }

  // Pick a real eligible solo video for ayatsuno-yuni and a group song (STAR TRAIL)
  const yuniRow = withoutAi.videoRows.find((r) => r.counted && !r.groupSong && r.members.length === 1 && r.members[0] === "ayatsuno-yuni" && r.status !== "deleted" && r.status !== "private");
  assert.ok(yuniRow, "real repo has an eligible song for yuni");
  const aiScores = {
    schemaVersion: 1,
    videos: {
      [yuniRow.videoId]: {
        scoredAt: "2026-11-28T01:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: 1,
        members: { "ayatsuno-yuni": { items: sampleItems(10.0), confidence: "high" } },
      },
      "v094-E3Pmtk": { // group song (9 members) -> MUST be ignored in blending even if present
        scoredAt: "2026-11-28T01:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: 1,
        members: { "ayatsuno-yuni": { items: sampleItems(1.0), confidence: "high" } },
      },
      "eSI7RsjZy1E": { // excluded in overrides -> MUST be ignored
        scoredAt: "2026-11-28T01:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: 1,
        members: { "tokino-meri": { items: sampleItems(1.0), confidence: "high" } },
      },
      "skipped1234": { scoredAt: "2026-11-28T01:00:00Z", skipped: "not_singing" },
    },
  };

  const withAi = deriveAll({ ...baseArgs, aiScores });
  const yuniBefore = withoutAi.memberCards.find((c) => c.key === "ayatsuno-yuni");
  const yuniAfter = withAi.memberCards.find((c) => c.key === "ayatsuno-yuni");
  assert.equal(yuniAfter.aiSongsN, 1);
  assert.ok(yuniAfter.rubricTotal > yuniBefore.rubricTotal, "blending 10.0 song raised Yuni's rubricTotal");
  assert.equal(yuniAfter.songAvg, yuniBefore.songAvg, "B songAvg unchanged");
  assert.equal(yuniAfter.rankB, yuniBefore.rankB, "B rank unchanged");
  assert.equal(withAi.memberCards.find((c) => c.key === "tokino-meri").aiSongsN, 0, "excluded video ignored");

  // Precision test: blended items with repeating decimals (e.g. 1/6) must sum accurately without 0.1-per-item rounding drift
  const lizeRow = withoutAi.videoRows.find((r) => r.counted && !r.groupSong && r.members.length === 1 && r.members[0] === "akane-lize" && r.status !== "deleted");
  const fractionalSong = { vocalization: 14.5, pitch: 9.8, rhythm: 9.8, range: 10.0, volume: 9.6, tone: 9.6, technique: 9.5, expression: 9.6, breath: 9.4, live: 5.0 };
  const fracAi = {
    schemaVersion: 1,
    videos: {
      [lizeRow.videoId]: {
        scoredAt: "2026-11-28T01:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: PROMPT_VERSION,
        members: { "akane-lize": { items: fractionalSong, confidence: "high" } },
      },
    },
  };
  const dFrac = deriveAll({ ...baseArgs, aiScores: fracAi });
  const lizeCard = dFrac.memberCards.find((c) => c.key === "akane-lize");
  const exactSum = RUBRIC_ITEMS.reduce((s, it) => s + lizeCard.rubricItems[it.key], 0);
  // Prior Lize = 95.8, song = 96.8 => exact blended total = (95.8*5 + 96.8)/6 = 95.966666...
  assert.ok(Math.abs(lizeCard.rubricTotal - exactSum) < 1e-5, `rubricTotal ${lizeCard.rubricTotal} matches unrounded sum ${exactSum}`);
  assert.ok(Math.abs(lizeCard.rubricTotal - (95.8 * 5 + 96.8) / 6) < 1e-5);
});

test("UI: scorecard shows 'AI 평가 N곡 반영', disclaimer updated, and gallery/search hide per-song scores & 'score' sort", async () => {
  class FakeNode {}
  class FakeText extends FakeNode { constructor(t) { super(); this.text = String(t); } get textContent() { return this.text; } }
  class FakeEl extends FakeNode {
    constructor(tag, ns = "http://www.w3.org/1999/xhtml") {
      super(); this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.namespaceURI = ns;
      const cls = new Set();
      this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
    }
    append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
    get firstChild() { return this.children[0] ?? null; }
    removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
    setAttribute(k, v) { this.attrs[k] = v; if (k.startsWith("data-")) this.dataset[k.slice(5)] = v; }
    addEventListener() {}
    scrollIntoView() {}
    set textContent(t) { this.children = [new FakeText(t)]; }
    get textContent() { return this.children.map((c) => c.textContent).join(""); }
  }
  const all = (el, pred, out = []) => { if (pred(el)) out.push(el); for (const c of el.children ?? []) all(c, pred, out); return out; };
  const hasClass = (el, cls) => el instanceof FakeEl && String(el.attrs.class ?? "").split(/\s+/).includes(cls);

  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeEl(t), createElementNS: (ns, t) => new FakeEl(t, ns), createTextNode: (t) => new FakeText(t) };

  const { DISCLAIMER } = await import("../app/dom.js");
  assert.match(DISCLAIMER, /Gemini AI/);

  const { state } = await import("../app/store.js");
  const { renderScorecard, setSortMode } = await import("../app/scorecard.js");
  const { renderGallery } = await import("../app/gallery.js");

  const d0 = deriveAll({ channels, videos, overrides, ratings, baseline });
  const lizeSong = d0.videoRows.find((r) => r.counted && !r.groupSong && r.members.includes("akane-lize") && r.status !== "deleted");
  state.repo = {
    channels,
    videos,
    overrides,
    ratings,
    baseline,
    aiScores: {
      schemaVersion: 1,
      videos: {
        [lizeSong.videoId]: {
          scoredAt: "2026-11-28T01:00:00Z",
          model: "gemini-flash-latest",
          promptVersion: 1,
          members: { "akane-lize": { items: sampleItems(9.0), confidence: "high" } },
        },
      },
    },
    fingerprint: fingerprintRepo(ratings, overrides),
  };

  const scoreRoot = new FakeEl("div");
  setSortMode("A");
  renderScorecard(scoreRoot);
  assert.ok(scoreRoot.textContent.includes("AI 평가 1곡 반영"));
  assert.ok(!scoreRoot.textContent.includes("점수 98.4"), "song search in dashboard hides per-song score");
  assert.ok(!scoreRoot.textContent.includes("점수순"), "public song search hides '점수순' sort option");

  const galRoot = new FakeEl("div");
  renderGallery(galRoot);
  assert.equal(all(galRoot, (e) => hasClass(e, "gscore")).length, 0, "no .gscore badges in gallery");
  assert.ok(!galRoot.textContent.includes("기준 점수"), "no per-song score text in preview");
  assert.ok(!galRoot.textContent.includes("점수순"), "public gallery hides '점수순' sort option");

  // With ?admin=1, '점수순' option is visible
  globalThis.location = { search: "?admin=1" };
  try {
    const adminGal = new FakeEl("div");
    renderGallery(adminGal);
    assert.ok(adminGal.textContent.includes("점수순"), "admin gallery retains '점수순'");
  } finally {
    delete globalThis.location;
  }
});

test("computeAiCalibration & calibrated blendRubric: thresholds, scale bounds, equal-member means, and clamping", () => {
  const mkItems = (base) =>
    Object.fromEntries(
      RUBRIC_ITEMS.map((it) => [it.key, Math.min(it.max, Math.max(0, (base * it.max) / 10))]),
    );
  const memberKeys = ["m1", "m2", "m3", "m4", "m5"];
  const priorBases = [7.6, 8.0, 8.4, 8.8, 9.2]; // totals: 76, 80, 84, 88, 92 -> std = sqrt(32)
  const testRatings = {
    memberRubric: Object.fromEntries(memberKeys.map((k, i) => [k, { items: mkItems(priorBases[i]) }])),
  };

  // < 5 overlap members -> null
  const underMembers = new Map(
    memberKeys.slice(0, MIN_CALIBRATION_MEMBERS - 1).map((k, i) => [
      k,
      Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(8 + i * 0.2)),
    ]),
  );
  assert.equal(computeAiCalibration(underMembers, testRatings), null);

  // 5th member has < 5 songs -> null
  const underSongs = new Map(underMembers);
  underSongs.set("m5", Array.from({ length: MIN_CALIBRATION_SONGS - 1 }, () => mkItems(8.8)));
  assert.equal(computeAiCalibration(underSongs, testRatings), null);

  // Zero variance in AI or prior -> null
  const zeroAiVar = new Map(
    memberKeys.map((k) => [k, Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(8.5))]),
  );
  assert.equal(computeAiCalibration(zeroAiVar, testRatings), null);
  const flatRatings = {
    memberRubric: Object.fromEntries(memberKeys.map((k) => [k, { items: mkItems(8.5) }])),
  };
  const validSpread = new Map(
    memberKeys.map((k, i) => [k, Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(8.0 + i * 0.2))]),
  );
  assert.equal(computeAiCalibration(validSpread, flatRatings), null);

  // Normal compression (2x): priorBases step 0.4, aiBases step 0.2 => scale = 2.0
  const aiBases = [8.2, 8.4, 8.6, 8.8, 9.0];
  const compressedMap = new Map(
    memberKeys.map((k, i) => [
      k,
      Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(aiBases[i])),
    ]),
  );
  const cal2 = computeAiCalibration(compressedMap, testRatings);
  assert.ok(cal2);
  assert.equal(cal2.overlapCount, 5);
  assert.ok(Math.abs(cal2.scale - 2.0) < 1e-12, `expected scale 2.0, got ${cal2.scale}`);
  for (const it of RUBRIC_ITEMS) {
    assert.ok(Math.abs(cal2.priorMean[it.key] - (8.4 * it.max) / 10) < 1e-12);
    assert.ok(Math.abs(cal2.aiMean[it.key] - (8.6 * it.max) / 10) < 1e-12);
  }

  // Unequal song counts: aiMean stays equal-member weighted (8.6), while aiSongStd weights across songs
  const unequalMap = new Map(
    memberKeys.map((k, i) => [
      k,
      Array.from({ length: i === 4 ? 10 : MIN_CALIBRATION_SONGS }, () => mkItems(aiBases[i])),
    ]),
  );
  const calUnequal = computeAiCalibration(unequalMap, testRatings);
  assert.ok(calUnequal);
  for (const it of RUBRIC_ITEMS) {
    assert.ok(Math.abs(calUnequal.aiMean[it.key] - (8.6 * it.max) / 10) < 1e-12);
  }

  // Compression > 3x -> capped at MAX_CALIBRATION_SCALE (3.0)
  const hyperCompressed = new Map(
    memberKeys.map((k, i) => [
      k,
      Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(8.5 + (i - 2) * 0.05)),
    ]),
  );
  const calCap = computeAiCalibration(hyperCompressed, testRatings);
  assert.equal(calCap.scale, MAX_CALIBRATION_SCALE);

  // AI spread >= prior spread -> floored at 1.0
  const wideAi = new Map(
    memberKeys.map((k, i) => [
      k,
      Array.from({ length: MIN_CALIBRATION_SONGS }, () => mkItems(6.0 + i * 0.8)),
    ]),
  );
  const calFloor = computeAiCalibration(wideAi, testRatings);
  assert.equal(calFloor.scale, 1.0);

  // blendRubric with calibration: expands compressed top member, handles n=0, no-prior, and clamping [0, max]
  const prior5 = testRatings.memberRubric.m5.items;
  const exactCopy = blendRubric(prior5, [], 5, cal2);
  assert.deepEqual(exactCopy, prior5);
  assert.notEqual(exactCopy, prior5);

  const m5Songs = [mkItems(9.0)];
  const calBlended = blendRubric(prior5, m5Songs, 5, cal2);
  // calMean for m5 (raw 9.0, aiMean 8.6, priorMean 8.4, scale 2.0) = 8.4 + (9.0 - 8.6)*2 = 9.2 == prior5!
  for (const it of RUBRIC_ITEMS) {
    assert.ok(Math.abs(calBlended[it.key] - prior5[it.key]) < 1e-12, `m5 calibrated matches prior on ${it.key}`);
  }

  // No-prior case returns calMean directly, clamped to [0, it.max]
  const extremeHigh = blendRubric(null, [mkItems(10.0)], 5, cal2);
  const extremeLow = blendRubric(null, [mkItems(0.0)], 5, cal2);
  for (const it of RUBRIC_ITEMS) {
    assert.equal(extremeHigh[it.key], it.max, `${it.key} clamped to max`);
    assert.equal(extremeLow[it.key], 0, `${it.key} clamped to 0`);
  }
});

test("deriveAll with real data/ai-scores.json: calibration activates and produces valid calibrated scorecard", () => {
  const derived = deriveAll({
    channels,
    videos,
    overrides,
    ratings,
    baseline,
    aiScores: realAiScores,
  });
  assert.equal(derived.memberCards.length, 15);

  const byKey = new Map(derived.memberCards.map((c) => [c.key, c]));
  const lize = byKey.get("akane-lize");
  const riko = byKey.get("yuzuha-riko");
  const hina = byKey.get("shirayuki-hina");

  assert.equal(lize.rankA, 1);
  assert.equal(lize.grade, "S+");
  assert.ok(lize.rubricTotal >= 95.0, `akane-lize rubricTotal ${lize.rubricTotal} >= 95.0`);

  assert.equal(riko.grade, "S");
  assert.ok(riko.rubricTotal >= 90.0, `yuzuha-riko rubricTotal ${riko.rubricTotal} >= 90.0`);

  assert.equal(hina.grade, "S");
  assert.ok(hina.rubricTotal >= 90.0, `shirayuki-hina rubricTotal ${hina.rubricTotal} >= 90.0`);

  for (const c of derived.memberCards) {
    for (const it of RUBRIC_ITEMS) {
      const v = c.rubricItems[it.key];
      assert.ok(v >= 0 && v <= it.max, `${c.key}.${it.key} = ${v} within [0, ${it.max}]`);
    }
    assert.ok(
      Math.abs(c.rubricTotal - (c.physical + c.interpretive)) < 1e-9,
      `${c.key}: rubricTotal (${c.rubricTotal}) === physical (${c.physical}) + interpretive (${c.interpretive})`,
    );
  }
});

test("pickScoreTargets: member-first greedy round-robin balancing, duet increments, limit, and tier ordering", () => {
  const mk = (id, cat, members, publishedAt) => ({
    videoId: id,
    title: id,
    publishedAt,
    firstSeenAt: "2026-12-01T00:00:00Z",
    status: "active",
    auto: { category: cat, members, reviewRequired: false, reviewReasons: [] },
  });

  const vDoc = {
    videos: {
      // mA already has 2 scored songs, mB has 0, mC has 1
      scoredA1aaa: mk("scoredA1aaa", "solo_cover", ["mA"], "2026-11-01"),
      scoredA2aaa: mk("scoredA2aaa", "solo_cover", ["mA"], "2026-11-02"),
      scoredC1aaa: mk("scoredC1aaa", "solo_cover", ["mC"], "2026-11-03"),
      // Unscored counted candidates
      aNew1aaaaaa: mk("aNew1aaaaaa", "solo_cover", ["mA"], "2026-12-10"),
      bOld1aaaaaa: mk("bOld1aaaaaa", "solo_cover", ["mB"], "2026-12-01"),
      cMid1aaaaaa: mk("cMid1aaaaaa", "original", ["mC"], "2026-12-05"),
      duetBCaaaaa: mk("duetBCaaaaa", "collab_cover", ["mB", "mC"], "2026-12-02"),
      bOld2aaaaaa: mk("bOld2aaaaaa", "solo_cover", ["mB"], "2026-11-20"),
      // Unscored stream_song for 0-count member mD -> excluded (stream_song is never AI-scored)
      dStreamaaaa: mk("dStreamaaaa", "stream_song", ["mD"], "2026-12-20"),
    },
  };
  const aiDoc = {
    scoreSince: "2026-11-28T00:00:00Z",
    videos: {
      scoredA1aaa: { scoredAt: "2026-12-01T00:00:00Z", promptVersion: PROMPT_VERSION, members: { mA: { items: sampleItems(8) } } },
      scoredA2aaa: { scoredAt: "2026-12-01T00:00:00Z", promptVersion: PROMPT_VERSION, members: { mA: { items: sampleItems(8) } } },
      scoredC1aaa: { scoredAt: "2026-12-01T00:00:00Z", promptVersion: PROMPT_VERSION, members: { mC: { items: sampleItems(8) } } },
    },
  };
  const lockDoc = {
    channels: ["mA", "mB", "mC", "mD"].map((k) => ({ key: k, type: "member", displayName: k })),
  };

  // Initial counts: mA=2, mB=0, mC=1, mD=0
  // Tier 0 greedy picks:
  // 1. min=0: duetBCaaaaa (2026-12-02) vs bOld1aaaaaa (2026-12-01) vs bOld2aaaaaa (2026-11-20) -> duetBCaaaaa! Counts -> mB=1, mC=2
  // 2. min=1: bOld1aaaaaa (mB=1, 2026-12-01) vs bOld2aaaaaa (mB=1, 2026-11-20) -> bOld1aaaaaa! Counts -> mB=2
  // 3. min=2: all remaining tier-0 have min=2 (mA=2, mB=2, mC=2) -> newest first: aNew1aaaaaa (12-10), cMid1aaaaaa (12-05), bOld2aaaaaa (11-20)
  // stream_song (dStreamaaaa) is excluded.
  const allTargets = pickScoreTargets(vDoc, {}, lockDoc, aiDoc);
  assert.deepEqual(
    allTargets.map((t) => t.videoId),
    ["duetBCaaaaa", "bOld1aaaaaa", "aNew1aaaaaa", "cMid1aaaaaa", "bOld2aaaaaa"],
  );
  assert.deepEqual(
    pickScoreTargets(vDoc, {}, lockDoc, aiDoc, { limit: 3 }).map((t) => t.videoId),
    ["duetBCaaaaa", "bOld1aaaaaa", "aNew1aaaaaa"],
  );
  assert.deepEqual(pickScoreTargets(vDoc, {}, lockDoc, aiDoc, { limit: 0 }), []);
});

test("pickScoreTargets & serializeAiScoresDoc: live_special not_singing re-queues once until retriedWindow is true", () => {
  const mk = (id, cat, members, publishedAt, durationSec = null) => ({
    videoId: id,
    title: id,
    publishedAt,
    firstSeenAt: "2026-12-01T00:00:00Z",
    status: "active",
    durationSec,
    auto: { category: cat, members, reviewRequired: false, reviewReasons: [] },
  });
  const vDoc = {
    videos: {
      liveRetryaa: mk("liveRetryaa", "live_special", ["akane-lize"], "2026-12-03"),
      liveDoneaaa: mk("liveDoneaaa", "live_special", ["akane-lize"], "2026-12-02"),
      soloSkipaaa: mk("soloSkipaaa", "solo_cover", ["akane-lize"], "2026-12-01", 240),
    },
  };
  const aiDoc = {
    scoreSince: "2026-11-28T00:00:00Z",
    videos: {
      liveRetryaa: { scoredAt: "2026-12-03T01:00:00Z", promptVersion: PROMPT_VERSION, skipped: "not_singing" },
      liveDoneaaa: { scoredAt: "2026-12-02T01:00:00Z", promptVersion: PROMPT_VERSION, skipped: "not_singing", retriedWindow: true },
      soloSkipaaa: { scoredAt: "2026-12-01T01:00:00Z", promptVersion: PROMPT_VERSION, skipped: "not_singing" },
    },
  };
  const targets = pickScoreTargets(vDoc, {}, channels, aiDoc);
  assert.deepEqual(targets.map((t) => t.videoId), ["liveRetryaa"]);

  const serialized = JSON.parse(serializeAiScoresDoc({ model: "gemini-flash-latest", videos: aiDoc.videos }));
  assert.equal(serialized.videos.liveRetryaa.retriedWindow, undefined);
  assert.equal(serialized.videos.liveDoneaaa.retriedWindow, true);
  assert.equal(serialized.videos.soloSkipaaa.retriedWindow, undefined);
});

test("deriveAll: ignores stream_song entries in aiScores and filters mismatched promptVersion", () => {
  const baseArgs = { channels, videos, overrides, ratings, baseline };
  const withoutAi = deriveAll(baseArgs);

  // 1) stream_song entry present in aiScores MUST be ignored in A-rubric blending
  const streamRow = withoutAi.videoRows.find(
    (r) => r.listed && !r.counted && !r.groupSong && r.members.length === 1 && r.status !== "deleted" && r.status !== "private",
  );
  assert.ok(streamRow, "real repo has a listed solo stream_song");
  const streamMember = streamRow.members[0];
  const streamOnlyAi = deriveAll({
    ...baseArgs,
    aiScores: {
      schemaVersion: 1,
      promptVersion: PROMPT_VERSION,
      videos: {
        [streamRow.videoId]: {
          scoredAt: "2026-12-01T00:00:00Z",
          model: "gemini-2.5-flash",
          promptVersion: PROMPT_VERSION,
          members: { [streamMember]: { items: sampleItems(1.0), confidence: "high" } },
        },
      },
    },
  });
  const cardBefore = withoutAi.memberCards.find((c) => c.key === streamMember);
  const cardStream = streamOnlyAi.memberCards.find((c) => c.key === streamMember);
  assert.equal(cardStream.aiSongsN, 0, "stream_song must not increment aiSongsN");
  assert.equal(cardStream.rubricTotal, cardBefore.rubricTotal, "stream_song must not change rubricTotal");

  // 2) promptVersion filtering: when top-level aiScores.promptVersion is set, only matching version or import-v1 are included
  const countedRows = withoutAi.videoRows.filter(
    (r) => r.counted && !r.groupSong && r.members.length === 1 && r.members[0] === "akane-lize" && r.status !== "deleted" && r.status !== "private",
  );
  assert.ok(countedRows.length >= 4, "at least 4 counted solo songs for akane-lize");
  const [rMatch, rOldVideo, rOldMember, rImport] = countedRows;
  const versionedAi = {
    schemaVersion: 1,
    promptVersion: 3,
    videos: {
      [rMatch.videoId]: {
        scoredAt: "2026-12-01T00:00:00Z",
        model: "gemini-2.5-flash",
        promptVersion: 3,
        members: { "akane-lize": { items: sampleItems(9.0), confidence: "high" } },
      },
      [rOldVideo.videoId]: {
        scoredAt: "2026-11-28T00:00:00Z",
        model: "gemini-flash-latest",
        promptVersion: 2,
        members: { "akane-lize": { items: sampleItems(1.0), confidence: "high" } },
      },
      [rOldMember.videoId]: {
        scoredAt: "2026-12-01T00:00:00Z",
        model: "gemini-2.5-flash",
        promptVersion: 3,
        members: { "akane-lize": { items: sampleItems(1.0), confidence: "high", promptVersion: 2 } },
      },
      [rImport.videoId]: {
        scoredAt: "2026-11-28T00:00:00Z",
        model: "external-import",
        promptVersion: "import-v1",
        members: { "akane-lize": { items: sampleItems(9.0), confidence: "high" } },
      },
    },
  };
  const dVersioned = deriveAll({ ...baseArgs, aiScores: versionedAi });
  const lizeVersioned = dVersioned.memberCards.find((c) => c.key === "akane-lize");
  assert.equal(lizeVersioned.aiSongsN, 2, "keeps promptVersion 3 and import-v1 only; excludes mismatched v2 entries");

  // When top-level promptVersion is absent/null (minimal mock), all valid counted entries remain accepted
  const { promptVersion: _omitted, ...mockAiNoTopVersion } = versionedAi;
  const dMock = deriveAll({ ...baseArgs, aiScores: mockAiNoTopVersion });
  assert.equal(dMock.memberCards.find((c) => c.key === "akane-lize").aiSongsN, 4);
});
