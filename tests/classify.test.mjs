import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../lib/classify.mjs";
import { readJson } from "./load.mjs";

const lock = readJson("data/channels-lock.json");
const fx = readJson("tests/fixtures/classification-cases.json");
const videos = readJson("data/videos.json");

for (const c of fx.cases) {
  test(`classify ${c.id}`, () => {
    const r = classify(c.input, lock, c.ctx ?? {});
    const e = c.expected;
    assert.equal(r.category, e.category, "category");
    assert.equal(r.reviewRequired, e.reviewRequired, "reviewRequired");
    if (e.membersMode !== "any") assert.deepEqual([...r.members].sort(), [...e.members].sort(), "members");
    for (const reason of e.reasons ?? []) assert.ok(r.reviewReasons.includes(reason), `reason ${reason} in ${r.reviewReasons}`);
  });
}

const seeds = Object.values(videos.videos).filter((v) => v.source === "seed");

test("seed count is 27", () => assert.equal(seeds.length, 27));

for (const v of seeds) {
  test(`seed ${v.videoId} reclassifies to stored auto`, () => {
    const r = classify({ title: v.title, channelKey: v.channelKey, publishedAt: v.publishedAt, isShort: v.isShort ?? null }, lock);
    assert.equal(r.category, v.auto.category);
    assert.deepEqual([...r.members].sort(), [...v.auto.members].sort());
    assert.equal(r.reviewRequired, v.auto.reviewRequired);
    assert.deepEqual([...r.reviewReasons].sort(), [...v.auto.reviewReasons].sort());
    assert.deepEqual(r.matchedRules, v.auto.matchedRules);
  });
}

test("non_music / excluded never carry member-related review reasons", () => {
  const r = classify({ title: "스텔라이브 MVP 시상식 3기", channelKey: "stellive", publishedAt: "2026-11-01" }, lock);
  assert.equal(r.category, "non_music");
  assert.deepEqual(r.reviewReasons, []);
});

test("group expansion respects join/graduation dates", () => {
  const early = classify({ title: "스텔라이브 'STAR TRAIL' Official MV", channelKey: "stellive", publishedAt: "2024-06-01" }, lock);
  assert.ok(early.members.includes("airi-kanna"));
  assert.ok(!early.members.includes("tokino-meri"));
  const late = classify({ title: "스텔라이브 'STAR TRAIL' Official MV", channelKey: "stellive", publishedAt: "2026-11-05" }, lock);
  assert.ok(!late.members.includes("airi-kanna"));
  assert.ok(late.members.includes("tokino-meri"));
});

test("OST + Cover classifies as solo_cover or collab_cover without category_conflict", () => {
  for (const [title, channelKey] of [
    ["생명의 꽃 [아주르 프로밀리아 OST / 미나모토 치요]ㅣ아카네 리제(Akane Lize)【COVER】", "akane-lize"],
    ["「APPETITE」『명조: 워더링 웨이브 / 안나 OST』 / 토키노 메리 (Tokino Mary) Cover", "tokino-meri"],
  ]) {
    const r = classify({ title, channelKey, publishedAt: "2026-11-01" }, lock);
    assert.equal(r.category, "solo_cover", title);
    assert.deepEqual(r.members, [channelKey], title);
    assert.equal(r.reviewRequired, false, title);
    assert.deepEqual(r.reviewReasons, [], title);
  }

  const collab = classify({
    title: "「APPETITE」『명조: 워더링 웨이브 OST』 / 토키노 메리 x 아카네 리제 Cover",
    channelKey: "tokino-meri",
    publishedAt: "2026-11-01",
  }, lock);
  assert.equal(collab.category, "collab_cover");
  assert.deepEqual([...collab.members].sort(), ["akane-lize", "tokino-meri"]);
  assert.equal(collab.reviewRequired, false);
  assert.deepEqual(collab.reviewReasons, []);
});

test("OST without Cover classifies as original; strong ORIGINAL + Cover still flags category_conflict", () => {
  const ostOnly = classify({
    title: "Burning Line [이터널리턴 Super Masters OST] l 유즈하 리코(Yuzuha Riko) x 사키하네 후야(Sakihane Huya)",
    channelKey: "yuzuha-riko",
    publishedAt: "2026-11-01",
  }, lock);
  assert.equal(ostOnly.category, "original");
  assert.deepEqual([...ostOnly.members].sort(), ["sakihane-fuya", "yuzuha-riko"]);
  assert.equal(ostOnly.reviewRequired, false);
  assert.deepEqual(ostOnly.reviewReasons, []);

  const conflict = classify({
    title: "마음악보 Official MV (Cover by 아카네 리제)",
    channelKey: "akane-lize",
    publishedAt: "2026-11-01",
  }, lock);
  assert.equal(conflict.category, "original");
  assert.equal(conflict.reviewRequired, true);
  assert.ok(conflict.reviewReasons.includes("category_conflict"));
});

test("Music Video / Official Video / Official Sound Track classify as original", () => {
  for (const title of [
    "아오쿠모 린 'Maid My Way' Music Video",
    "아카네 리제 'Ready to Fire!' Official Video",
    "시라유키 히나 'Seed of Hope' Official Sound Track",
  ]) {
    const r = classify({ title, channelKey: "stellive", publishedAt: "2026-11-01" }, lock);
    assert.equal(r.category, "original", title);
  }
});

test("Korean vowel pipe ㅣ acts as separator before Cover", () => {
  const r = classify({
    title: "空奏列車 (Orangestar) Coverㅣ 藍璃かんな x VESPERBELL ヨミ",
    channelKey: "airi-kanna",
    publishedAt: "2024-09-06",
  }, lock);
  assert.equal(r.category, "solo_cover");
  assert.deepEqual(r.members, ["airi-kanna"]);
});
