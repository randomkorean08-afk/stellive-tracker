import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveAll, RUBRIC_ITEMS } from "../lib/derive.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";
import { readJson } from "./load.mjs";

const channels = readJson("data/channels-lock.json");
const videos = readJson("data/videos.json");
const overrides = readJson("data/overrides.json");
const ratings = readJson("data/ratings.json");
const baseline = readJson("data/baseline/baseline-2026-11-17.json");
const realAiScores = readJson("data/ai-scores.json");

class FakeNode {}
class FakeText extends FakeNode {
  constructor(t) { super(); this.text = String(t); }
  get textContent() { return this.text; }
}
class FakeEl extends FakeNode {
  constructor(tag, ns = "http://www.w3.org/1999/xhtml") {
    super();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.namespaceURI = ns;
    const cls = new Set();
    const syncClass = () => { this.attrs.class = [...cls].join(" "); };
    this._cls = cls;
    this.classList = {
      add: (c) => { cls.add(c); syncClass(); },
      remove: (c) => { cls.delete(c); syncClass(); },
      toggle: (c, on) => {
        const shouldAdd = on ?? !cls.has(c);
        if (shouldAdd) cls.add(c);
        else cls.delete(c);
        syncClass();
        return shouldAdd;
      },
      contains: (c) => cls.has(c),
    };
  }
  append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  setAttribute(k, v) {
    this.attrs[k] = v;
    if (k === "class") {
      this._cls.clear();
      for (const c of String(v ?? "").split(/\s+/).filter(Boolean)) this._cls.add(c);
    }
    if (k.startsWith("data-")) this.dataset[k.slice(5)] = v;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn({ currentTarget: this, target: this, stopPropagation() {} }); }
  scrollIntoView() {}
  set textContent(t) { this.children = [new FakeText(t)]; }
  get textContent() { return this.children.map((c) => c.textContent).join(""); }
}

const all = (el, pred, out = []) => {
  if (pred(el)) out.push(el);
  for (const c of el.children ?? []) all(c, pred, out);
  return out;
};
const hasClass = (el, cls) => el instanceof FakeEl && String(el.attrs.class ?? "").split(/\s+/).includes(cls);

function setupDom() {
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (t) => new FakeEl(t),
    createElementNS: (ns, t) => new FakeEl(t, ns),
    createTextNode: (t) => new FakeText(t),
  };
}

