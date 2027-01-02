/**
 * Usage analytics view for the Hub dashboard (`/dashboard#usage`).
 *
 * `USAGE_DASHBOARD_SCRIPT` is plain browser JavaScript (no build step, no external assets) that
 * defines a global `HelmUsage`: pure helpers (formatting, local time-of-day folding, CSV, query
 * strings, range presets), inline-SVG chart renderers with hover tooltips, and an HTML-string
 * renderer for the whole Usage tab. The dashboard inlines it and wires events; tests evaluate it
 * with `loadUsageDashboard()`.
 *
 * Written with `String.raw`: keep it ASCII-only (use `\uXXXX` escapes inside JS strings), and
 * never use backticks or dollar-brace sequences.
 *
 * COLORS were picked to stay distinct as an adjacent stack in SERIES order on the panel surface
 * (#13161b); recheck that when changing either. Errors use a reserved red and are always labelled.
 * The cache-hit rate gets its own aligned strip under the token bars (no dual y-axis).
 */

export const USAGE_DASHBOARD_SCRIPT = String.raw`
var HelmUsage = (function () {
  "use strict";

  var COLORS = { read: "#00a888", write: "#d28e05", uncached: "#338ced", output: "#e24d8b", cost: "#338ced", ok: "#338ced", error: "#dc3c3d", hit: "#00a888" };
  var SERIES = [
    { key: "read", label: "Cache read" },
    { key: "write", label: "Cache write" },
    { key: "uncached", label: "Uncached input" },
    { key: "output", label: "Output" }
  ];
  var RANGES = [
    { id: "24h", label: "24h" },
    { id: "7d", label: "7d" },
    { id: "30d", label: "30d" },
    { id: "month", label: "This month" },
    { id: "all", label: "All time" }
  ];
  var FILTERS = [
    { key: "userId", label: "User", option: "users", adminOnly: true },
    { key: "provider", label: "Provider", option: "providers" },
    { key: "model", label: "Model", option: "models" },
    { key: "serviceTier", label: "Service tier", option: "serviceTiers" },
    { key: "kind", label: "Kind", option: "kinds" },
    { key: "upstream", label: "Upstream", option: "upstreams" }
  ];
  var DOT = " \u00b7 ";
  var DASH = "\u2014";

  /* ---- formatting --------------------------------------------------------- */

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function int(n) { return Math.round(Number(n || 0)).toLocaleString(); }
  function compact(n) {
    var v = Number(n || 0), a = Math.abs(v);
    if (a >= 1e9) return trim(v / 1e9) + "B";
    if (a >= 1e6) return trim(v / 1e6) + "M";
    if (a >= 1e4) return trim(v / 1e3) + "K";
    return int(v);
  }
  function trim(v) { var s = v.toFixed(Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2); return s.indexOf(".") >= 0 ? s.replace(/\.?0+$/, "") : s; }
  function usd(n) {
    var v = Number(n || 0), a = Math.abs(v);
    var digits = (a === 0 || a >= 0.01) ? 2 : 4;
    var formatted = a.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return (v < 0 ? "-$" : "$") + formatted;
  }
  function pct(rate, digits) { return rate == null || !isFinite(rate) ? DASH : (rate * 100).toFixed(digits == null ? 1 : digits) + "%"; }
  function msLabel(v) {
    if (v == null || !isFinite(v)) return DASH;
    return v >= 10000 ? trim(v / 1000) + " s" : int(v) + " ms";
  }
  function hitTone(rate) { return rate == null ? "" : rate >= 0.5 ? "ok" : rate >= 0.2 ? "accent" : ""; }
  function statusTone(code) { return code >= 200 && code < 300 ? "ok" : code === 429 ? "warn" : code >= 400 ? "danger" : ""; }
  function tokensOf(r) { return Number(r.inputTokens || 0) + Number(r.outputTokens || 0); }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function hourLabel(h) { return (h % 12 === 0 ? 12 : h % 12) + (h < 12 ? "a" : "p"); }
  function dayLabel(d) { return MONTHS[d.getMonth()] + " " + d.getDate(); }
  /** Local wall-clock label for a bucket start. */
  function bucketLabel(iso, bucket, long) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    if (bucket === "day") return long ? dayLabel(d) + ", " + d.getFullYear() : dayLabel(d);
    var hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    return long ? dayLabel(d) + " " + hm + "\u2013" + pad2((d.getHours() + 1) % 24) + ":" + pad2(d.getMinutes()) : hm;
  }
  function localStamp(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso || "");
    return dayLabel(d) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }
  function ago(iso, now) {
    if (!iso) return DASH;
    var s = Math.round(((now || Date.now()) - Date.parse(iso)) / 1000);
    if (!isFinite(s)) return esc(iso);
    if (s < 60) return Math.max(0, s) + "s ago";
    if (s < 3600) return Math.round(s / 60) + "m ago";
    if (s < 86400) return Math.round(s / 3600) + "h ago";
    return Math.round(s / 86400) + "d ago";
  }
  function resetIn(iso, now) {
    if (!iso) return "";
    var diff = Date.parse(iso) - (now == null ? Date.now() : now);
    if (!isFinite(diff)) return "";
    if (diff <= 0) return "now";
    var mins = Math.ceil(diff / 60000);
    if (mins < 60) return mins + "m";
    var hrs = Math.floor(mins / 60), remM = mins % 60;
    if (hrs < 24) return hrs + "h" + (remM ? " " + remM + "m" : "");
    var days = Math.floor(hrs / 24), remH = hrs % 24;
    return days + "d" + (remH ? " " + remH + "h" : "");
  }
  function budgetColor(pctVal) {
    return pctVal >= 100 ? COLORS.error : pctVal >= 80 ? COLORS.write : COLORS.read;
  }
  function providerTitle(type) {
    if (type === "claude") return "Claude";
    if (type === "codex") return "Codex";
    if (type === "antigravity") return "Antigravity";
    if (type === "openai_compatible") return "OpenAI-Compat";
    return String(type || "provider");
  }
  function providerTone(type) {
    if (type === "claude") return "accent";
    if (type === "codex") return "ok";
    if (type === "antigravity") return "warn";
    return "";
  }
  function tierLabel(t) { return t === "unspecified" || !t ? "unspecified" : t; }
  function isNativeUpstream(u) { return typeof u === "string" && u.indexOf("native:") === 0; }
  function upstreamLabel(u) {
    if (u === "cliproxyapi") return "Legacy proxy";
    if (u === "direct") return "Direct";
    if (isNativeUpstream(u)) return "Native " + providerTitle(u.slice(7));
    if (!u || u === "unspecified") return "unspecified";
    return String(u);
  }

  /* ---- data helpers ------------------------------------------------------- */

  /** Range preset -> { since, until } ISO strings (local "this month"). */
  function rangeBounds(id, now) {
    var t = now == null ? Date.now() : now;
    var since;
    if (id === "24h") since = t - 86400000;
    else if (id === "7d") since = t - 7 * 86400000;
    else if (id === "month") { var d = new Date(t); since = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); }
    else if (id === "all") since = 0;
    else since = t - 30 * 86400000;
    return { since: new Date(since).toISOString(), until: new Date(t).toISOString() };
  }
  /** Query string for the analytics / logs endpoints (filters with empty values are dropped). */
  function buildQuery(range, filters, extra, now) {
    var b = rangeBounds(range, now);
    var p = ["since=" + encodeURIComponent(b.since), "until=" + encodeURIComponent(b.until), "tz=" + String(-new Date(now == null ? Date.now() : now).getTimezoneOffset())];
    FILTERS.forEach(function (f) { if (filters && filters[f.key]) p.push(f.key + "=" + encodeURIComponent(filters[f.key])); });
    Object.keys(extra || {}).forEach(function (k) { if (extra[k] != null && extra[k] !== "") p.push(k + "=" + encodeURIComponent(extra[k])); });
    return "?" + p.join("&");
  }
  /** Hash state <-> { range, filters } so #usage?range=7d&provider=anthropic deep-links. */
  function stateToHash(range, filters) {
    var p = [];
    if (range && range !== "30d") p.push("range=" + encodeURIComponent(range));
    FILTERS.forEach(function (f) { if (filters && filters[f.key]) p.push(f.key + "=" + encodeURIComponent(filters[f.key])); });
    return "#usage" + (p.length ? "?" + p.join("&") : "");
  }
  function hashToState(hash) {
    var out = { range: "30d", filters: {} };
    var q = String(hash || "").split("?")[1] || "";
    q.split("&").forEach(function (pair) {
      if (!pair) return;
      var i = pair.indexOf("="), k = decodeURIComponent(i < 0 ? pair : pair.slice(0, i)), v = i < 0 ? "" : decodeURIComponent(pair.slice(i + 1));
      if (k === "range" && RANGES.some(function (r) { return r.id === v; })) out.range = v;
      else if (FILTERS.some(function (f) { return f.key === k; }) && v) out.filters[k] = v;
    });
    return out;
  }
  /** Fold UTC hour points into 24 local-time buckets (0 = midnight in the viewer's timezone). */
  function timeOfDay(hourly) {
    var out = [];
    for (var h = 0; h < 24; h++) out.push({ hour: h, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedCostUsd: 0, tokens: 0 });
    (hourly || []).forEach(function (p) {
      var d = new Date(p.hourIso);
      if (isNaN(d.getTime())) return;
      var b = out[d.getHours()];
      b.requests += p.requests || 0;
      b.errors += p.errors || 0;
      b.inputTokens += p.inputTokens || 0;
      b.outputTokens += p.outputTokens || 0;
      b.cacheReadTokens += p.cacheReadTokens || 0;
      b.estimatedCostUsd += p.estimatedCostUsd || 0;
      b.tokens += (p.inputTokens || 0) + (p.outputTokens || 0);
    });
    return out;
  }
  function csvCell(v) {
    if (v == null) return "";
    if (typeof v === "number") return isFinite(v) ? String(v) : "";
    var s = String(v);
    // Neutralize spreadsheet formulas in free-text fields (model names, user names).
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  var CSV_COLUMNS = ["createdAt", "localTime", "userId", "userName", "email", "kind", "provider", "model", "serviceTier", "upstream", "statusCode", "requests",
    "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "cacheHitRate", "audioSeconds", "estimatedCostUsd", "latencyMs", "ttftMs"];
  function logsCsv(rows) {
    var lines = [CSV_COLUMNS.join(",")];
    (rows || []).forEach(function (r) {
      lines.push(CSV_COLUMNS.map(function (c) {
        if (c === "localTime") return csvCell(localStamp(r.createdAt));
        if (c === "cacheHitRate") return csvCell(r.cacheHitRate == null ? "" : Math.round(r.cacheHitRate * 10000) / 10000);
        return csvCell(r[c]);
      }).join(","));
    });
    return lines.join("\r\n") + "\r\n";
  }

  /* ---- SVG charts --------------------------------------------------------- */

  function niceMax(v) {
    if (!(v > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log(v) / Math.LN10)), m = v / p;
    // Four gridline steps, so every candidate divides into round quarters.
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 3 ? 3 : m <= 4 ? 4 : m <= 6 ? 6 : m <= 8 ? 8 : 10) * p;
  }
  function f1(n) { return Math.round(n * 10) / 10; }
  function tipRow(color, label, value) {
    return '<div class="u-tip-row">' + (color ? '<i style="background:' + color + '"></i>' : "<i></i>") + "<span>" + esc(label) + "</span><b>" + value + "</b></div>";
  }
  function tipAttr(html) { return ' data-tip="' + esc(html) + '"'; }
  function axisY(x0, x1, y0, h, max, fmt) {
    var out = "";
    for (var i = 0; i <= 4; i++) {
      var y = f1(y0 + h - (h * i) / 4);
      out += '<line class="u-grid" x1="' + x0 + '" x2="' + x1 + '" y1="' + y + '" y2="' + y + '"></line>' +
        '<text class="u-axis" x="' + (x0 - 6) + '" y="' + (y + 3.5) + '" text-anchor="end">' + esc(fmt((max * i) / 4)) + "</text>";
    }
    return out;
  }
  function xLabels(points, bucket, x0, band, y, maxLabels) {
    var n = points.length, every = Math.max(1, Math.ceil(n / maxLabels)), out = "", lastDay = "";
    for (var i = 0; i < n; i += every) {
      var d = new Date(points[i].bucket), label;
      if (bucket === "hour") {
        var day = dayLabel(d);
        label = day !== lastDay ? day + " " + pad2(d.getHours()) + ":00" : pad2(d.getHours()) + ":00";
        lastDay = day;
      } else label = dayLabel(d);
      out += '<text class="u-axis" x="' + f1(x0 + band * i + band / 2) + '" y="' + y + '" text-anchor="middle">' + esc(label) + "</text>";
    }
    return out;
  }
  function tokenStack(p) {
    var read = p.cacheReadTokens || 0, write = p.cacheWriteTokens || 0;
    return { read: read, write: write, uncached: Math.max(0, (p.inputTokens || 0) - read - write), output: p.outputTokens || 0 };
  }

  /**
   * Usage-over-time chart. metric: "tokens" (stacked token kinds + cache-hit strip), "cost", "requests" (ok + errors).
   */
  function timeseriesSvg(points, opts) {
    opts = opts || {};
    var metric = opts.metric || "tokens", bucket = opts.bucket || "day";
    var W = Math.max(300, Math.round(opts.width || 720));
    if (!points || !points.length) return '<div class="empty">No usage in this range</div>';
    var hasHit = metric === "tokens";
    var mL = 52, mR = 12, mT = 10, plotH = 190, gap = hasHit ? 30 : 0, stripH = hasHit ? 54 : 0, mB = 24;
    var H = mT + plotH + gap + stripH + mB;
    var x0 = mL, x1 = W - mR, pw = x1 - x0, n = points.length, band = pw / n;
    var barW = Math.max(1, Math.min(32, band * (band >= 6 ? 0.72 : 0.9)));
    var spacer = barW >= 6 ? 2 : 0;
    var maxV = 0;
    points.forEach(function (p) {
      var v = metric === "cost" ? p.estimatedCostUsd || 0 : metric === "requests" ? p.requests || 0 : tokensOf(p);
      if (v > maxV) maxV = v;
    });
    var max = niceMax(maxV);
    var fmt = metric === "cost" ? usd : compact;
    var yOf = function (v) { return mT + plotH - (plotH * v) / max; };
    var svg = '<svg class="u-svg" viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Usage over time">';
    svg += axisY(x0, x1, mT, plotH, max, fmt);
    var bars = "", hits = "", line = "", dots = "";
    points.forEach(function (p, i) {
      var cx = x0 + band * i + band / 2, bx = f1(cx - barW / 2);
      var segs;
      if (metric === "tokens") {
        var s = tokenStack(p);
        segs = SERIES.map(function (se) { return { v: s[se.key], c: COLORS[se.key] }; });
      } else if (metric === "cost") segs = [{ v: p.estimatedCostUsd || 0, c: COLORS.cost }];
      else segs = [{ v: Math.max(0, (p.requests || 0) - (p.errors || 0)), c: COLORS.ok }, { v: p.errors || 0, c: COLORS.error }];
      var base = 0;
      var visible = segs.filter(function (sg) { return sg.v > 0; });
      visible.forEach(function (sg, k) {
        var yTop = yOf(base + sg.v), yBot = yOf(base);
        var h = yBot - yTop - (k > 0 ? spacer : 0);
        if (h > 0.2) bars += '<rect x="' + bx + '" y="' + f1(yTop) + '" width="' + f1(barW) + '" height="' + f1(h) + '" fill="' + sg.c + '"' + (k === visible.length - 1 && barW >= 6 ? ' rx="2"' : "") + "></rect>";
        base += sg.v;
      });
      // Tooltip
      var tip = '<div class="u-tip-h">' + esc(bucketLabel(p.bucket, bucket, true)) + "</div>";
      if (metric === "tokens") {
        var st = tokenStack(p);
        tip += tipRow(COLORS.output, "Output", int(st.output) + (p.reasoningTokens ? ' <span class="u-tip-dim">(' + compact(p.reasoningTokens) + " reasoning)</span>" : "")) +
          tipRow(COLORS.uncached, "Uncached input", int(st.uncached)) + tipRow(COLORS.write, "Cache write", int(st.write)) + tipRow(COLORS.read, "Cache read", int(st.read)) +
          tipRow("", "Cache hit", pct(p.cacheHitRate)) + tipRow("", "Total", int(tokensOf(p)));
      } else if (metric === "cost") {
        tip += tipRow(COLORS.cost, "Est. cost", usd(p.estimatedCostUsd)) + tipRow("", "Cache savings", usd(p.estimatedCacheSavingsUsd)) + tipRow("", "Tokens", compact(tokensOf(p)));
      } else {
        tip += tipRow(COLORS.ok, "Succeeded", int((p.requests || 0) - (p.errors || 0))) + tipRow(COLORS.error, "Errors", int(p.errors)) + tipRow("", "Requests", int(p.requests));
      }
      tip += tipRow("", "Est. cost", usd(p.estimatedCostUsd)) + tipRow("", "Requests", int(p.requests));
      hits += '<rect class="u-hit" x="' + f1(x0 + band * i) + '" y="' + mT + '" width="' + f1(Math.max(band, 1)) + '" height="' + (plotH + gap + stripH) + '"' + tipAttr(tip) + "></rect>";
    });
    svg += '<g class="u-bars">' + bars + "</g>";
    if (hasHit) {
      var sy0 = mT + plotH + gap;
      var hy = function (r) { return sy0 + stripH - stripH * r; };
      svg += '<text class="u-axis u-strip-title" x="' + x0 + '" y="' + (sy0 - 8) + '">Cache hit rate</text>';
      [0, 0.5, 1].forEach(function (r) {
        svg += '<line class="u-grid" x1="' + x0 + '" x2="' + x1 + '" y1="' + f1(hy(r)) + '" y2="' + f1(hy(r)) + '"></line>' +
          '<text class="u-axis" x="' + (x0 - 6) + '" y="' + f1(hy(r) + 3.5) + '" text-anchor="end">' + Math.round(r * 100) + "%</text>";
      });
      var pen = false;
      points.forEach(function (p, i) {
        var cx = f1(x0 + band * i + band / 2);
        if (p.cacheHitRate == null) { pen = false; return; }
        var y = f1(hy(p.cacheHitRate));
        line += (pen ? "L" : "M") + cx + " " + y + " ";
        pen = true;
        if (n <= 62) dots += '<circle cx="' + cx + '" cy="' + y + '" r="3" fill="' + COLORS.hit + '" stroke="#13161b" stroke-width="2"></circle>';
      });
      if (line) svg += '<path d="' + line + '" fill="none" stroke="' + COLORS.hit + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>' + dots;
    }
    svg += xLabels(points, bucket, x0, band, H - 6, Math.max(2, Math.floor(pw / 92)));
    svg += '<g class="u-hits">' + hits + "</g></svg>";
    return svg;
  }

  /** 24-bar local time-of-day chart (tokens; requests when the range has no tokens, e.g. dictation-only). */
  function timeOfDaySvg(hours, opts) {
    opts = opts || {};
    var W = Math.max(260, Math.round(opts.width || 360));
    var useTokens = hours.some(function (h) { return h.tokens > 0; });
    var val = function (h) { return useTokens ? h.tokens : h.requests; };
    var total = hours.reduce(function (a, h) { return a + val(h); }, 0);
    if (!total) return '<div class="empty">No activity in this range</div>';
    var mL = 44, mR = 8, mT = 10, plotH = 190, mB = 24, H = mT + plotH + mB;
    var x0 = mL, x1 = W - mR, band = (x1 - x0) / 24, barW = Math.max(2, band * 0.7);
    var peak = 0;
    hours.forEach(function (h, i) { if (val(h) > val(hours[peak])) peak = i; });
    var max = niceMax(val(hours[peak]));
    var svg = '<svg class="u-svg" viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Activity by local time of day">';
    svg += axisY(x0, x1, mT, plotH, max, compact);
    var bars = "", hits = "";
    hours.forEach(function (h, i) {
      var v = val(h), bh = (plotH * v) / max, x = f1(x0 + band * i + (band - barW) / 2);
      if (bh > 0.2) bars += '<rect x="' + x + '" y="' + f1(mT + plotH - bh) + '" width="' + f1(barW) + '" height="' + f1(bh) + '" fill="' + COLORS.uncached + '"' + (i === peak ? "" : ' fill-opacity="0.62"') + (barW >= 6 ? ' rx="2"' : "") + "></rect>";
      var tip = '<div class="u-tip-h">' + hourLabel(i) + "\u2013" + hourLabel((i + 1) % 24) + " local" + (i === peak ? ' <span class="u-tip-dim">peak</span>' : "") + "</div>" +
        tipRow(COLORS.uncached, useTokens ? "Tokens" : "Requests", int(v)) + tipRow("", "Requests", int(h.requests)) +
        tipRow("", "Cache hit", pct(h.inputTokens > 0 ? h.cacheReadTokens / h.inputTokens : null)) + tipRow("", "Est. cost", usd(h.estimatedCostUsd)) +
        tipRow("", "Share", pct(v / total));
      hits += '<rect class="u-hit" x="' + f1(x0 + band * i) + '" y="' + mT + '" width="' + f1(band) + '" height="' + plotH + '"' + tipAttr(tip) + "></rect>";
      if (i % 3 === 0) svg += '<text class="u-axis" x="' + f1(x0 + band * i + band / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + hourLabel(i) + "</text>";
    });
    var pv = hours[peak];
    var px = x0 + band * peak + band / 2, py = mT + plotH - (plotH * val(pv)) / max - 6;
    svg += '<g class="u-bars">' + bars + '</g><text class="u-peak" x="' + f1(Math.min(Math.max(px, x0 + 20), x1 - 20)) + '" y="' + f1(Math.max(py, mT + 9)) + '" text-anchor="middle">peak</text>';
    return svg + '<g class="u-hits">' + hits + "</g></svg>";
  }

  /* ---- view --------------------------------------------------------------- */

  function badge(text, tone, title) {
    return '<span class="badge ' + (tone || "") + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + text + "</span>";
  }
  function hitPill(rate) { return rate == null ? '<span class="muted">' + DASH + "</span>" : badge(pct(rate), hitTone(rate)); }
  function shareBar(v, max, color) {
    var w = max > 0 ? Math.max(v > 0 ? 2 : 0, Math.round((100 * v) / max)) : 0;
    return '<div class="u-share"><span style="width:' + w + "%" + (color ? ";background:" + color : "") + '"></span></div>';
  }
  function kpi(label, value, sub, tone, extra) {
    return '<div class="kpi u-kpi ' + (tone || "") + '"><div class="label">' + esc(label) + '</div><div class="value">' + value + "</div>" +
      '<div class="sub">' + (sub || "&nbsp;") + "</div>" + (extra || "") + "</div>";
  }
  function card(title, count, inner, tools) {
    return '<div class="card"><h3 class="u-card-head">' + esc(title) + (count != null ? ' <span class="count">' + esc(count) + "</span>" : "") +
      (tools ? '<span class="spacer"></span>' + tools : "") + "</h3>" + inner + "</div>";
  }
  function table(head, rows, emptyMsg, cls) {
    if (!rows.length) return '<div class="empty">' + esc(emptyMsg || "Nothing yet") + "</div>";
    return '<div class="scroll"><table class="u-table ' + (cls || "") + '"><thead><tr>' + head.map(function (h) {
      return '<th class="' + (h.num ? "num" : "") + '"' + (h.title ? ' title="' + esc(h.title) + '"' : "") + ">" + esc(h.label) + "</th>";
    }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
  }
  function xf(filters) {
    // Cross-filter attributes for a clickable row.
    return ' class="u-xf" tabindex="0" data-u-act="xf" data-u-set="' + esc(JSON.stringify(filters)) + '" title="Filter the page to this"';
  }
  function optionLabel(key, v, data) {
    if (key === "userId") {
      var u = ((data && data.filterOptions && data.filterOptions.users) || []).filter(function (x) { return x.id === v; })[0];
      return u ? u.name || u.email || u.id : v;
    }
    if (key === "upstream") return upstreamLabel(v);
    return v;
  }

  function filterBar(ui, data) {
    var opts = (data && data.filterOptions) || {};
    var ranges = '<div class="u-seg" role="group" aria-label="Time range">' + RANGES.map(function (r) {
      return '<button type="button" data-u-act="range" data-u-range="' + r.id + '" class="' + (ui.range === r.id ? "on" : "") + '" aria-pressed="' + (ui.range === r.id) + '">' + esc(r.label) + "</button>";
    }).join("") + "</div>";
    var selects = FILTERS.filter(function (f) { return !f.adminOnly || ui.isAdmin; }).map(function (f) {
      var values = (opts[f.option] || []).map(function (v) { return typeof v === "string" ? { id: v, label: optionLabel(f.key, v, data) } : { id: v.id, label: v.name + (v.email ? " (" + v.email + ")" : "") }; });
      var cur = ui.filters[f.key] || "";
      if (cur && !values.some(function (v) { return v.id === cur; })) values.unshift({ id: cur, label: optionLabel(f.key, cur, data) });
      return '<label class="u-filter"><span>' + esc(f.label) + '</span><select class="field" data-u-filter="' + f.key + '"><option value="">All</option>' +
        values.map(function (v) { return '<option value="' + esc(v.id) + '"' + (v.id === cur ? " selected" : "") + ">" + esc(v.label) + "</option>"; }).join("") + "</select></label>";
    }).join("");
    var active = FILTERS.filter(function (f) { return ui.filters[f.key]; });
    var chips = active.map(function (f) {
      return '<span class="chip u-chip">' + esc(f.label) + ": " + esc(optionLabel(f.key, ui.filters[f.key], data)) +
        '<button type="button" data-u-act="clear" data-u-key="' + f.key + '" title="Clear ' + esc(f.label) + '" aria-label="Clear ' + esc(f.label) + '">\u00d7</button></span>';
    }).join("");
    return '<div class="u-filterbar"><div class="u-row">' + ranges + '<span class="spacer"></span>' +
      '<button type="button" class="btn small" data-u-act="export">Export CSV</button></div>' +
      '<div class="u-row u-selects">' + selects + "</div>" +
      (active.length ? '<div class="u-row u-chips">' + chips + '<button type="button" class="btn small ghost" data-u-act="reset">Reset</button></div>' : "") + "</div>";
  }

  function kpis(data) {
    var t = data.totals;
    var tokens = (t.inputTokens || 0) + (t.outputTokens || 0);
    var errBadge = t.errors > 0 ? " " + badge(pct(t.errorRate) + " err", t.errorRate >= 0.05 ? "danger" : "warn", int(t.errors) + " failed requests") : "";
    var hitTone2 = t.cacheHitRate == null ? "" : t.cacheHitRate >= 0.5 ? "u-good" : t.cacheHitRate >= 0.2 ? "u-mid" : "u-low";
    var cp = (t.cliProxyCostUsd || 0), dr = (t.directCostUsd || 0), spendSplit = cp + dr > 0 ? shareBar(cp, cp + dr, COLORS.read) : "";
    return '<div class="grid kpis u-kpis">' +
      kpi("Total tokens", compact(tokens), compact(t.inputTokens) + " in" + DOT + compact(t.outputTokens) + " out" + DOT + compact(t.reasoningTokens) + " reasoning") +
      kpi("Cache hit rate", '<span class="u-hitval ' + hitTone2 + '">' + pct(t.cacheHitRate) + "</span>",
        compact(t.cacheReadTokens) + " read / " + compact(t.cacheWriteTokens) + " write" + DOT + "est. " + usd(t.estimatedCacheSavingsUsd) + " saved") +
      kpi("Requests", int(t.requests) + errBadge, "avg " + msLabel(t.avgLatencyMs) + DOT + "p95 " + msLabel(t.p95LatencyMs) + (t.avgTtftMs != null ? DOT + "TTFT " + msLabel(t.avgTtftMs) : "")) +
      kpi("Est. spend", usd(t.estimatedCostUsd), "Providers " + usd(cp) + DOT + "Direct " + usd(dr), "", spendSplit) +
      kpi("Active users & models", int(t.activeUsers) + ' <span class="u-unit">users</span> ' + int(t.activeModels) + ' <span class="u-unit">models</span>', "with proxied traffic in range") +
      kpi("Dictation audio", trim((t.audioSeconds || 0) / 60) + ' <span class="u-unit">min</span>', int(t.audioSeconds) + " s transcribed") +
      "</div>";
  }

  function legend(metric) {
    var items = metric === "tokens" ? SERIES.map(function (s) { return [COLORS[s.key], s.label]; }).concat([[COLORS.hit, "Cache hit % (strip)", "line"]])
      : metric === "cost" ? [[COLORS.cost, "Est. cost"]] : [[COLORS.ok, "Succeeded"], [COLORS.error, "Errors (HTTP \u2265 400)"]];
    return '<div class="u-legend">' + items.map(function (it) {
      return '<span><i class="' + (it[2] === "line" ? "u-line" : "") + '" style="background:' + it[0] + '"></i>' + esc(it[1]) + "</span>";
    }).join("") + "</div>";
  }

  function chartsRow(data, ui) {
    var metrics = [["tokens", "Tokens"], ["cost", "Cost"], ["requests", "Requests"]];
    var switcher = '<div class="u-seg small" role="group" aria-label="Metric">' + metrics.map(function (m) {
      return '<button type="button" data-u-act="metric" data-u-metric="' + m[0] + '" class="' + (ui.metric === m[0] ? "on" : "") + '" aria-pressed="' + (ui.metric === m[0]) + '">' + m[1] + "</button>";
    }).join("") + "</div>";
    var tz = "";
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { tz = ""; }
    return '<div class="grid u-charts">' +
      card("Usage & cache over time", (data.bucket === "hour" ? "hourly" : "daily") + DOT + "local time", legend(ui.metric) + '<div class="u-chart" data-u-chart="ts"></div>', switcher) +
      card("Activity by time of day", "24h" + (tz ? DOT + tz : " local"), '<div class="u-chart" data-u-chart="tod"></div>') +
      "</div>";
  }

  function topModelsHtml(list) {
    if (!list || !list.length) return '<span class="muted">' + DASH + "</span>";
    return list.slice(0, 2).map(function (m) { return '<span class="chip u-mini" title="' + esc(m.provider + "/" + m.model + DOT + int(m.tokens) + " tokens") + '">' + esc(m.model || m.provider) + "</span>"; }).join("");
  }
  function quotaHtml(u) {
    if (u.monthlyTokenLimit == null) return '<span class="muted">no limit</span>';
    var r = u.monthlyTokenLimit > 0 ? u.usedThisMonth / u.monthlyTokenLimit : 1;
    var tone = r >= 1 ? COLORS.error : r >= 0.8 ? COLORS.write : COLORS.read;
    return '<div class="u-quota" title="' + esc(int(u.usedThisMonth) + " of " + int(u.monthlyTokenLimit) + " tokens this month") + '">' + shareBar(Math.min(r, 1), 1, tone) +
      '<span class="muted">' + compact(u.usedThisMonth) + " / " + compact(u.monthlyTokenLimit) + (r >= 1 ? " " + badge("over", "danger") : "") + "</span></div>";
  }

  function usersCard(data, ui) {
    var rows = data.byUser || [];
    var maxTok = rows.reduce(function (m, r) { return Math.max(m, tokensOf(r)); }, 0);
    var totalTok = (data.totals.inputTokens || 0) + (data.totals.outputTokens || 0);
    return card(ui.isAdmin ? "Usage by user" : "Your usage", rows.length, table(
      [{ label: "User" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Share" }, { label: "Cache hit", num: true }, { label: "Monthly quota" }, { label: "Est. cost", num: true }, { label: "Top models" }, { label: "Last active" }],
      rows.map(function (u) {
        return "<tr" + (ui.isAdmin ? xf({ userId: u.userId }) : "") + "><td><div class=\"u-strong\">" + esc(u.userName) + '</div><div class="muted u-small">' + esc(u.email || u.userId) + "</div></td>" +
          '<td class="num">' + int(u.requests) + (u.errors ? ' <span class="u-err" title="errors">' + int(u.errors) + "\u2717</span>" : "") + "</td>" +
          '<td class="num" title="' + esc(int(u.inputTokens) + " in / " + int(u.outputTokens) + " out") + '">' + compact(tokensOf(u)) + "</td>" +
          '<td class="u-sharecell">' + shareBar(tokensOf(u), maxTok) + '<span class="muted u-small">' + pct(totalTok ? tokensOf(u) / totalTok : null, 0) + "</span></td>" +
          '<td class="num">' + hitPill(u.cacheHitRate) + "</td><td>" + quotaHtml(u) + '</td><td class="num">' + usd(u.estimatedCostUsd) + "</td>" +
          "<td>" + topModelsHtml(u.topModels) + '</td><td class="dim" title="' + esc(u.lastUsedAt || "") + '">' + ago(u.lastUsedAt) + "</td></tr>";
      }),
      "No usage for these filters"
    ));
  }

  function modelsCard(data) {
    var rows = data.byModel || [];
    return card("Usage by model", rows.length, table(
      [{ label: "Model" }, { label: "Kind" }, { label: "Requests", num: true }, { label: "Input", num: true }, { label: "Output", num: true }, { label: "Cache read", num: true },
        { label: "Reasoning", num: true }, { label: "Cache hit", num: true }, { label: "Avg latency", num: true }, { label: "Est. cost", num: true }],
      rows.map(function (m) {
        return "<tr" + xf({ provider: m.provider, model: m.model }) + '><td class="u-model"><span class="badge u-prov">' + esc(m.provider) + '</span> <span class="mono">' + esc(m.model || DASH) + "</span></td>" +
          '<td class="dim">' + esc(m.kind) + '</td><td class="num">' + int(m.requests) + (m.errors ? ' <span class="u-err" title="errors">' + int(m.errors) + "\u2717</span>" : "") + "</td>" +
          '<td class="num">' + compact(m.inputTokens) + '</td><td class="num">' + compact(m.outputTokens) + '</td><td class="num">' + compact(m.cacheReadTokens) + "</td>" +
          '<td class="num">' + compact(m.reasoningTokens) + '</td><td class="num">' + hitPill(m.cacheHitRate) + '</td><td class="num">' + msLabel(m.avgLatencyMs) + "</td>" +
          '<td class="num">' + usd(m.estimatedCostUsd) + "</td></tr>";
      }),
      "No usage for these filters"
    ));
  }

  function splitCard(title, rows, key, labelFn, filterKey, emptyMsg) {
    var total = rows.reduce(function (a, r) { return a + tokensOf(r); }, 0);
    var totalReq = rows.reduce(function (a, r) { return a + (r.requests || 0); }, 0);
    return card(title, rows.length, table(
      [{ label: key === "serviceTier" ? "Tier" : "Route" }, { label: "Requests", num: true }, { label: "Token share" }, { label: "Cache hit", num: true }, { label: "Est. cost", num: true }],
      rows.map(function (r) {
        var set = {}; set[filterKey] = r[key];
        var share = total > 0 ? tokensOf(r) / total : totalReq > 0 ? r.requests / totalReq : 0;
        return "<tr" + xf(set) + '><td><span class="badge ' + (r[key] === "unspecified" ? "" : "accent") + '">' + esc(labelFn(r[key])) + "</span></td>" +
          '<td class="num">' + int(r.requests) + (r.errors ? ' <span class="u-err" title="errors">' + int(r.errors) + "\u2717</span>" : "") + "</td>" +
          '<td class="u-sharecell">' + shareBar(share, 1) + '<span class="muted u-small">' + pct(share, 0) + DOT + compact(tokensOf(r)) + "</span></td>" +
          '<td class="num">' + hitPill(r.cacheHitRate) + '</td><td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>";
      }),
      emptyMsg
    ));
  }

  function accountsLookup(data, ui) {
    var map = {};
    var stats = ui && ui.providerStats;
    var items = Array.isArray(stats) ? stats : (stats && Array.isArray(stats.items) ? stats.items : []);
    items.forEach(function (p) {
      (p.accounts || []).forEach(function (a) {
        if (!a || !a.id) return;
        map[a.id] = {
          label: a.label || a.email || a.id,
          email: a.email || null,
          planType: a.planType || (a.quota && a.quota.planType) || "",
          disabled: !!a.disabled,
          chats: Number(a.chats || 0),
          inUse: Number(a.inUse || 0)
        };
      });
    });
    ((data && data.byAccount) || []).forEach(function (r) {
      if (!r || !r.accountId) return;
      if (!map[r.accountId]) {
        map[r.accountId] = { label: r.accountLabel || r.accountEmail || r.accountId, email: r.accountEmail || null, planType: "", disabled: false, chats: 0, inUse: 0 };
      }
    });
    return map;
  }

  function providerOrderKey(p) {
    if (p === "claude") return "0_claude";
    if (p === "codex") return "1_codex";
    if (p === "antigravity") return "2_antigravity";
    return "3_" + String(p || "");
  }

  function accountsCard(data, ui) {
    if (!ui || !ui.isAdmin) return "";
    var rows = data && Array.isArray(data.byAccount) ? data.byAccount : [];
    if (!rows.length) return "";
    var meta = accountsLookup(data, ui);
    var groups = {};
    rows.forEach(function (r) {
      var key = String(r.provider || "other");
      if (!groups[key]) groups[key] = [];
      groups[key].push(r);
    });
    var keys = Object.keys(groups).sort(function (a, b) {
      return providerOrderKey(a).localeCompare(providerOrderKey(b));
    });
    var trs = [];
    keys.forEach(function (prov) {
      var list = groups[prov].slice().sort(function (a, b) {
        return tokensOf(b) - tokensOf(a) || (b.requests || 0) - (a.requests || 0);
      });
      var pTok = list.reduce(function (s, r) { return s + tokensOf(r); }, 0);
      var pReq = list.reduce(function (s, r) { return s + (r.requests || 0); }, 0);
      var pCost = list.reduce(function (s, r) { return s + (r.estimatedCostUsd || 0); }, 0);
      var pName = providerTitle(prov);
      trs.push('<tr class="u-acct-group"' + xf({ provider: prov }) + '>' +
        '<td colspan="2">' + badge(esc(pName), providerTone(prov)) +
        ' <span class="muted u-small">' + int(list.length) + (list.length === 1 ? " account" : " accounts") + "</span></td>" +
        '<td class="num u-strong">' + int(pReq) + "</td>" +
        '<td class="num u-strong">' + compact(pTok) + "</td>" +
        '<td class="muted u-small">share in ' + esc(pName) + "</td>" +
        '<td class="num muted">' + DASH + "</td>" +
        '<td class="num u-strong">' + usd(pCost) + "</td></tr>");
      list.forEach(function (r) {
        var info = r.accountId ? meta[r.accountId] : null;
        var label = r.accountLabel || (info && info.label) || r.accountEmail || "Unassigned";
        var email = r.accountEmail || (info && info.email) || "";
        var plan = (info && info.planType) ? info.planType : "";
        var tok = tokensOf(r);
        var share = pTok > 0 ? tok / pTok : (pReq > 0 ? (r.requests || 0) / pReq : 0);
        trs.push("<tr" + xf({ provider: prov }) + '>' +
          '<td colspan="2" class="u-acct-indent"><div class="u-strong">' + esc(label) +
          (plan ? " " + badge(esc(plan), "") : "") +
          (info && info.disabled ? " " + badge("Off", "") : "") + "</div>" +
          (email && email !== label ? '<div class="muted u-small">' + esc(email) + "</div>" : "") + "</td>" +
          '<td class="num">' + int(r.requests) + (r.errors ? ' <span class="u-err" title="errors">' + int(r.errors) + "\u2717</span>" : "") + "</td>" +
          '<td class="num" title="' + esc(int(r.inputTokens) + " in / " + int(r.outputTokens) + " out") + '">' + compact(tok) + "</td>" +
          '<td class="u-sharecell">' + shareBar(share, 1) + '<span class="muted u-small">' + pct(share, 0) + "</span></td>" +
          '<td class="num">' + hitPill(r.cacheHitRate) + "</td>" +
          '<td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>");
      });
    });
    return card("Usage by account", rows.length + (rows.length === 1 ? " account" : " accounts"), table(
      [{ label: "Provider & account" }, { label: "" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Share" }, { label: "Cache hit", num: true }, { label: "Est. cost", num: true }],
      trs,
      "No account usage in this range"
    ));
  }

  function logsCard(logs, ui, data) {
    if (!logs) return card("Recent requests", null, '<div class="empty">Loading\u2026</div>');
    var acctMap = (ui && ui.isAdmin) ? accountsLookup(data, ui) : {};
    var rows = logs.rows || [];
    var from = logs.total ? logs.offset + 1 : 0, to = logs.offset + rows.length;
    var pager = '<span class="muted u-small">Showing ' + int(from) + "\u2013" + int(to) + " of " + int(logs.total) + "</span>" +
      '<button type="button" class="btn small" data-u-act="page" data-u-dir="-1"' + (logs.offset <= 0 ? " disabled" : "") + ">Prev</button>" +
      '<button type="button" class="btn small" data-u-act="page" data-u-dir="1"' + (to >= logs.total ? " disabled" : "") + ">Next</button>";
    return card("Recent requests", null, table(
      [{ label: "Time" }, { label: "User" }, { label: "Model" }, { label: "Tier" }, { label: "Route" }, { label: "Status" }, { label: "Input", num: true }, { label: "Output", num: true },
        { label: "Cache", num: true, title: "cache hit % of input; hover for read / write" }, { label: "Latency", num: true }, { label: "Est. cost", num: true }],
      rows.map(function (r) {
        var cache = r.cacheReadTokens || r.cacheWriteTokens ? hitPill(r.cacheHitRate) : '<span class="muted">' + DASH + "</span>";
        var acctInfo = r.accountId ? acctMap[r.accountId] : null;
        return '<tr><td class="u-time" title="' + esc(r.createdAt) + '">' + esc(localStamp(r.createdAt)) + "</td>" +
          '<td><div>' + esc(r.userName) + "</div>" + (ui.isAdmin ? '<div class="muted u-small">' + esc(r.email) + "</div>" : "") + "</td>" +
          '<td class="u-model"><div><span class="badge u-prov">' + esc(r.provider) + '</span> <span class="mono">' + esc(r.model || DASH) + "</span>" + (r.kind !== "llm" ? ' <span class="muted u-small">' + esc(r.kind) + "</span>" : "") + "</div>" +
            (acctInfo ? '<div class="muted u-small">' + esc(acctInfo.label) + "</div>" : "") + "</td>" +
          "<td>" + (r.serviceTier ? badge(esc(r.serviceTier), "accent") : '<span class="muted">' + DASH + "</span>") + "</td>" +
          "<td>" + (r.upstream ? badge(esc(upstreamLabel(r.upstream)), r.upstream === "cliproxyapi" || isNativeUpstream(r.upstream) ? "accent" : "") : '<span class="muted">' + DASH + "</span>") + "</td>" +
          "<td>" + badge(String(r.statusCode), statusTone(r.statusCode)) + "</td>" +
          '<td class="num">' + int(r.inputTokens) + '</td><td class="num" title="' + esc(int(r.reasoningTokens) + " reasoning") + '">' + int(r.outputTokens) + "</td>" +
          '<td class="num" title="' + esc(int(r.cacheReadTokens) + " read / " + int(r.cacheWriteTokens) + " write") + '">' + cache + "</td>" +
          '<td class="num"><div>' + msLabel(r.latencyMs || null) + "</div>" + (r.ttftMs != null ? '<div class="muted u-small">TTFT ' + msLabel(r.ttftMs) + "</div>" : "") + "</td>" +
          '<td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>";
      }),
      "No requests for these filters", "u-logs"
    ) + '<div class="u-pager">' + pager + "</div>", '<span class="muted u-small">newest first</span>');
  }

  function quotaNote(data) {
    var q = data.quota;
    if (!q || q.monthlyTokenLimit == null) return "";
    var r = q.monthlyTokenLimit > 0 ? q.usedThisMonth / q.monthlyTokenLimit : 1;
    return '<div class="u-quota-note ' + (r >= 1 ? "bad" : r >= 0.8 ? "warn" : "") + '">Your monthly quota: <b>' + int(q.usedThisMonth) + "</b> of " + int(q.monthlyTokenLimit) + " tokens (" + pct(r, 0) + ")</div>";
  }

  /* ---- bird's-eye budgets & subscription quota health --------------------- */

  function budgetBarHtml(win, now) {
    var reset = resetIn(win.resetAt, now);
    if (win.limitUsd == null) {
      return '<div class="u-budget"><div class="u-budget-top"><span class="u-strong">' + usd(win.spentUsd) + '</span><span class="muted u-small">no limit</span></div>' +
        (reset && win.spentUsd > 0 ? '<div class="muted u-small">rolls ' + esc(reset) + "</div>" : "") + "</div>";
    }
    var pctVal = win.utilizationPercent != null ? win.utilizationPercent : (win.limitUsd > 0 ? (win.spentUsd / win.limitUsd) * 100 : (win.spentUsd > 0 ? 100 : 0));
    var fill = Math.min(100, Math.max(pctVal > 0 ? 2 : 0, Math.round(pctVal)));
    var over = pctVal >= 100;
    var sub = reset ? "resets in " + esc(reset) : usd(Math.max(0, win.limitUsd - win.spentUsd)) + " left";
    return '<div class="u-budget" title="' + esc(usd(win.spentUsd) + " of " + usd(win.limitUsd) + (reset ? " (resets in " + reset + ")" : "")) + '">' +
      '<div class="u-budget-top"><span><b class="u-strong">' + usd(win.spentUsd) + '</b> <span class="muted">/ ' + usd(win.limitUsd) + "</span></span>" +
      (over ? badge("over", "danger") : '<span class="muted u-small">' + Math.round(pctVal) + "%</span>") + "</div>" +
      '<div class="u-bar"><span style="width:' + fill + "%;background:" + budgetColor(pctVal) + '"></span></div>' +
      '<div class="muted u-small">' + sub + "</div></div>";
  }

  function providerChipsHtml(list) {
    if (!list || !list.length) return '<span class="muted">' + DASH + "</span>";
    var items = list.slice(0, 4).map(function (p) {
      var tip = (p.provider || "provider") + DOT + compact(p.totalTokens) + " tokens" + DOT + usd(p.costUsd);
      return '<span class="chip u-mini" title="' + esc(tip) + '">' + esc(p.provider || "?") + (p.costUsd > 0 ? " " + usd(p.costUsd) : "") + "</span>";
    });
    if (list.length > 4) items.push('<span class="muted u-small">+' + (list.length - 4) + "</span>");
    return '<div class="u-provchips">' + items.join("") + "</div>";
  }

  function birdseyeCard(overview, ui) {
    if (!overview || !Array.isArray(overview.users)) return "";
    var now = ui && ui.now != null ? ui.now : Date.now();
    var users = overview.users;
    var totals = overview.totals || {};
    var period = overview.days ? overview.days + "d" : "period";
    var summary = '<div class="u-be-strip">' +
      '<div class="u-be-stat"><span class="muted u-small">Team 5h spend</span><b>' + usd(totals.spent5hUsd || 0) + "</b></div>" +
      '<div class="u-be-stat"><span class="muted u-small">Team 7d spend</span><b>' + usd(totals.spentWeeklyUsd || 0) + "</b></div>" +
      '<div class="u-be-stat"><span class="muted u-small">Total USD (' + esc(period) + ")</span><b>" + usd(totals.costUsd || 0) + "</b></div>" +
      '<div class="u-be-stat"><span class="muted u-small">Total tokens</span><b>' + compact(totals.totalTokens != null ? totals.totalTokens : tokensOf(totals)) + "</b></div>" +
      '<div class="u-be-stat"><span class="muted u-small">Active users</span><b>' + int(totals.activeUsers || 0) + " / " + int(totals.users != null ? totals.users : users.length) + "</b></div>" +
      "</div>";
    var rows = users.map(function (u) {
      var name = u.userName || u.email || u.userId;
      var tokBreak = compact(u.inputTokens || 0) + " in" + DOT + compact(u.outputTokens || 0) + " out" +
        (u.cacheReadTokens ? DOT + compact(u.cacheReadTokens) + " cached" : "");
      return "<tr" + (ui && ui.isAdmin ? xf({ userId: u.userId }) : "") + ">" +
        '<td><div class="u-strong">' + esc(name) + (u.role === "admin" ? " " + badge("admin", "accent") : "") + (u.disabled ? " " + badge("disabled", "danger") : "") + "</div>" +
        '<div class="muted u-small">' + esc(u.email || u.userId) + "</div></td>" +
        '<td class="num"><div class="u-strong">' + compact(u.totalTokens) + '</div><div class="muted u-small">' + esc(tokBreak) + "</div></td>" +
        "<td>" + budgetBarHtml(u.budget.window5h, now) + "</td>" +
        "<td>" + budgetBarHtml(u.budget.windowWeekly, now) + "</td>" +
        '<td class="num u-strong">' + usd(u.costUsd) + "</td>" +
        '<td class="num">' + int(u.requests || 0) + (u.errors ? ' <span class="u-err" title="errors">' + int(u.errors) + "\u2717</span>" : "") + "</td>" +
        "<td>" + providerChipsHtml(u.byProvider) + "</td></tr>";
    });
    return '<div class="u-birdseye">' + card(
      "Bird's-Eye Team Usage & Budgets",
      users.length + " user" + (users.length === 1 ? "" : "s") + (overview.days ? DOT + overview.days + "d" : ""),
      summary + table(
        [{ label: "User" }, { label: "Tokens Used", num: true }, { label: "5h Spend / Limit" }, { label: "7d Spend / Limit" }, { label: "Total USD", num: true }, { label: "Requests", num: true }, { label: "Providers Used" }],
        rows,
        "No team members yet"
      ),
      overview.generatedAt ? '<span class="muted u-small">updated ' + ago(overview.generatedAt, now) + "</span>" : ""
    ) + "</div>";
  }

  function windowUsedPercent(w, now) {
    if (!w) return 0;
    var t = now == null ? Date.now() : now;
    if (w.resetAt && Date.parse(w.resetAt) <= t) return 0;
    if (w.usedPercent != null && isFinite(Number(w.usedPercent))) {
      return Math.min(100, Math.max(0, Math.round(Number(w.usedPercent))));
    }
    if (w.remainingPercent != null && isFinite(Number(w.remainingPercent))) {
      return Math.min(100, Math.max(0, Math.round(100 - Number(w.remainingPercent))));
    }
    return 0;
  }
  function resetBucketMinute(iso) {
    if (!iso) return "";
    var ms = Date.parse(iso);
    if (!isFinite(ms)) return String(iso);
    return String(Math.round(ms / 60000));
  }
  function antigravityModelGroup(name) {
    var m = String(name || "").trim().toLowerCase();
    if (!m) return "other";
    if (m.indexOf("claude") >= 0) return "claude";
    if (m.indexOf("flash") >= 0) return "gemini-flash";
    if (m.indexOf("gemini") >= 0) return "gemini";
    if (m.indexOf("gpt") >= 0 || m.indexOf("codex") >= 0 || /^o[1-9]\b/.test(m)) return "gpt";
    return "other";
  }
  function modelGroupTitle(group) {
    var raw = String(group || "").trim();
    var g = raw.toLowerCase();
    if (!g || g === "*" || g === "all" || g === "account") return "";
    if (g === "claude") return "Claude models";
    if (g === "gemini") return "Gemini models";
    if (g === "gemini-flash" || g === "gemini_flash") return "Gemini Flash models";
    if (g === "gemini-pro" || g === "gemini_pro") return "Gemini Pro models";
    if (g === "gpt") return "GPT models";
    if (g === "codex" || g === "openai") return "Codex models";
    if (g === "opus") return "Opus models";
    if (g === "sonnet") return "Sonnet models";
    if (g === "haiku") return "Haiku models";
    if (g === "other") return "Other models";
    var clean = raw.replace(/[_-]+/g, " ").trim();
    clean = clean.charAt(0).toUpperCase() + clean.slice(1);
    return /\bmodels?$/i.test(clean) ? clean : clean + " models";
  }
  function groupQuotaWindows(windows, providerType, now) {
    var wins = Array.isArray(windows) ? windows : [];
    var t = now == null ? Date.now() : now;
    if (providerType !== "antigravity") {
      return wins.map(function (w) {
        return {
          key: w.name || "",
          label: w.label || w.name || "Window",
          usedPercent: windowUsedPercent(w, t),
          resetAt: w.resetAt || null,
          status: w.status || "",
          differs: false,
          count: 1,
          models: []
        };
      });
    }
    var buckets = {};
    wins.forEach(function (w) {
      var grp = antigravityModelGroup(w.name || w.label);
      if (!buckets[grp]) buckets[grp] = [];
      buckets[grp].push({
        name: w.name || "",
        label: w.label || w.name || "Model",
        usedPercent: windowUsedPercent(w, t),
        resetAt: w.resetAt || null,
        resetMin: resetBucketMinute(w.resetAt),
        status: w.status || ""
      });
    });
    // Fold Gemini Flash into Gemini models when every window across both shares the same usage and reset time.
    if (buckets.gemini && buckets["gemini-flash"]) {
      var combined = buckets.gemini.concat(buckets["gemini-flash"]);
      var ref = combined[0];
      var allSame = combined.every(function (m) {
        return m.usedPercent === ref.usedPercent && m.resetMin === ref.resetMin;
      });
      if (allSame) {
        buckets.gemini = combined;
        delete buckets["gemini-flash"];
      }
    }
    var order = ["gemini", "gemini-flash", "claude", "gpt", "other"];
    var out = [];
    order.forEach(function (grp) {
      var list = buckets[grp];
      if (!list || !list.length) return;
      var sorted = list.slice().sort(function (a, b) {
        if (b.usedPercent !== a.usedPercent) return b.usedPercent - a.usedPercent;
        var ta = a.resetAt ? Date.parse(a.resetAt) : 0;
        var tb = b.resetAt ? Date.parse(b.resetAt) : 0;
        if (tb !== ta) return tb - ta;
        return a.label.localeCompare(b.label);
      });
      var first = sorted[0];
      var differs = sorted.some(function (m) {
        return m.usedPercent !== first.usedPercent || m.resetMin !== first.resetMin;
      });
      out.push({
        key: grp,
        label: modelGroupTitle(grp),
        usedPercent: first.usedPercent,
        resetAt: first.resetAt,
        status: first.status,
        differs: differs,
        count: sorted.length,
        models: sorted
      });
    });
    return out;
  }

  function quotaWindowMini(w, providerType, now) {
    var clamped = w.usedPercent != null ? Math.min(100, Math.max(0, Math.round(Number(w.usedPercent)))) : windowUsedPercent(w, now);
    var barCol = budgetColor(clamped);
    var suffix = clamped + "% used";
    var reset = resetIn(w.resetAt, now);
    var moreHtml = w.differs && Array.isArray(w.models) && w.models.length > 1
      ? '<details class="u-qmodels"><summary>Show each model (' + w.models.length + ')</summary><div class="u-qmodels-list">' +
          w.models.map(function (m) {
            var mr = resetIn(m.resetAt, now);
            return '<div class="u-qmodel-row"><span class="mono">' + esc(m.label) + '</span><span><b>' + m.usedPercent + '% used</b>' + (mr ? ' <span class="muted">(' + esc(mr) + ')</span>' : "") + "</span></div>";
          }).join("") +
        "</div></details>"
      : "";
    return '<div class="u-qwin">' +
      '<div class="u-qwin-top"><span>' + esc(w.label || w.name) + '</span><span class="u-qwin-val">' + esc(suffix) + "</span></div>" +
      '<div class="u-bar"><span style="width:' + Math.max(clamped > 0 ? 2 : 0, clamped) + "%;background:" + barCol + '"></span></div>' +
      (reset ? '<div class="muted u-small">resets in ' + esc(reset) + "</div>" : "") +
      moreHtml + "</div>";
  }

  function quotaHealthStrip(providerStats, now) {
    var items = Array.isArray(providerStats) ? providerStats : (providerStats && Array.isArray(providerStats.items) ? providerStats.items : []);
    var nowMs = now == null ? Date.now() : now;
    var cards = [];
    items.forEach(function (p) {
      var accounts = p.accounts || [];
      if (!accounts.length && p.type === "openai_compatible") return;
      if (!accounts.length) {
        cards.push('<div class="u-qh-card"><div class="u-qh-head">' + badge(esc(providerTitle(p.type)), providerTone(p.type)) +
          ' <span class="u-strong">' + esc(p.name || p.slug) + '</span> <span class="mono muted">/p/' + esc(p.slug) + "</span></div>" +
          '<div class="muted u-small">No connected accounts</div></div>');
        return;
      }
      accounts.forEach(function (a) {
        var activeLimits = (Array.isArray(a.limits) ? a.limits : []).filter(function (l) {
          return l && l.until && Date.parse(l.until) > nowMs;
        });
        var inCooldown = (a.cooldownUntil && Date.parse(a.cooldownUntil) > nowMs) || activeLimits.length > 0;
        var qErr = a.lastError || (a.quota && a.quota.error) || "";
        var stBadge = a.disabled ? badge("disabled", "danger")
          : inCooldown ? badge("cooldown", "warn")
          : qErr ? badge("error", "danger")
          : badge("active", "ok");
        var plan = a.planType || (a.quota && a.quota.planType) || "";
        var isKey = a.kind === "api_key";
        var rawWins = (a.quota && Array.isArray(a.quota.windows)) ? a.quota.windows : [];
        var wins = groupQuotaWindows(rawWins, p.type, nowMs);
        var winHtml = isKey
          ? '<div class="muted u-small">Company API key</div>' + (qErr ? '<div class="u-qh-err">' + esc(qErr) + "</div>" : "")
          : wins.length
            ? '<div class="u-qwins">' + wins.slice(0, 5).map(function (w) { return quotaWindowMini(w, p.type, nowMs); }).join("") + "</div>" + (qErr ? '<div class="u-qh-err">' + esc(qErr) + "</div>" : "")
            : (qErr ? '<div class="u-qh-err">' + esc(qErr) + "</div>" : '<div class="muted u-small">No quota snapshot yet</div>');
        var actMeta = (a.inUse || a.chats)
          ? '<div class="muted u-small">' + int(a.inUse || 0) + " running now" + DOT + int(a.chats || 0) + (Number(a.chats || 0) === 1 ? " chat in 24 h" : " chats in 24 h") + "</div>"
          : "";
        cards.push('<div class="u-qh-card"><div class="u-qh-head">' +
          badge(esc(providerTitle(p.type)), providerTone(p.type)) +
          ' <span class="u-strong">' + esc(a.label || a.email || p.slug) + "</span>" +
          (plan ? " " + badge(esc(plan), "") : "") +
          '<span class="spacer"></span>' + stBadge + "</div>" +
          (a.email && a.label && a.email !== a.label ? '<div class="muted u-small">' + esc(a.email) + "</div>" : "") +
          actMeta +
          winHtml + "</div>");
      });
    });
    if (!cards.length) return "";
    return '<div class="u-qhealth">' + card(
      "Subscription Quota Health",
      cards.length + " account" + (cards.length === 1 ? "" : "s"),
      '<div class="u-qh-grid">' + cards.join("") + "</div>",
      '<button type="button" class="btn small" data-u-act="refresh-stats">Refresh quotas</button>'
    ) + "</div>";
  }

  function memberBudgetBanner(me, now) {
    var budget = me && (me.budget || me.limits);
    if (!budget) return "";
    var nowMs = now == null ? Date.now() : now;
    var items = [
      '<div class="u-mb-box"><div class="u-mb-lbl">5-Hour Rolling Budget</div>' + budgetBarHtml(budget.window5h, nowMs) + "</div>",
      '<div class="u-mb-box"><div class="u-mb-lbl">7-Day Weekly Budget</div>' + budgetBarHtml(budget.windowWeekly, nowMs) + "</div>"
    ];
    if (budget.windowMonthlyUsd && budget.windowMonthlyUsd.limitUsd != null) {
      items.push('<div class="u-mb-box"><div class="u-mb-lbl">Monthly USD Budget</div>' + budgetBarHtml(budget.windowMonthlyUsd, nowMs) + "</div>");
    }
    return '<div class="u-member-budgets">' + card("Your USD Budgets", null, '<div class="u-mb-grid">' + items.join("") + "</div>") + "</div>";
  }

  /** Whole Usage tab (charts are painted afterwards into [data-u-chart] hosts by paintCharts). */
  function render(data, logs, ui) {
    var html = "";
    if (ui && ui.isAdmin) {
      var qh = quotaHealthStrip(ui.providerStats, ui.now);
      if (qh) html += qh + '<div class="u-gap"></div>';
      var be = birdseyeCard(ui.overview, ui);
      if (be) html += be + '<div class="u-gap"></div>';
    } else if (ui && ui.me) {
      var mb = memberBudgetBanner(ui.me, ui.now);
      if (mb) html += mb + '<div class="u-gap"></div>';
    }
    html += filterBar(ui, data);
    if (!data) return html + '<div class="empty">Loading\u2026</div>';
    html += quotaNote(data) + kpis(data) + chartsRow(data, ui);
    var acctHtml = accountsCard(data, ui);
    if (acctHtml) html += '<div class="u-gap"></div>' + acctHtml;
    html += '<div class="u-gap"></div>' + usersCard(data, ui) + '<div class="u-gap"></div>' + modelsCard(data) + '<div class="u-gap"></div>';
    html += '<div class="grid two">' + splitCard("Service tiers", data.byServiceTier || [], "serviceTier", tierLabel, "serviceTier", "No requests") +
      splitCard("Upstream routing", data.byUpstream || [], "upstream", upstreamLabel, "upstream", "No requests") + "</div>";
    html += '<div class="u-gap"></div><div id="u-logs">' + logsCard(logs, ui, data) + "</div>";
    return html;
  }

  function paintCharts(rootEl, data, ui) {
    if (!rootEl || !data) return;
    var ts = rootEl.querySelector('[data-u-chart="ts"]');
    if (ts) ts.innerHTML = timeseriesSvg(data.timeseries, { metric: ui.metric, bucket: data.bucket, width: ts.clientWidth || 720 });
    var tod = rootEl.querySelector('[data-u-chart="tod"]');
    if (tod) tod.innerHTML = timeOfDaySvg(timeOfDay(data.hourlySeries), { width: tod.clientWidth || 360 });
  }

  /* ---- tooltip ------------------------------------------------------------ */

  var tipEl = null, tipTarget = null;
  function showTip(target, x, y) {
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.className = "u-tip";
      tipEl.setAttribute("role", "tooltip");
      document.body.appendChild(tipEl);
    }
    if (tipTarget !== target) {
      if (tipTarget && tipTarget.classList) tipTarget.classList.remove("on");
      tipTarget = target;
      target.classList.add("on");
      tipEl.innerHTML = target.getAttribute("data-tip");
    }
    tipEl.style.display = "block";
    var w = tipEl.offsetWidth, h = tipEl.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    var left = x + 14 + w > vw - 8 ? x - w - 14 : x + 14;
    var top = Math.min(Math.max(8, y - h / 2), vh - h - 8);
    tipEl.style.left = Math.max(8, left) + "px";
    tipEl.style.top = top + "px";
  }
  function hideTip() {
    if (tipEl) tipEl.style.display = "none";
    if (tipTarget && tipTarget.classList) tipTarget.classList.remove("on");
    tipTarget = null;
  }
  function attachTooltips(doc) {
    doc.addEventListener("mousemove", function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest("[data-tip]") : null;
      if (t) showTip(t, ev.clientX, ev.clientY); else if (tipTarget) hideTip();
    });
    doc.addEventListener("click", function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest("[data-tip]") : null;
      if (t) showTip(t, ev.clientX, ev.clientY);
    });
    doc.addEventListener("scroll", hideTip, true);
  }

  return {
    COLORS: COLORS, RANGES: RANGES, FILTERS: FILTERS,
    esc: esc, int: int, compact: compact, usd: usd, ago: ago, resetIn: resetIn, pct: pct, msLabel: msLabel, hitTone: hitTone, statusTone: statusTone, upstreamLabel: upstreamLabel,
    windowUsedPercent: windowUsedPercent, modelGroupTitle: modelGroupTitle, groupQuotaWindows: groupQuotaWindows,
    rangeBounds: rangeBounds, buildQuery: buildQuery, stateToHash: stateToHash, hashToState: hashToState,
    timeOfDay: timeOfDay, csvCell: csvCell, logsCsv: logsCsv, CSV_COLUMNS: CSV_COLUMNS,
    timeseriesSvg: timeseriesSvg, timeOfDaySvg: timeOfDaySvg,
    birdseyeCard: birdseyeCard, quotaHealthStrip: quotaHealthStrip, memberBudgetBanner: memberBudgetBanner, accountsCard: accountsCard,
    render: render, logsCard: logsCard, paintCharts: paintCharts, attachTooltips: attachTooltips, hideTip: hideTip
  };
})();
`;

