// Hand-drawn SVG charts (no dependencies). They only draw values produced by lib/derive.mjs & lib/analytics.mjs.
import { s, h, add, fmt1 } from "./dom.js";
import { RUBRIC_ITEMS, CATEGORIES } from "../lib/derive.mjs";

export const CAT_COLORS = { solo_cover: "var(--c-solo)", collab_cover: "var(--c-collab)", live_special: "var(--c-live)", original: "var(--c-orig)" };
const COUNTED = CATEGORIES.filter((c) => c.counted);

function title(text) {
  return h("h3", { class: "chart-title" }, text, " ", h("span", { class: "tag" }, "Gemini AI 평가"));
}

/** 10-axis radar. Each axis = value / item max (0..1). */
export function radarChart(card, compareCard = null) {
  const cmp = compareCard && compareCard.key !== card?.key && compareCard.rubricItems ? compareCard : null;
  const styleVars = card?.key
    ? `--radar: var(--c-${card.key}); --radar-edge: var(--e-${card.key})${cmp ? `; --radar-cmp: var(--c-${cmp.key}); --radar-cmp-edge: var(--e-${cmp.key})` : ""}`
    : null;
  const wrap = h("figure", {
    class: "chart",
    style: styleVars,
  }, title(cmp ? `${card.displayName} vs ${cmp.displayName} 루브릭 레이더` : `${card.displayName} 루브릭 레이더`));
  if (!card.rubricItems) {
    wrap.append(h("p", { class: "muted" }, "루브릭 10항목이 모두 입력되지 않아 표시할 수 없습니다."));
    return wrap;
  }
  const size = 320, cx = size / 2, cy = size / 2 + 4, R = 105;
  const n = RUBRIC_ITEMS.length;
  const pt = (i, f) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [cx + Math.cos(a) * R * f, cy + Math.sin(a) * R * f];
  };
  const svg = s("svg", {
    viewBox: `0 0 ${size} ${size + 8}`,
    role: "img",
    "aria-label": cmp ? `${card.displayName} vs ${cmp.displayName} 루브릭 레이더 차트` : `${card.displayName} 루브릭 레이더 차트`,
    class: "svg-chart",
  });
  for (const f of [0.25, 0.5, 0.75, 1]) {
    svg.append(s("polygon", { class: "gridline", points: RUBRIC_ITEMS.map((_, i) => pt(i, f).join(",")).join(" ") }));
  }
  RUBRIC_ITEMS.forEach((it, i) => {
    const [x, y] = pt(i, 1);
    svg.append(s("line", { class: "gridline", x1: cx, y1: cy, x2: x, y2: y }));
    const [lx, ly] = pt(i, 1.2);
    svg.append(s("text", { class: "axis-label", x: lx, y: ly, "text-anchor": "middle", "dominant-baseline": "middle" }, it.label));
  });
  const pts = RUBRIC_ITEMS.map((it, i) => pt(i, Math.max(0, Math.min(1, card.rubricItems[it.key] / it.max))));
  svg.append(s("polygon", { class: "radar-area", points: pts.map((p) => p.join(",")).join(" ") }));
  RUBRIC_ITEMS.forEach((it, i) => {
    svg.append(
      s("circle", { class: "radar-dot", cx: pts[i][0], cy: pts[i][1], r: 4 }, s("title", {}, `${it.label}: ${fmt1(card.rubricItems[it.key])} / ${it.max}`)),
    );
  });
  if (cmp) {
    const cPts = RUBRIC_ITEMS.map((it, i) => pt(i, Math.max(0, Math.min(1, cmp.rubricItems[it.key] / it.max))));
    svg.append(s("polygon", { class: "radar-compare-area", points: cPts.map((p) => p.join(",")).join(" ") }));
    RUBRIC_ITEMS.forEach((it, i) => {
      svg.append(
        s("circle", { class: "radar-compare-dot", cx: cPts[i][0], cy: cPts[i][1], r: 3.5 }, s("title", {}, `${cmp.displayName} ${it.label}: ${fmt1(cmp.rubricItems[it.key])} / ${it.max}`)),
      );
    });
  }
  add(wrap, svg);
  if (cmp) {
    wrap.append(
      h("p", { class: "legend" },
        h("i", { class: "sw", style: "background:var(--radar-edge, var(--radar))" }), card.displayName,
        h("i", { class: "sw", style: "background:var(--radar-cmp-edge, var(--radar-cmp))" }), cmp.displayName),
    );
  }
  return wrap;
}

