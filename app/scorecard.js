import { h, s, clear, fmt1, add } from "./dom.js";
import { derived, state } from "./store.js";
import { RUBRIC_ITEMS, CATEGORIES } from "../lib/derive.mjs";
import { formatDateOnly } from "../lib/song-search.mjs";
import { computeRecentActivity, computeMostCoveredSongs } from "../lib/analytics.mjs";
import { radarChart, abChart, categoryChart, memberComparisonTable } from "./charts.js";

let sortMode = "A";
let radarMember = null;
let radarCompare = "";

const isAdmin = () => new URLSearchParams(globalThis.location?.search ?? "").has("admin");

/** Test hook to switch dashboard sort mode ("A" | "B"). */
export function setSortMode(mode) { sortMode = mode === "B" ? "B" : "A"; }

function unitLabel(key) {
  return state.repo.channels.units.find((u) => u.key === key)?.label ?? "";
}

function buildShareUrl(key) {
  const loc = globalThis.location;
  if (!loc) return `#tab=members&member=${encodeURIComponent(key)}`;
  const base = loc.origin && loc.origin !== "null" && loc.pathname !== undefined
    ? `${loc.origin}${loc.pathname}${loc.search ?? ""}`
    : String(loc.href ?? "").split("#")[0];
  return `${base}#tab=members&member=${encodeURIComponent(key)}`;
}

function aiSummaryText(c) {
  if (c.aiSongsN > 0 && c.priorRubricTotal != null && c.aiRubricTotal != null) {
    return `AI 평가 ${c.aiSongsN}곡 반영 · 기준 AI ${fmt1(c.priorRubricTotal)} · 곡별 AI ${fmt1(c.aiRubricTotal)} → 통합 ${fmt1(c.rubricTotal)}`;
  }
  if (c.aiSongsN > 0) return `AI 평가 ${c.aiSongsN}곡 반영`;
  if (c.aiSongsN === 0 && c.priorRubricTotal != null) return `기준 AI ${fmt1(c.priorRubricTotal)} (곡별 AI 미반영)`;
  return null;
}

function resolveMemberColors(key) {
  const fallback = { accent: "#a855f7", edge: "#c084fc", on: "#090b16" };
  try {
    const cs = globalThis.getComputedStyle?.(document.documentElement);
    if (!cs) return fallback;
    const accent = cs.getPropertyValue(`--c-${key}`).trim() || fallback.accent;
    const edge = cs.getPropertyValue(`--e-${key}`).trim() || accent;
    const on = cs.getPropertyValue(`--on-${key}`).trim() || fallback.on;
    return { accent, edge, on };
  } catch {
    return fallback;
  }
}