export const USAGE_DASHBOARD_STYLE = `
.u-filterbar { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 12px 14px; margin: 4px 0 14px; display: grid; gap: 10px; }
.u-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; min-width: 0; }
.u-selects { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
.u-filter { display: grid; gap: 3px; min-width: 0; }
.u-filter > span { color: var(--text-3); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.u-filter select { width: 100%; min-width: 0; text-overflow: ellipsis; }
.u-seg { display: inline-flex; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 2px; flex-wrap: wrap; }
.u-seg button { background: none; border: 0; color: var(--text-2); padding: 5px 11px; border-radius: 8px; cursor: pointer; font-size: 13px; white-space: nowrap; }
.u-seg button:hover { color: var(--text); }
.u-seg button.on { background: var(--panel-2); color: var(--text); box-shadow: 0 0 0 1px var(--line-strong); }
.u-seg.small button { padding: 2px 9px; font-size: 12px; }
.u-chips .chip { font-family: var(--sans); font-size: 12px; margin: 0; }
.u-kpis { grid-template-columns: repeat(auto-fit, minmax(min(100%, 185px), 1fr)); }
.u-kpi .value { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.u-kpi .value .badge { font-size: 11px; }
.u-kpi .u-share { margin-top: 8px; }
.u-unit { font-size: 13px; color: var(--text-3); font-weight: 500; }
.u-hitval.u-good { color: #00c39c; }
.u-hitval.u-mid { color: var(--accent); }
.u-hitval.u-low { color: var(--text-2); }
.u-charts { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
@media (max-width: 960px) { .u-charts { grid-template-columns: minmax(0, 1fr); } }
.u-chart { padding: 6px 10px 10px; min-height: 120px; }
.u-chart .empty { padding: 60px 16px; }
.u-svg { display: block; max-width: 100%; height: auto; }
.u-svg .u-grid { stroke: var(--line); stroke-width: 1; }
.u-svg .u-axis { fill: var(--text-3); font-size: 10.5px; font-family: var(--sans); font-variant-numeric: tabular-nums; }
.u-svg .u-strip-title { fill: var(--text-2); font-size: 11px; }
.u-svg .u-peak { fill: var(--text-2); font-size: 10.5px; font-weight: 600; }
.u-svg .u-hit { fill: transparent; cursor: crosshair; }
.u-svg .u-hit:hover, .u-svg .u-hit.on { fill: rgba(201, 206, 214, 0.07); }
.u-legend { display: flex; gap: 14px; flex-wrap: wrap; padding: 10px 16px 0; color: var(--text-2); font-size: 12px; }
.u-legend span { display: inline-flex; align-items: center; gap: 6px; }
.u-legend i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.u-legend i.u-line { height: 3px; border-radius: 2px; width: 14px; }
.u-tip { position: fixed; z-index: 30; display: none; pointer-events: none; min-width: 180px; max-width: 280px; background: #1b1f26; border: 1px solid var(--line-strong); border-radius: 10px; padding: 8px 10px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); font-size: 12px; }
.u-tip-h { font-weight: 600; color: var(--text); margin-bottom: 5px; }
.u-tip-row { display: flex; align-items: center; gap: 7px; padding: 1px 0; color: var(--text-2); }
.u-tip-row i { width: 8px; height: 8px; border-radius: 2px; flex: 0 0 8px; }
.u-tip-row span { flex: 1; }
.u-tip-row b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
.u-tip-dim { color: var(--text-3); font-weight: 500; }
.u-gap { height: 14px; }
.u-table td { vertical-align: middle; }
.u-table td.u-model { white-space: nowrap; }
.u-card-head { flex-wrap: wrap; row-gap: 6px; }
.u-table tr.u-xf { cursor: pointer; }
.u-table tr.u-xf:hover td, .u-table tr.u-xf:focus td { background: rgba(143, 179, 255, 0.05); }
.u-table tr.u-xf:focus { outline: none; }
.u-table tr.u-acct-group td { background: var(--bg-raised); font-size: 12.5px; }
.u-table td.u-acct-indent { padding-left: 26px; }
.u-strong { font-weight: 600; }
.u-small { font-size: 11.5px; }
.u-share { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; min-width: 60px; flex: 1 1 60px; }
.u-share > span { display: block; height: 100%; background: var(--titanium); border-radius: 3px; }
.u-sharecell { min-width: 130px; }
.u-sharecell .u-share { margin-bottom: 3px; }
.u-quota { min-width: 130px; display: grid; gap: 3px; }
.u-bar { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; min-width: 90px; }
.u-bar > span { display: block; height: 100%; border-radius: 3px; transition: width 0.2s; }
.u-budget { min-width: 150px; display: grid; gap: 3px; font-variant-numeric: tabular-nums; }
.u-budget-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; white-space: nowrap; }
.u-provchips { display: flex; flex-wrap: wrap; gap: 4px; max-width: 240px; }
.u-provchips .chip { margin: 0; }
.u-be-strip { display: flex; flex-wrap: wrap; gap: 16px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--bg-raised); }
.u-be-stat { display: grid; gap: 2px; font-variant-numeric: tabular-nums; }
.u-be-stat b { font-size: 14px; font-weight: 600; }
.u-qh-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 10px; padding: 12px 14px; }
.u-qh-card { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; display: grid; gap: 7px; align-content: start; }
.u-qh-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; }
.u-qh-err { color: var(--danger); font-size: 11.5px; overflow-wrap: anywhere; }
.u-qwins { display: grid; gap: 6px; }
.u-qwin { display: grid; gap: 3px; }
.u-qwin-top { display: flex; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-2); }
.u-qwin-val { font-variant-numeric: tabular-nums; color: var(--text); font-weight: 600; }
.u-qmodels { margin-top: 2px; }
.u-qmodels summary { font-size: 11px; color: var(--accent); cursor: pointer; min-height: 22px; margin-top: 0; }
.u-qmodels-list { display: grid; gap: 3px; margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--line); font-size: 11px; }
.u-qmodel-row { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
.u-mb-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 12px; padding: 14px 16px; }
.u-mb-box { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; display: grid; gap: 6px; }
.u-mb-lbl { color: var(--text-3); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.u-mini { font-size: 11px; padding: 1px 7px; }
.u-prov { text-transform: lowercase; }
.u-err { color: var(--danger); font-size: 11px; font-weight: 600; }
.u-time { white-space: nowrap; font-variant-numeric: tabular-nums; }
.u-logs td { white-space: nowrap; }
.u-pager { display: flex; gap: 8px; justify-content: flex-end; align-items: center; padding: 10px 14px; border-top: 1px solid var(--line); flex-wrap: wrap; }
.u-quota-note { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 9px 14px; margin-bottom: 12px; font-size: 13px; color: var(--text-2); }
.u-quota-note.warn { border-color: rgba(242,196,109,0.4); }
.u-quota-note.bad { border-color: rgba(255,138,138,0.45); color: var(--danger); }
@media (max-width: 640px) {
  .u-filterbar { padding: 10px; }
  .u-selects { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .u-seg button { padding: 5px 8px; }
  .u-legend { gap: 10px; }
}
`;