/** Side-by-side 10-item rubric comparison table + top 2 relative advantages per member. */
export function memberComparisonTable(cardA, cardB) {
  if (!cardA?.rubricItems || !cardB?.rubricItems || cardA.key === cardB.key) return null;

  const diffs = RUBRIC_ITEMS.map((it) => {
    const vA = cardA.rubricItems[it.key];
    const vB = cardB.rubricItems[it.key];
    const diff = vA - vB;
    return { it, vA, vB, diff, rel: diff / it.max };
  });

  const advA = diffs.filter((d) => d.diff > 0).sort((x, y) => y.rel - x.rel || y.diff - x.diff).slice(0, 2).map((d) => d.it.label);
  const advB = diffs.filter((d) => d.diff < 0).sort((x, y) => x.rel - y.rel || x.diff - y.diff).slice(0, 2).map((d) => d.it.label);

  const fmtDiff = (d) => (Math.abs(d) < 0.05 ? "0.0" : `${d > 0 ? "+" : ""}${fmt1(d)}`);
  const diffCls = (d) => `num ${Math.abs(d) < 0.05 ? "muted" : d > 0 ? "delta-pos" : "delta-neg"}`;
  const totalDiff = (cardA.rubricTotal ?? 0) - (cardB.rubricTotal ?? 0);

  return h("div", { class: "chart compare-table-wrap" },
    h("h3", { class: "chart-title" }, `${cardA.displayName} vs ${cardB.displayName} 항목 비교`),
    h("table", { class: "compare-table" },
      h("thead", {},
        h("tr", {},
          h("th", {}, "항목"),
          h("th", { class: "num" }, cardA.displayName),
          h("th", { class: "num" }, cardB.displayName),
          h("th", { class: "num" }, "차이"),
        ),
      ),
      h("tbody", {},
        diffs.map(({ it, vA, vB, diff }) => h("tr", {},
          h("td", {}, it.label, h("span", { class: "tiny muted" }, ` /${it.max}`)),
          h("td", { class: "num" }, fmt1(vA)),
          h("td", { class: "num" }, fmt1(vB)),
          h("td", { class: diffCls(diff) }, fmtDiff(diff)),
        )),
        h("tr", { class: "compare-total-row" },
          h("td", {}, h("strong", {}, "총점")),
          h("td", { class: "num" }, h("strong", {}, fmt1(cardA.rubricTotal))),
          h("td", { class: "num" }, h("strong", {}, fmt1(cardB.rubricTotal))),
          h("td", { class: diffCls(totalDiff) }, h("strong", {}, fmtDiff(totalDiff))),
        ),
      ),
    ),
    h("p", { class: "small muted compare-summary" },
      `${cardA.displayName} 우세: ${advA.length ? advA.join(", ") : "없음"} · ${cardB.displayName} 우세: ${advB.length ? advB.join(", ") : "없음"}`),
  );
}

/** Half-year AI vocal trajectory line + area chart for a member (>= 2 periods). */
export function timelineChart(displayName, memberKey, timeline) {
  if (!timeline || !Array.isArray(timeline.periods) || timeline.periods.length < 2) return null;
  const { periods, delta, firstPeriod, lastPeriod, totalSongs } = timeline;
  const W = 560, H = 220, left = 46, right = 26, top = 24, bottom = 34;
  const pw = W - left - right;
  const ph = H - top - bottom;

  const totals = periods.map((p) => p.total);
  let yMin = Math.max(0, Math.floor((Math.min(...totals) - 3) / 5) * 5);
  let yMax = Math.min(100, Math.ceil((Math.max(...totals) + 3) / 5) * 5);
  if (yMax - yMin < 10) {
    yMin = Math.max(0, yMin - 5);
    yMax = Math.min(100, yMax + 5);
  }
  if (yMax <= yMin) yMax = Math.min(100, yMin + 10);

  const svg = s("svg", {
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": `${displayName} 시기별 보컬 추이 차트`,
    class: "svg-chart",
  });

  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const val = yMin + (yMax - yMin) * t;
    const y = top + ph * (1 - t);
    svg.append(s("line", { class: "gridline", x1: left, y1: y, x2: W - right, y2: y }));
    svg.append(s("text", { class: "axis-label muted-svg", x: left - 6, y: y + 4, "text-anchor": "end" }, fmt1(val)));
  }

  const pts = periods.map((p, i) => {
    const x = left + (pw * i) / (periods.length - 1);
    const frac = Math.max(0, Math.min(1, (p.total - yMin) / (yMax - yMin)));
    const y = top + ph * (1 - frac);
    return { x, y, p };
  });

  const baseY = top + ph;
  const areaPoints = [
    `${pts[0].x},${baseY}`,
    ...pts.map((pt) => `${pt.x},${pt.y}`),
    `${pts[pts.length - 1].x},${baseY}`,
  ].join(" ");
  const linePoints = pts.map((pt) => `${pt.x},${pt.y}`).join(" ");

  svg.append(s("polygon", { class: "timeline-area", points: areaPoints }));
  svg.append(s("polyline", { class: "timeline-line", points: linePoints, fill: "none" }));

  for (const { x, y, p } of pts) {
    svg.append(s("text", { class: "axis-label", x, y: H - 10, "text-anchor": "middle" }, p.period));
    svg.append(
      s("circle", { class: "timeline-dot", cx: x, cy: y, r: 4.5 },
        s("title", {}, `${p.period}: ${fmt1(p.total)} (${p.n}곡)`)),
    );
    svg.append(s("text", { class: "val", x, y: Math.max(top + 10, y - 9), "text-anchor": "middle" }, fmt1(p.total)));
  }

  const deltaLabel = `${delta >= 0 ? "+" : ""}${fmt1(delta)}`;
  const trendCls = `trend-badge ${Math.abs(delta) < 0.05 ? "flat" : delta > 0 ? "pos" : "neg"}`;
  const wrap = h("figure", {
    class: "chart timeline-chart",
    style: `--accent: var(--c-${memberKey}); --accent-edge: var(--e-${memberKey})`,
  },
    h("div", { class: "timeline-head" },
      title(`${displayName} 시기별 보컬 추이`),
      h("span", { class: trendCls }, `${deltaLabel} (${firstPeriod} → ${lastPeriod})`),
    ),
  );
  add(wrap, svg, h("p", { class: "legend" }, `반기별 AI 평가 곡 보정 평균 (${totalSongs}곡)`));
  return wrap;
}