async function shareCard(c, statusEl) {
  const url = buildShareUrl(c.key);
  if (globalThis.navigator?.share) {
    try {
      await globalThis.navigator.share({ title: `${c.displayName} · 스텔라이브 보컬 아카이브`, url });
      statusEl.textContent = "공유됨";
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }
  try {
    if (!globalThis.navigator?.clipboard?.writeText) throw new Error("clipboard unavailable");
    await globalThis.navigator.clipboard.writeText(url);
    statusEl.textContent = "링크 복사됨";
  } catch {
    statusEl.textContent = "복사 실패";
  }
}

function exportMemberCardPng(c) {
  const canvas = document.createElement?.("canvas");
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;
  const admin = isAdmin();
  const W = 680, H = 440, DPR = 2;
  canvas.width = W * DPR;
  canvas.height = H * DPR;
  ctx.scale(DPR, DPR);

  const { accent, edge, on } = resolveMemberColors(c.key);

  // Dark Starlight background
  ctx.fillStyle = "#090b16";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(130, 70, 10, 130, 70, 320);
  glow.addColorStop(0, `${accent}44`);
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Glass card frame
  ctx.fillStyle = "rgba(20, 24, 42, 0.85)";
  ctx.strokeStyle = edge;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(18, 18, W - 36, H - 36, 18);
  ctx.fill();
  ctx.stroke();

  const fontSans = '"Pretendard Variable", Pretendard, system-ui, sans-serif';

  // Header: Rank, Name, Unit, Score, Grade
  ctx.fillStyle = edge;
  ctx.font = `800 26px ${fontSans}`;
  ctx.fillText(c.rankA ? `#${c.rankA}` : "-", 38, 66);

  ctx.fillStyle = "#ffffff";
  ctx.font = `800 24px ${fontSans}`;
  ctx.fillText(c.displayName, 96, 65);

  ctx.fillStyle = "#9aa4c4";
  ctx.font = `600 13px ${fontSans}`;
  const subUnit = [unitLabel(c.unit), c.status === "graduated" ? "졸업" : null].filter(Boolean).join(" · ");
  ctx.fillText(subUnit, 96, 86);

  ctx.textAlign = "right";
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 32px ${fontSans}`;
  ctx.fillText(c.rubricTotal === null ? "-" : fmt1(c.rubricTotal), W - 40, 68);

  if (c.grade) {
    const gw = 44, gh = 22, gx = W - 40 - gw, gy = 76;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(gx, gy, gw, gh, 11);
    ctx.fill();
    ctx.fillStyle = on;
    ctx.font = `800 13px ${fontSans}`;
    ctx.textAlign = "center";
    ctx.fillText(c.grade, gx + gw / 2, gy + 15.5);
  }
  ctx.textAlign = "left";

  // Prior / AI / Blended summary
  const summaryLine = aiSummaryText(c) ?? `물리 ${fmt1(c.physical)}/55 · 해석 ${fmt1(c.interpretive)}/45`;
  ctx.fillStyle = "#cbd5f5";
  ctx.font = `600 12.5px ${fontSans}`;
  ctx.fillText(summaryLine, 38, 116);

  // 10-axis radar on left
  const cx = 195, cy = 266, R = 96;
  const n = RUBRIC_ITEMS.length;
  const pt = (i, f) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [cx + Math.cos(a) * R * f, cy + Math.sin(a) * R * f];
  };
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 1;
  for (const f of [0.25, 0.5, 0.75, 1]) {
    ctx.beginPath();
    RUBRIC_ITEMS.forEach((_, i) => {
      const [x, y] = pt(i, f);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
  }
  RUBRIC_ITEMS.forEach((it, i) => {
    const [x, y] = pt(i, 1);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(x, y);
    ctx.stroke();
    const [lx, ly] = pt(i, 1.22);
    ctx.fillStyle = "#cbd5f5";
    ctx.font = `600 11px ${fontSans}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(it.label, lx, ly);
  });
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  if (c.rubricItems) {
    const pts = RUBRIC_ITEMS.map((it, i) => pt(i, Math.max(0, Math.min(1, c.rubricItems[it.key] / it.max))));
    ctx.beginPath();
    pts.forEach(([x, y], i) => { if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.closePath();
    ctx.save();
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = edge;
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.fillStyle = edge;
    for (const [x, y] of pts) {
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Right column metrics
  const rx = 380;
  ctx.fillStyle = "#eef2ff";
  ctx.font = `700 14px ${fontSans}`;
  ctx.fillText(`물리 ${fmt1(c.physical)} / 55   ·   해석 ${fmt1(c.interpretive)} / 45`, rx, 165);

  ctx.fillStyle = "#9aa4c4";
  ctx.font = `600 12px ${fontSans}`;
  RUBRIC_ITEMS.forEach((it, i) => {
    const col = i < 5 ? 0 : 1;
    const row = i % 5;
    const ix = rx + col * 135;
    const iy = 196 + row * 24;
    const val = c.rubricItems?.[it.key];
    ctx.fillStyle = "#9aa4c4";
    ctx.fillText(it.label, ix, iy);
    ctx.fillStyle = "#eef2ff";
    ctx.fillText(val == null ? "-" : `${fmt1(val)}/${it.max}`, ix + 44, iy);
  });

  if (admin) {
    const bStr = c.songAvg === null ? "B. 곡 평균 없음 (미채점)" : `B. 곡 평균 ${fmt1(c.songAvg)} (${c.songAvgN}곡)`;
    ctx.fillStyle = "#eef2ff";
    ctx.font = `700 13px ${fontSans}`;
    ctx.fillText(bStr, rx, 336);
    ctx.fillStyle = "#9aa4c4";
    ctx.font = `500 12px ${fontSans}`;
    ctx.fillText(`아카이브 슬롯 합계 ${c.slots.total} · 미채점 ${c.unratedCount}`, rx, 358);
  } else {
    ctx.fillStyle = "#9aa4c4";
    ctx.font = `500 12px ${fontSans}`;
    ctx.fillText(`아카이브 슬롯 합계 ${c.slots.total}`, rx, 344);
  }

  // Footer
  ctx.fillStyle = "#9aa4c4";
  ctx.font = `500 11px ${fontSans}`;
  ctx.fillText("STELLIVE VOCAL ARCHIVE · 비공식 Gemini AI 평가", 38, H - 34);

  const triggerDownload = (href) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = `${c.key}-scorecard.png`;
    a.click?.();
  };
  if (typeof canvas.toBlob === "function") {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      triggerDownload(url);
      setTimeout(() => URL.revokeObjectURL?.(url), 1000);
    }, "image/png");
  } else if (typeof canvas.toDataURL === "function") {
    triggerDownload(canvas.toDataURL("image/png"));
  }
}