export interface UsageDashboardUi {
  range: string;
  filters: Record<string, string>;
  metric: string;
  isAdmin: boolean;
  overview?: unknown;
  providerStats?: unknown;
  me?: unknown;
  now?: number;
}

export interface UsageDashboardApi {
  COLORS: Record<string, string>;
  esc(v: unknown): string;
  compact(n: number): string;
  usd(n: number): string;
  ago(iso: string | null | undefined, now?: number): string;
  resetIn(iso: string | null | undefined, now?: number): string;
  pct(rate: number | null, digits?: number): string;
  statusTone(code: number): string;
  upstreamLabel(u: string): string;
  windowUsedPercent(w: unknown, now?: number): number;
  modelGroupTitle(group: string): string;
  groupQuotaWindows(windows: unknown[], providerType: string, now?: number): Array<{
    key: string;
    label: string;
    usedPercent: number;
    resetAt: string | null;
    status: string;
    differs: boolean;
    count: number;
    models: Array<{ name: string; label: string; usedPercent: number; resetAt: string | null }>;
  }>;
  buildQuery(range: string, filters: Record<string, string>, extra?: Record<string, string | number>, now?: number): string;
  stateToHash(range: string, filters: Record<string, string>): string;
  hashToState(hash: string): { range: string; filters: Record<string, string> };
  timeOfDay(hourly: { hourIso: string; requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }[]): {
    hour: number;
    requests: number;
    tokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    estimatedCostUsd: number;
  }[];
  csvCell(v: unknown): string;
  logsCsv(rows: Record<string, unknown>[]): string;
  CSV_COLUMNS: string[];
  timeseriesSvg(points: unknown[], opts?: { metric?: string; bucket?: string; width?: number }): string;
  birdseyeCard(overview: unknown, ui?: { isAdmin?: boolean; now?: number }): string;
  quotaHealthStrip(providerStats: unknown, now?: number): string;
  memberBudgetBanner(me: unknown, now?: number): string;
  accountsCard(data: unknown, ui?: { isAdmin?: boolean; providerStats?: unknown }): string;
  render(data: unknown, logs: unknown, ui: UsageDashboardUi): string;
}

/** Evaluate `USAGE_DASHBOARD_SCRIPT` outside a browser (helpers + renderers only touch strings and data). */
export function loadUsageDashboard(): UsageDashboardApi {
  return new Function(`${USAGE_DASHBOARD_SCRIPT}\nreturn HelmUsage;`)() as UsageDashboardApi;
}
