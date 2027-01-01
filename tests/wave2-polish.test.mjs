import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT, readJson } from "./load.mjs";
import { deriveAll } from "../lib/derive.mjs";
import { fingerprintRepo } from "../lib/draft-guard.mjs";

const channels = readJson("data/channels-lock.json");
const videos = readJson("data/videos.json");
const overrides = readJson("data/overrides.json");
const ratings = readJson("data/ratings.json");
const baseline = readJson("data/baseline/baseline-2026-11-17.json");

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
    this.classList = {
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
      toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)),
      contains: (c) => cls.has(c),
    };
  }
  append(...xs) { for (const x of xs) this.children.push(x instanceof FakeNode ? x : new FakeText(x)); }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  setAttribute(k, v) { this.attrs[k] = v; if (k.startsWith("data-")) this.dataset[k.slice(5)] = v; }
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

test("enhanced Korean AI rationale drawer shows metadata + qualitative strength tags with zero numeric song scores", async () => {
  setupDom();
  const { state } = await import("../app/store.js");
  const { renderGallery, openInGallery } = await import("../app/gallery.js");
  const d0 = deriveAll({ channels, videos, overrides, ratings, baseline });
  const target = d0.videoRows.find((r) => r.listed && !r.groupSong && r.category !== "stream_song" && r.members.length === 1);
  assert.ok(target);
  const memberKey = target.members[0];

  state.repo = {
    channels,
    videos,
    overrides,
    ratings,
    baseline,
    aiScores: {
      schemaVersion: 1,
      videos: {
        [target.videoId]: {
          scoredAt: "2026-12-28T03:00:00Z",
          model: "gemini-flash-latest",
          promptVersion: 3,
          members: {
            [memberKey]: {
              items: {
                vocalization: 11.1,
                pitch: 8.1,
                rhythm: 8.2,
                range: 8.0,
                volume: 7.9,
                tone: 9.7, // top ratio 0.97 -> 음색
                technique: 8.0,
                expression: 8.1,
                breath: 8.0,
                live: 4.9, // top ratio 0.98 -> 라이브
              },
              confidence: "high",
              rationale: "안정적인 호흡과 생생한 라이브 전달력",
            },
          },
        },
      },
    },
    fingerprint: fingerprintRepo(ratings, overrides),
  };

  openInGallery(target.videoId);
  const root = new FakeEl("div");
  renderGallery(root);

  const box = all(root, (e) => e instanceof FakeEl && e.tag === "details" && hasClass(e, "rationale-box"))[0];
  assert.ok(box, "rationale drawer rendered");
  const meta = all(box, (e) => hasClass(e, "rationale-meta"))[0];
  assert.ok(meta, ".rationale-meta rendered");
  assert.ok(meta.textContent.includes("신뢰도 높음"));
  assert.ok(meta.textContent.includes("gemini-flash-latest"));
  assert.ok(meta.textContent.includes("2026-12-28"));

  const strengthTag = all(box, (e) => hasClass(e, "strength-tag"))[0];
  assert.ok(strengthTag && strengthTag.textContent.includes("강점: 라이브 · 음색"));
  assert.ok(!box.textContent.includes("11.1") && !box.textContent.includes("9.7") && !box.textContent.includes("4.9"), "no numeric scores in rationale drawer");
});

test("shareCard shows '복사 실패' when navigator.clipboard.writeText is unavailable", async () => {
  setupDom();
  const prevLoc = globalThis.location;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  delete globalThis.location;
  try {
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
  } catch {
    // Some Node versions expose read-only global navigator; skip mutation if frozen
  }
  try {
    const { state } = await import("../app/store.js");
    const { renderScorecard } = await import("../app/scorecard.js");
    state.repo = { channels, videos, overrides, ratings, baseline, fingerprint: fingerprintRepo(ratings, overrides) };

    const root = new FakeEl("div");
    renderScorecard(root);
    const shareBtn = all(root, (e) => hasClass(e, "share-btn"))[0];
    const card = all(root, (e) => hasClass(e, "member-card"))[0];
    const statusEl = all(card, (e) => hasClass(e, "share-status"))[0];

    // Verify source guard directly + runtime click when navigator lacks clipboard
    const scorecardSrc = readFileSync(path.join(ROOT, "app", "scorecard.js"), "utf8");
    assert.match(scorecardSrc, /!globalThis\.navigator\?\.clipboard\?\.writeText/);

    if (!globalThis.navigator?.clipboard?.writeText && !globalThis.navigator?.share) {
      await shareBtn.listeners.click[0]({ stopPropagation() {} });
      assert.equal(statusEl.textContent, "복사 실패");
    }
  } finally {
    if (prevLoc !== undefined) globalThis.location = prevLoc;
    if (prevNav) {
      try { Object.defineProperty(globalThis, "navigator", prevNav); } catch {}
    }
  }
});

test("main.js gates #memwarn behind ADMIN, style.css keeps 2x2 summary on <=400px and leaves TODO verify colors", () => {
  const mainSrc = readFileSync(path.join(ROOT, "app", "main.js"), "utf8");
  assert.match(mainSrc, /if\s*\(\s*ADMIN\s*&&\s*!storageOk\s*\)\s*document\.getElementById\("memwarn"\)\.hidden\s*=\s*false/);

  const css = readFileSync(path.join(ROOT, "app", "style.css"), "utf8");
  const idx400 = css.indexOf("@media (max-width: 400px)");
  assert.ok(idx400 !== -1, "@media (max-width: 400px) exists");
  const block400 = css.slice(idx400, css.indexOf("@media (prefers-reduced-motion", idx400));
  assert.match(block400, /\.summary,\s*\.summary\.summary-5\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

  // Verify 4 TODO verify member colors remain untouched
  assert.match(css, /--c-airi-kanna:\s*#5b6ee1;.*TODO verify/);
  assert.match(css, /--c-sakihane-fuya:\s*#f472b6;.*TODO verify/);
  assert.match(css, /--c-shirayuki-hina:\s*#fda4af;.*TODO verify/);
  assert.match(css, /--c-kogane-rang:\s*#f59e0b;.*TODO verify/);
});