/** Horizontal bars: A (rubric total) and optionally B (song average) per member. */
export function abChart(cards, { showB = true } = {}) {
  const heading = showB ? "멤버별 A(루브릭) / B(곡 평균)" : "멤버별 A(루브릭) 총점";
  const wrap = h("figure", { class: "chart" }, title(heading));
  const rowH = showB ? 38 : 24, left = 92, right = showB ? 90 : 54, W = 560;
  const H = cards.length * rowH + 10;
  const svg = s("svg", {
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": showB ? "멤버별 A와 B 비교 막대" : "멤버별 A 루브릭 총점 막대",
    class: "svg-chart",
  });
  const scale = (v) => ((W - left - right) * v) / 100;
  cards.forEach((c, i) => {
    const y = i * rowH + 4;
    svg.append(s("text", { class: "axis-label", x: left - 6, y: y + 13, "text-anchor": "end" }, c.displayName));
    if (c.rubricTotal !== null) {
      svg.append(s("rect", { class: "bar-a", x: left, y, width: scale(c.rubricTotal), height: showB ? 13 : 15 }, s("title", {}, `${c.displayName} A ${fmt1(c.rubricTotal)} (${c.grade})`)));
      svg.append(s("text", { class: "val", x: left + scale(c.rubricTotal) + 4, y: y + 11 }, `A ${fmt1(c.rubricTotal)}`));
    }
    if (showB && c.songAvg !== null) {
      svg.append(s("rect", { class: "bar-b", x: left, y: y + 16, width: scale(c.songAvg), height: 13 }, s("title", {}, `${c.displayName} B ${fmt1(c.songAvg)} (${c.songAvgN}곡)`)));
      svg.append(s("text", { class: "val", x: left + scale(c.songAvg) + 4, y: y + 27 }, `B ${fmt1(c.songAvg)} (${c.songAvgN}곡)`));
    }
    if (showB && c.unratedCount) svg.append(s("text", { class: "val muted-svg", x: W - 4, y: y + 11, "text-anchor": "end" }, `미채점 ${c.unratedCount}`));
  });
  const legend = showB
    ? h("p", { class: "legend" }, h("i", { class: "sw sw-a" }), "A 루브릭 ", h("i", { class: "sw sw-b" }), "B 곡 평균 · 미채점 영상은 B에서 제외")
    : h("p", { class: "legend" }, h("i", { class: "sw sw-a" }), "A 루브릭 총점 (100점 만점)");
  add(wrap, svg, legend);
  return wrap;
}

/** Stacked bars of archive slots per category. */
export function categoryChart(cards) {
  const wrap = h("figure", { class: "chart" }, title("멤버 슬롯 카테고리 구성"));
  const rowH = 24, left = 92, W = 560;
  const max = Math.max(1, ...cards.map((c) => c.slots.total));
  const H = cards.length * rowH + 6;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "멤버별 카테고리 누적 막대", class: "svg-chart" });
  cards.forEach((c, i) => {
    const y = i * rowH + 3;
    svg.append(s("text", { class: "axis-label", x: left - 6, y: y + 12, "text-anchor": "end" }, c.displayName));
    let x = left;
    for (const cat of COUNTED) {
      const w = ((W - left - 40) * c.slots[cat.key]) / max;
      if (w > 0) {
        svg.append(s("rect", { x, y, width: w, height: 16, fill: CAT_COLORS[cat.key] }, s("title", {}, `${c.displayName} ${cat.label} ${c.slots[cat.key]}`)));
        x += w;
      }
    }
    svg.append(s("text", { class: "val", x: x + 4, y: y + 12 }, String(c.slots.total)));
  });
  const legend = h("p", { class: "legend" }, COUNTED.map((c) => [h("i", { class: "sw", style: `background:${CAT_COLORS[c.key]}` }), `${c.label} `]));
  add(wrap, svg, legend);
  return wrap;
}