function statIcon(kind) {
  const attrs = { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "stat-svg" };
  if (kind === "video") {
    return s("svg", attrs,
      s("rect", { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
      s("polygon", { points: "10,9 16,12 10,15" }),
    );
  }
  if (kind === "members") {
    return s("svg", attrs,
      s("path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }),
      s("circle", { cx: 9, cy: 7, r: 4 }),
      s("path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" }),
      s("path", { d: "M16 3.13a4 4 0 0 1 0 7.75" }),
    );
  }
  if (kind === "music") {
    return s("svg", attrs,
      s("path", { d: "M9 18V5l12-2v13" }),
      s("circle", { cx: 6, cy: 18, r: 3 }),
      s("circle", { cx: 18, cy: 16, r: 3 }),
    );
  }
  return s("svg", attrs,
    s("rect", { x: 5, y: 4, width: 14, height: 17, rx: 2 }),
    s("path", { d: "M9 2h6v4H9z" }),
    s("path", { d: "M9 12l2 2 4-4" }),
  );
}

function heroBanner() {
  return h("section", { class: "card hero" },
    h("span", { class: "hero-eyebrow" }, "WELCOME TO STELLIVE"),
    h("h2", { class: "hero-title" }, "스텔라이브 음악 아카이브"),
    h("p", { class: "hero-sub" }, "멤버들의 음악 활동과 다양한 노래 영상을 한곳에서."),
    h("div", { class: "hero-tags" },
      h("span", { class: "hero-tag tag-music" }, "MUSIC"),
      h("span", { class: "hero-tag tag-archive" }, "ARCHIVE"),
      h("span", { class: "hero-tag tag-stats" }, "STATISTICS"),
    ),
  );
}

function statCard(kind, value, label, sub) {
  return h("div", { class: "stat" },
    h("span", { class: "stat-icon" }, statIcon(kind)),
    h("b", { class: "stat-num" }, value),
    h("span", { class: "stat-label" }, label),
    sub ? h("span", { class: "stat-sub tiny muted" }, sub) : null,
  );
}

function memberCard(c, openMember, admin) {
  const bars = RUBRIC_ITEMS.map((it) => {
    const v = c.rubricItems?.[it.key];
    return h(
      "div",
      { class: "bar-row", title: `${it.label} ${fmt1(v ?? null)} / ${it.max}` },
      h("span", { class: "bar-label" }, it.label),
      h("span", { class: "bar-track" }, h("span", { class: `bar-fill ${it.group}`, style: `width:${v == null ? 0 : (v / it.max) * 100}%` })),
      h("span", { class: "bar-val" }, v == null ? "-" : `${fmt1(v)}/${it.max}`),
    );
  });
  const bText =
    c.songAvg === null
      ? "B. 곡 평균 없음 (미채점)"
      : `B. 곡 평균 ${fmt1(c.songAvg)} (${c.songAvgN}곡)`;
  const aiText = aiSummaryText(c);
  const statusEl = h("span", { class: "share-status tiny muted", role: "status", "aria-live": "polite" });
  const shareBtn = h("button", {
    type: "button",
    class: "small-btn share-btn",
    onclick: async (e) => {
      e?.stopPropagation?.();
      await shareCard(c, statusEl);
    },
  }, "공유");
  const pngBtn = h("button", {
    type: "button",
    class: "small-btn png-btn",
    onclick: (e) => {
      e?.stopPropagation?.();
      exportMemberCardPng(c);
    },
  }, "카드 저장");
  const metaCountLine = admin
    ? h("p", { class: "small muted" }, `미채점 ${c.unratedCount} · 삭제됨 ${c.deletedCount}`)
    : c.deletedCount > 0
      ? h("p", { class: "small muted" }, `삭제됨 ${c.deletedCount}`)
      : null;
  const footNote = admin
    ? "A = 멤버 루브릭(10항목 · Gemini AI 반영), B = 채점된 영상 평균. 비공식 평가."
    : "A = 멤버 루브릭(10항목 · Gemini AI 반영). 비공식 평가.";

  return h(
    "article",
    { class: "card member-card", style: `--accent: var(--c-${c.key}); --accent-edge: var(--e-${c.key}); --grade-fg: var(--on-${c.key}, #090b16)` },
    h(
      "header",
      { class: "card-head" },
      h("span", { class: "rank" }, c.rankA ? `#${c.rankA}` : "-"),
      h("div", {},
        h("button", {
          type: "button",
          class: "member-card-btn",
          "aria-label": `${c.displayName} 노래 모음 보기`,
          onclick: () => openMember?.(c.key),
        }, h("strong", { class: "name" }, c.displayName)),
        h("div", { class: "muted small" }, unitLabel(c.unit), c.status === "graduated" ? h("span", { class: "badge grad" }, "졸업") : null)),
      h("div", { class: "a-block" },
        h("div", { class: "a-score" }, c.rubricTotal === null ? "-" : fmt1(c.rubricTotal)),
        c.grade ? h("span", { class: `grade g-${c.grade.replace("+", "p")}` }, c.grade) : null),
    ),
    h("p", { class: "small" }, h("strong", {}, "A. 루브릭 총점"), ` (Gemini AI 평가) · 물리 ${fmt1(c.physical)}/55 · 해석 ${fmt1(c.interpretive)}/45`),
    aiText ? h("p", { class: "small muted ai-blended" }, aiText) : null,
    h("details", { class: "bars-details" },
      h("summary", { class: "bars-summary" }, "세부 항목 10개 보기"),
      h("div", { class: "bars" }, bars),
    ),
    admin
      ? h("p", { class: "b-line" }, h("strong", {}, bText),
          c.rankB !== null ? [" ", h("span", { class: "badge" }, `B 순위 #${c.rankB}`)] : null)
      : null,
    h("p", { class: "slots small" }, "아카이브 슬롯 ",
      CATEGORIES.filter((k) => k.counted).map((k) => h("span", { class: "slot" }, `${k.label} ${c.slots[k.key]}`)),
      h("strong", {}, ` 합계 ${c.slots.total}`)),
    metaCountLine,
    h("footer", { class: "member-card-foot" },
      h("p", { class: "tiny muted member-card-note" }, footNote),
      h("span", { class: "member-card-hint", "aria-hidden": "true" }, "노래 모음 보기 →"),
    ),
    h("div", { class: "card-actions" }, shareBtn, pngBtn, statusEl),
  );
}

function activitySection(d) {
  const memberNameMap = new Map(d.memberCards.map((c) => [c.key, c.displayName]));
  const channels = state.repo?.channels?.channels ?? [];
  const aliasesOf = (k) => {
    const ch = channels.find((x) => x.key === k);
    return ch ? [ch.displayName, ...(ch.aliases ?? [])] : [];
  };
  const catLabel = (k) => CATEGORIES.find((c) => c.key === k)?.label ?? k;
  const memberNamesText = (keys) => keys.map((k) => memberNameMap.get(k) ?? k).join(", ");

  const { recentUploads, recentEvaluations } = computeRecentActivity({
    videoRows: d.videoRows,
    aiScores: state.repo?.aiScores,
    limit: 6,
  });
  const mostCovered = computeMostCoveredSongs(d.videoRows, { aliasesOf, minMembers: 2, limit: 8 });
  if (!recentUploads.length && !recentEvaluations.length && !mostCovered.length) return null;

  return h("section", { class: "card activity-section", "aria-label": "최근 활동 및 최다 커버 곡" },
    h("div", { class: "activity-grid" },
      h("div", { class: "activity-col" },
        h("h3", { class: "activity-heading" }, "최근 업데이트"),
        recentUploads.length ? h("div", { class: "activity-subblock" },
          h("h4", { class: "activity-subhead muted small" }, "최근 정식 투고"),
          h("ul", { class: "activity-list" }, recentUploads.map((u) => h("li", { class: "activity-item" },
            h("a", { class: "activity-link", href: `#tab=gallery&v=${encodeURIComponent(u.videoId)}` }, u.title),
            h("span", { class: "activity-meta tiny muted" },
              `${memberNamesText(u.members)} · ${catLabel(u.category)} · ${formatDateOnly(u.publishedAt)}`),
          ))),
        ) : null,
        recentEvaluations.length ? h("div", { class: "activity-subblock" },
          h("h4", { class: "activity-subhead muted small" }, "최근 AI 평가"),
          h("ul", { class: "activity-list" }, recentEvaluations.map((ev) => h("li", { class: "activity-item" },
            h("a", { class: "activity-link", href: `#tab=gallery&v=${encodeURIComponent(ev.videoId)}` }, ev.title),
            h("span", { class: "activity-meta tiny muted" },
              `${memberNamesText(ev.members)} · ${formatDateOnly(ev.scoredAt)}${ev.model ? ` · ${ev.model}` : ""}`),
          ))),
        ) : null,
      ),
      h("div", { class: "activity-col" },
        h("h3", { class: "activity-heading" }, "스텔라이브 최다 커버 곡"),
        mostCovered.length
          ? h("ul", { class: "covered-list" }, mostCovered.map((mc) => h("li", { class: "covered-item" },
              h("div", { class: "covered-head" },
                h("a", { class: "activity-link", href: `#tab=gallery&v=${encodeURIComponent(mc.sampleVideoId)}` }, mc.title),
                h("span", { class: "badge covered-count" }, `${mc.memberKeys.length}명 · ${mc.videoCount}영상`),
              ),
              h("div", { class: "chips" }, mc.memberKeys.map((k) => h("span", { class: "chip" }, memberNameMap.get(k) ?? k))),
            )))
          : h("p", { class: "small muted" }, "여러 멤버가 공통으로 커버한 곡 데이터가 없습니다."),
      ),
    ),
  );
}

export function renderScorecard(root, opts = {}) {
  const { openMember, openGallery } = opts ?? {};
  const admin = isAdmin();
  clear(root);
  const d = derived();
  const totalVideos = state.repo?.videos?.totalCollectedVideos ?? Object.keys(state.repo?.videos?.videos ?? {}).length;
  const listedSongs = d.videoRows.filter((r) => r.listed).length;
  const groupCount = d.videoRows.filter((r) => r.counted && r.groupSong).length;
  const evaluableCount = d.uniqueVideos - groupCount;
  const reviewN = d.reviewQueue.length;

  add(root,
    heroBanner(),
    h("section", { class: "summary" },
      statCard("video", totalVideos.toLocaleString("en-US"), "전체 영상", "채널 수집 고유 영상"),
      statCard("members", String(d.memberCards.length), "멤버 수", `멤버 슬롯 ${d.totalSlots.toLocaleString("en-US")} · 삭제 ${d.deletedCount}`),
      statCard("music", evaluableCount.toLocaleString("en-US"), "평가 대상 노래", `정식 투고 ${d.uniqueVideos.toLocaleString("en-US")}곡 (단체 ${groupCount}곡 제외) · 방송노래 포함 ${listedSongs.toLocaleString("en-US")}곡`),
      statCard("review", String(reviewN), "검토 대기", null),
    ),
    h("section", { class: "card search-cta", "aria-label": "노래 갤러리 이동" },
      h("div", { class: "search-cta-copy" },
        h("strong", {}, "노래 검색 & 영상 감상"),
        h("span", { class: "small muted" }, "곡명 검색, 카테고리 필터, 랜덤 재생, AI 감상평은 노래 갤러리에서 이용할 수 있습니다."),
      ),
      h("div", { class: "search-cta-actions" },
        h("button", {
          type: "button",
          class: "cta-btn",
          onclick: () => {
            if (openGallery) openGallery();
            else if (globalThis.location) globalThis.location.hash = "#tab=gallery";
          },
        }, "노래 갤러리에서 곡 검색 →"),
        h("a", { class: "small cta-link", href: "#tab=gallery" }, "갤러리 링크"),
      ),
    ),
    admin
      ? h("div", { class: "sort-bar" },
          h("label", { class: "inline" }, "정렬 ",
            h("select", { onchange: (e) => { sortMode = e.target.value; renderScorecard(root, opts); } },
              h("option", { value: "A", selected: sortMode === "A" }, "A 루브릭 순"),
              h("option", { value: "B", selected: sortMode === "B" }, "B 곡 평균 순위"))))
      : null,
  );
  const activeSort = admin ? sortMode : "A";
  const cards = activeSort === "B"
    ? d.memberCards.filter((c) => c.rankB !== null).sort((a, b) => a.rankB - b.rankB)
    : d.memberCards;
  add(root, h("div", { class: "grid" }, cards.map((c) => memberCard(c, openMember, admin))));

  radarMember ??= d.memberCards[0]?.key;
  const sel = h("select", { onchange: (e) => { radarMember = e.target.value; renderScorecard(root, opts); } },
    d.memberCards.map((c) => h("option", { value: c.key, selected: c.key === radarMember }, c.displayName)));
  const cmpSel = h("select", { "aria-label": "비교 멤버", onchange: (e) => { radarCompare = e.target.value; renderScorecard(root, opts); } },
    h("option", { value: "", selected: radarCompare === "" }, "비교 안 함"),
    d.memberCards.map((c) => h("option", { value: c.key, selected: c.key === radarCompare }, c.displayName)));
  const primaryCard = d.memberCards.find((c) => c.key === radarMember) ?? d.memberCards[0];
  const rawCompare = radarCompare ? (d.memberCards.find((c) => c.key === radarCompare) ?? null) : null;
  const compareCard = rawCompare && rawCompare.key !== primaryCard?.key ? rawCompare : null;

  const charts = h("section", { class: "charts" },
    h("h2", {}, "차트 ", h("span", { class: "tag" }, "Gemini AI 평가")),
    h("div", { class: "radar-controls" },
      h("label", { class: "inline" }, "레이더 멤버 ", sel),
      h("label", { class: "inline" }, "비교 멤버 ", cmpSel),
    ),
    h("div", { class: "compare-layout" },
      radarChart(primaryCard, compareCard),
      compareCard ? memberComparisonTable(primaryCard, compareCard) : null,
    ),
    abChart(d.memberCards, { showB: admin }),
    categoryChart(d.memberCards));
  add(root, charts, activitySection(d));
}