function makeFakeStorage() {
  const store = new Map();
  return {
    store,
    api: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
}

test("deriveAll adds priorRubricTotal and aiRubricTotal only when aiScores is provided", () => {
  const baseArgs = { channels, videos, overrides, ratings, baseline };
  const withoutAi = deriveAll(baseArgs);
  const nullAi = deriveAll({ ...baseArgs, aiScores: null });
  assert.equal(JSON.stringify(withoutAi), JSON.stringify(nullAi));
  assert.equal("priorRubricTotal" in withoutAi.memberCards[0], false);
  assert.equal("aiRubricTotal" in withoutAi.memberCards[0], false);

  const emptyAi = deriveAll({ ...baseArgs, aiScores: { schemaVersion: 1, videos: {} } });
  const lizeEmpty = emptyAi.memberCards.find((c) => c.key === "akane-lize");
  assert.equal(lizeEmpty.aiSongsN, 0);
  assert.equal(lizeEmpty.priorRubricTotal, 95.8);
  assert.equal(lizeEmpty.aiRubricTotal, null);

  const withAi = deriveAll({ ...baseArgs, aiScores: realAiScores });
  const lizeAi = withAi.memberCards.find((c) => c.key === "akane-lize");
  assert.ok(lizeAi.aiSongsN > 0);
  assert.equal(lizeAi.priorRubricTotal, 95.8);
  assert.equal(typeof lizeAi.aiRubricTotal, "number");
  assert.ok(lizeAi.aiRubricTotal > 0 && lizeAi.aiRubricTotal <= 100);
});

test("radarChart(cardA, cardB) renders both .radar-area and .radar-compare-area plus .legend", async () => {
  setupDom();
  const { radarChart } = await import("../app/charts.js");
  const d = deriveAll({ channels, videos, overrides, ratings, baseline, aiScores: realAiScores });
  const cardA = d.memberCards[0];
  const cardB = d.memberCards[1];

  const single = radarChart(cardA);
  assert.equal(all(single, (e) => hasClass(e, "radar-area")).length, 1);
  assert.equal(all(single, (e) => hasClass(e, "radar-compare-area")).length, 0);
  assert.equal(all(single, (e) => hasClass(e, "legend")).length, 0);

  const compared = radarChart(cardA, cardB);
  assert.equal(all(compared, (e) => hasClass(e, "radar-area")).length, 1);
  assert.equal(all(compared, (e) => hasClass(e, "radar-compare-area")).length, 1);
  assert.equal(all(compared, (e) => hasClass(e, "radar-compare-dot")).length, RUBRIC_ITEMS.length);
  const legends = all(compared, (e) => hasClass(e, "legend"));
  assert.equal(legends.length, 1);
  assert.ok(legends[0].textContent.includes(cardA.displayName));
  assert.ok(legends[0].textContent.includes(cardB.displayName));
  assert.ok(compared.textContent.includes(`${cardA.displayName} vs ${cardB.displayName} 루브릭 레이더`));
});

test("renderScorecard renders Prior/AI/Blended text, keeps .member-card-btn first, uses totalCollectedVideos, zero .badge.warn", async () => {
  setupDom();
  const { state } = await import("../app/store.js");
  const { renderScorecard, setSortMode } = await import("../app/scorecard.js");

  const customVideos = { ...videos, totalCollectedVideos: 9999 };
  state.repo = {
    channels,
    videos: customVideos,
    overrides,
    ratings,
    baseline,
    aiScores: realAiScores,
    fingerprint: fingerprintRepo(ratings, overrides),
  };

  const root = new FakeEl("div");
  setSortMode("A");
  renderScorecard(root);

  assert.equal(all(root, (e) => hasClass(e, "badge") && hasClass(e, "warn")).length, 0);

  const statNums = all(root, (e) => hasClass(e, "stat-num")).map((e) => e.textContent);
  assert.equal(statNums[0], "9,999");

  assert.match(root.textContent, /AI 평가 \d+곡 반영 · 기준 AI \d+\.\d · 곡별 AI \d+\.\d → 통합 \d+\.\d/);

  const cards = all(root, (e) => hasClass(e, "member-card"));
  assert.equal(cards.length, 15);
  for (const card of cards) {
    const btns = all(card, (e) => e instanceof FakeEl && e.tag === "button");
    assert.ok(btns.length >= 3);
    assert.ok(hasClass(btns[0], "member-card-btn"), "first button in .member-card must remain .member-card-btn");
  }
  const cmpSelect = all(root, (e) => e instanceof FakeEl && e.tag === "select" && e.attrs["aria-label"] === "비교 멤버")[0];
  assert.ok(cmpSelect, "compare member select exists");
});

test("renderGallery: empty search clears preview, Korean rationale drawer hides scores, random picks row, favorites persist & filter", async () => {
  setupDom();
  const prevStorage = globalThis.localStorage;
  const fakeStorage = makeFakeStorage();
  globalThis.localStorage = fakeStorage.api;
  try {
    const { state } = await import("../app/store.js");
    const { renderGallery } = await import("../app/gallery.js");
    const d0 = deriveAll({ channels, videos, overrides, ratings, baseline });
    const targetRow = d0.videoRows.find((r) => r.listed && !r.groupSong && r.category !== "stream_song" && r.members.length === 1);
    assert.ok(targetRow, "found target official solo song");

    const memberKey = targetRow.members[0];
    const rationaleText = "후렴 고음 발성이 안정적이고 감정 전달이 섬세함";
    state.repo = {
      channels,
      videos,
      overrides,
      ratings,
      baseline,
      aiScores: {
        schemaVersion: 1,
        videos: {
          [targetRow.videoId]: {
            scoredAt: "2026-12-30T00:00:00Z",
            model: "gemini-flash-latest",
            promptVersion: 3,
            members: {
              [memberKey]: {
                items: { vocalization: 14.2, pitch: 9.4, rhythm: 9.3, range: 9.1, volume: 9.0, tone: 9.5, technique: 9.2, expression: 9.4, breath: 9.1, live: 4.6 },
                confidence: "high",
                rationale: rationaleText,
              },
            },
          },
        },
      },
      fingerprint: fingerprintRepo(ratings, overrides),
    };

    const root = new FakeEl("div");
    renderGallery(root);

    // Select targetRow card to inspect rationale and favorites
    const targetCard = all(root, (e) => hasClass(e, "gcard") && e.dataset.id === targetRow.videoId)[0];
    assert.ok(targetCard, "target card rendered in gallery");
    targetCard.listeners.click[0]({ currentTarget: targetCard, target: targetCard });

    const rationaleBox = all(root, (e) => e instanceof FakeEl && e.tag === "details" && hasClass(e, "rationale-box"))[0];
    assert.ok(rationaleBox, "rationale <details class='rationale-box'> rendered");
    assert.ok(rationaleBox.textContent.includes(rationaleText));
    assert.ok(!rationaleBox.textContent.includes("14.2") && !rationaleBox.textContent.includes("9.4"), "no numeric song scores in rationale drawer");

    // Toggle favorite and verify localStorage persistence + favOnly filter
    const favBtn = all(root, (e) => hasClass(e, "fav-btn"))[0];
    assert.ok(favBtn);
    favBtn.listeners.click[0]({ currentTarget: favBtn, target: favBtn });
    const stored = JSON.parse(fakeStorage.store.get("stellive-tracker:favorites:v1"));
    assert.deepEqual(stored, [targetRow.videoId]);

    const favOnlyInput = all(root, (e) => e instanceof FakeEl && e.tag === "input" && e.attrs["aria-label"] === "즐겨찾기만")[0];
    assert.ok(favOnlyInput);
    favOnlyInput.listeners.change[0]({ target: { checked: true } });
    const favCards = all(root, (e) => hasClass(e, "gcard"));
    assert.equal(favCards.length, 1);
    assert.equal(favCards[0].dataset.id, targetRow.videoId);

    // Turn off favOnly, test Random Song picks a row from all filtered official rows
    favOnlyInput.listeners.change[0]({ target: { checked: false } });
    const officialIds = new Set(d0.videoRows.filter((r) => r.listed && r.category !== "stream_song").map((r) => r.videoId));
    const randomBtn = all(root, (e) => hasClass(e, "random-btn"))[0];
    assert.ok(randomBtn && !randomBtn.disabled);
    randomBtn.listeners.click[0]({ currentTarget: randomBtn, target: randomBtn });
    const selectedAfterRandom = all(root, (e) => hasClass(e, "gcard") && e.classList.contains("on"))[0];
    assert.ok(selectedAfterRandom && officialIds.has(selectedAfterRandom.dataset.id));

    // Empty search clears preview (no stale title)
    const searchInput = all(root, (e) => e instanceof FakeEl && e.tag === "input" && e.attrs["aria-label"] === "곡 검색")[0];
    searchInput.listeners.input[0]({ target: { value: "___no_matching_song_title_xyz___" } });
    const preview = all(root, (e) => hasClass(e, "preview"))[0];
    assert.equal(all(preview, (e) => hasClass(e, "ptitle")).length, 0, "empty search clears stale preview title");
    assert.ok(preview.textContent.includes("조건에 맞는 노래 영상이 없습니다"));

    // Reset search for clean state
    searchInput.listeners.input[0]({ target: { value: "" } });
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("parseHash and buildHash round-trip deep links cleanly", async () => {
  const { parseHash, buildHash } = await import("../app/main.js");

  const cases = [
    { input: "#member=akane-lize&cat=solo_cover", expected: { tab: "members", member: "akane-lize", cat: "solo_cover", v: "" } },
    { input: "#v=R_B4tmy2DVA", expected: { tab: "gallery", member: "", cat: null, v: "R_B4tmy2DVA" } },
    { input: "#tab=gallery&v=R_B4tmy2DVA", expected: { tab: "gallery", member: "", cat: null, v: "R_B4tmy2DVA" } },
    { input: "", expected: { tab: "scorecard", member: "", cat: null, v: "" } },
  ];

  for (const c of cases) {
    const parsed = parseHash(c.input);
    assert.deepEqual(parsed, c.expected, `parseHash(${JSON.stringify(c.input)})`);
    const built = buildHash(parsed);
    assert.deepEqual(parseHash(built), parsed, `round-trip for ${JSON.stringify(c.input)}`);
  }
  assert.equal(buildHash({ tab: "gallery", v: "R_B4tmy2DVA" }), "tab=gallery&v=R_B4tmy2DVA");
  assert.equal(buildHash({ tab: "scorecard" }), "");
});
