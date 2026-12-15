/**
 * Schema-driven form engine for the dashboard's Master Template tab.
 *
 * The form is generated entirely from the JSON Schema of `HubMasterTemplateSchema`
 * (`getHubMasterTemplateJsonSchema()` in `@helm/protocol`): there is no field list here.
 * Any field or section added to the Zod schema shows up in the form automatically, rendered
 * by its JSON type plus optional `.meta()` title / description / `x-ui` hints.
 *
 * `TEMPLATE_FORM_SCRIPT` is plain browser JavaScript (no build step, no external assets) that
 * defines a global `HelmSchemaForm` with pure helpers (schema resolution, defaults, pruning,
 * path get/set, conditional visibility) and an HTML-string renderer. The dashboard inlines it;
 * tests evaluate it with `loadTemplateSchemaForm()`.
 *
 * Written with `String.raw` so regexes and escapes read naturally: keep it ASCII-only (use
 * `\uXXXX` escapes inside JS strings), and never use backticks or dollar-brace sequences.
 */

export const TEMPLATE_FORM_SCRIPT = String.raw`
var HelmSchemaForm = (function () {
  "use strict";

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function isObj(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  /* ---- paths ------------------------------------------------------------ */

  function pathKey(path) { return path.join("."); }
  function parsePath(key) {
    if (key === "" || key == null) return [];
    return String(key).split(".").map(function (p) { return /^\d+$/.test(p) ? Number(p) : p; });
  }
  function getAt(obj, path) {
    var cur = obj;
    for (var i = 0; i < path.length; i++) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[path[i]];
    }
    return cur;
  }
  /** Set (or with value === undefined, delete) the value at path, creating containers on the way. */
  function setAt(obj, path, value) {
    if (!path.length) return value;
    var cur = obj;
    for (var i = 0; i < path.length - 1; i++) {
      var k = path[i];
      if (cur[k] == null || typeof cur[k] !== "object") cur[k] = typeof path[i + 1] === "number" ? [] : {};
      cur = cur[k];
    }
    var last = path[path.length - 1];
    if (value === undefined && !Array.isArray(cur)) delete cur[last];
    else cur[last] = value;
    return obj;
  }

  /* ---- schema ----------------------------------------------------------- */

  function lookupRef(root, ref) {
    if (typeof ref !== "string" || ref.indexOf("#") !== 0) return {};
    var parts = ref.slice(1).split("/").filter(Boolean);
    var cur = root;
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return {};
      cur = cur[parts[i].replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    return cur || {};
  }
  function merge(a, b) {
    var out = {}, k;
    for (k in a) if (own(a, k)) out[k] = a[k];
    for (k in b) if (own(b, k)) out[k] = b[k];
    return out;
  }
  function without(o, key) {
    var out = {};
    for (var k in o) if (own(o, k) && k !== key) out[k] = o[k];
    return out;
  }
  /** Follow $ref (inline or $defs), flatten allOf, and unwrap nullable anyOf/oneOf. */
  function resolve(s, root) {
    var guard = 0;
    s = s || {};
    while (guard++ < 32) {
      if (s.$ref) { s = merge(lookupRef(root, s.$ref), without(s, "$ref")); continue; }
      if (s.allOf && !s.type) {
        var acc = without(s, "allOf");
        s.allOf.forEach(function (part) { acc = merge(resolve(part, root), acc); });
        s = acc;
        continue;
      }
      var alts = !s.type && (s.anyOf || s.oneOf);
      if (alts) {
        var real = alts.map(function (b) { return resolve(b, root); }).filter(function (b) { return b.type !== "null"; });
        if (real.length === 1) { s = merge(real[0], without(without(s, "anyOf"), "oneOf")); continue; }
      }
      break;
    }
    return s;
  }
  function typeOf(s) {
    if (s.type) {
      if (Array.isArray(s.type)) {
        var t = s.type.filter(function (x) { return x !== "null"; });
        return t[0] || "any";
      }
      return s.type;
    }
    if (s.enum) return typeof s.enum[0] === "number" ? "number" : typeof s.enum[0] === "boolean" ? "boolean" : "string";
    if (own(s, "const")) return typeof s.const;
    if (s.properties) return "object";
    if (s.items) return "array";
    return "any";
  }
  function ui(s) { return (s && s["x-ui"]) || {}; }
  function isRequired(parent, key) { return !!(parent && parent.required && parent.required.indexOf(key) >= 0); }

  /**
   * Widget for a schema: text | url | textarea | select | boolean | number | integer |
   * tags (string[]) | list (object[]) | object | json (anything else, edited as JSON).
   */
  function kindOf(s, root) {
    s = resolve(s, root);
    var hint = ui(s).widget;
    var t = typeOf(s);
    if (t === "string") {
      if (s.enum || hint === "select") return s.enum ? "select" : "text";
      if (hint === "textarea" || hint === "text" || hint === "url") return hint;
      if (s.format === "uri" || s.format === "url") return "url";
      if (typeof s.maxLength === "number" && s.maxLength >= 500) return "textarea";
      return "text";
    }
    if (t === "boolean") return "boolean";
    if (t === "integer") return "integer";
    if (t === "number") return "number";
    if (t === "array") {
      var it = resolve(s.items || {}, root);
      var itType = typeOf(it);
      if (itType === "string" || itType === "number" || itType === "integer") return "tags";
      if (itType === "object" && it.properties) return "list";
      return "json";
    }
    if (t === "object") return s.properties ? "object" : "json";
    return "json";
  }
  var COMPACT = { text: 1, url: 1, select: 1, boolean: 1, number: 1, integer: 1 };
  function isCompact(kind) { return !!COMPACT[kind]; }

  function humanize(key) {
    var words = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
  }
  function labelOf(key, s) { return (s && s.title) || humanize(key); }
  function singular(title) {
    var t = String(title || "Item");
    if (/ies$/i.test(t)) return t.slice(0, -3) + "y";
    if (/ses$/i.test(t)) return t.slice(0, -2);
    if (/s$/i.test(t) && !/ss$/i.test(t)) return t.slice(0, -1);
    return t;
  }
  function itemLabelOf(arr, root, key) {
    var item = resolve(arr.items || {}, root);
    return ui(arr).itemLabel || ui(item).itemLabel || singular(item.title || arr.title || humanize(key || "item"));
  }
  function summaryFieldsOf(arr, root) {
    var item = resolve(arr.items || {}, root);
    var f = ui(arr).summaryFields || ui(item).summaryFields;
    if (f && f.length) return f;
    var props = item.properties || {};
    return Object.keys(props).filter(function (k) { return typeOf(resolve(props[k], root)) === "string"; }).slice(0, 2);
  }
  /** Schema for the value at path (walking properties / items). */
  function schemaAt(root, path) {
    var s = resolve(root, root);
    for (var i = 0; i < path.length; i++) {
      var seg = path[i];
      if (typeof seg === "number" || typeOf(s) === "array") s = resolve(s.items || {}, root);
      else s = resolve((s.properties || {})[seg] || {}, root);
    }
    return s;
  }

  /** A fresh value for a schema: its default, or (objects) its required children, "" / false / 0 / []. */
  function defaultFor(s, root) {
    s = resolve(s, root);
    if (own(s, "default")) return clone(s.default);
    if (own(s, "const")) return s.const;
    var t = typeOf(s);
    if (t === "object") {
      var out = {};
      var props = s.properties || {};
      (s.required || []).forEach(function (k) {
        if (!props[k]) return;
        var v = defaultFor(props[k], root);
        if (v !== undefined) out[k] = v;
      });
      return out;
    }
    if (t === "array") return [];
    if (t === "string") return s.enum ? s.enum[0] : "";
    if (t === "boolean") return false;
    if (t === "number" || t === "integer") return typeof s.minimum === "number" ? s.minimum : 0;
    return undefined;
  }

  /**
   * The value to save: drops blank optional strings, unset numbers and empty optional arrays
   * (so optional .min(1) / .url() fields left blank never fail validation), removes blank tags,
   * and keeps any key the schema does not know about untouched.
   */
  function prune(value, s, root) {
    s = resolve(s, root);
    var t = typeOf(s);
    if (value === undefined) return undefined;
    if (t === "object" && isObj(value) && s.properties) {
      var out = {};
      Object.keys(value).forEach(function (k) {
        var child = value[k];
        if (!own(s.properties, k)) { if (child !== undefined) out[k] = child; return; }
        var cs = resolve(s.properties[k], root);
        if (!isVisible(cs, value)) return; // hidden by visibleWhen (e.g. url on a stdio MCP server)
        var p = prune(child, cs, root);
        var optional = !isRequired(s, k);
        if (p === undefined) return;
        if (optional && p === "") return;
        if (optional && Array.isArray(p) && !p.length && !own(cs, "default")) return;
        out[k] = p;
      });
      return out;
    }
    if (t === "array" && Array.isArray(value)) {
      var is = resolve(s.items || {}, root);
      var it = typeOf(is);
      return value
        .map(function (v) { return prune(v, is, root); })
        .filter(function (v) { return v !== undefined && !((it === "string") && typeof v === "string" && !v.trim()); });
    }
    if (t === "number" || t === "integer") {
      if (value === "" || value === null) return undefined;
      var n = typeof value === "number" ? value : Number(value);
      return isFinite(n) ? n : value;
    }
    return value;
  }

  /** visibleWhen: { field, equals } | { field, notEquals } | { field, in: [...] } against the sibling value. */
  function isVisible(s, parentValue) {
    var w = ui(s).visibleWhen;
    if (!w || !w.field) return true;
    var v = isObj(parentValue) ? parentValue[w.field] : undefined;
    if (own(w, "equals")) return v === w.equals;
    if (own(w, "notEquals")) return v !== w.notEquals;
    if (Array.isArray(w["in"])) return w["in"].indexOf(v) >= 0;
    return true;
  }

  /** Items under a value, for count badges: array length, or the sum of arrays inside an object. */
  function countOf(value) {
    if (Array.isArray(value)) return value.length;
    if (isObj(value)) {
      var n = 0, any = false;
      Object.keys(value).forEach(function (k) { if (Array.isArray(value[k])) { any = true; n += value[k].length; } });
      return any ? n : null;
    }
    return null;
  }
  function summaryText(arr, root, item) {
    if (!isObj(item)) return "";
    var props = resolve(arr.items || {}, root).properties || {};
    return summaryFieldsOf(arr, root)
      .filter(function (k) { return !props[k] || isVisible(resolve(props[k], root), item); })
      .map(function (k) { return item[k]; })
      .filter(function (v) { return v !== undefined && v !== null && String(v).trim() !== ""; })
      .map(function (v) { var s = String(v).replace(/\s+/g, " ").trim(); return s.length > 80 ? s.slice(0, 79) + "\u2026" : s; })
      .join(" \u00b7 ");
  }

  /** Top-level layout: primitive fields go to "General", every object / array gets its own section. */
  function layout(root) {
    var s = resolve(root, root);
    var props = s.properties || {};
    var general = [], sections = [];
    Object.keys(props).forEach(function (k) {
      var ps = resolve(props[k], root);
      if (ui(ps).readOnly || ps.readOnly) return;
      var kind = kindOf(ps, root);
      if (kind === "list" || kind === "tags" || kind === "object" || kind === "json") sections.push(k);
      else general.push(k);
    });
    return { general: general, sections: sections };
  }

  /** Zod issues \u2192 { "a.0.b": "message" }. */
  function issueMap(issues) {
    var out = {};
    (issues || []).forEach(function (i) {
      var key = pathKey(i.path || []);
      out[key] = out[key] ? out[key] + "; " + i.message : i.message;
    });
    return out;
  }
  function hasErrorUnder(errors, key) {
    var prefix = key ? key + "." : "";
    for (var k in errors) if (own(errors, k) && (k === key || (key === "" ? true : k.indexOf(prefix) === 0))) return true;
    return false;
  }

  /* ---- rendering -------------------------------------------------------- */

  var ICON = { up: "\u2191", down: "\u2193", dup: "\u29c9", remove: "\u00d7", chevron: "\u203a" };
  function attr(name, value) { return value == null || value === "" ? "" : " " + name + '="' + esc(value) + '"'; }
  function dlId(key) { return "sf-dl-" + key.replace(/[^A-Za-z0-9_-]/g, "_"); }
  function datalist(key, suggestions) {
    if (!suggestions || !suggestions.length) return "";
    return '<datalist id="' + dlId(key) + '">' + suggestions.map(function (v) { return '<option value="' + esc(v) + '"></option>'; }).join("") + "</datalist>";
  }
  function errorLine(ctx, key) {
    var e = ctx.errors && ctx.errors[key];
    return e ? '<div class="sf-error" role="alert">' + esc(e) + "</div>" : "";
  }
  function describe(s) { return s.description ? '<div class="sf-desc">' + esc(s.description) + "</div>" : ""; }

  function control(kind, s, value, key, required) {
    var h = ui(s);
    var common = ' data-sf-path="' + esc(key) + '" data-sf-kind="' + kind + '"' + attr("placeholder", h.placeholder) + (h.readOnly ? " readonly" : "");
    if (kind === "textarea") {
      var rows = typeof s.maxLength === "number" && s.maxLength > 2000 ? 8 : 4;
      return '<textarea class="field sf-input sf-textarea" rows="' + rows + '"' + common + attr("maxlength", s.maxLength) + ' spellcheck="false">' + esc(value == null ? "" : value) + "</textarea>";
    }
    if (kind === "select") {
      var opts = (required ? "" : '<option value=""' + (value == null || value === "" ? " selected" : "") + ">\u2014 not set \u2014</option>") +
        (s.enum || []).map(function (o) { return '<option value="' + esc(o) + '"' + (o === value ? " selected" : "") + ">" + esc(o) + "</option>"; }).join("");
      return '<select class="field sf-input"' + common + ">" + opts + "</select>";
    }
    if (kind === "number" || kind === "integer") {
      return '<input class="field sf-input" type="number"' + common + attr("min", s.minimum) + attr("max", s.maximum) + (kind === "integer" ? ' step="1"' : ' step="any"') +
        ' value="' + esc(value == null ? "" : value) + '">';
    }
    var list = h.suggestions && h.suggestions.length ? attr("list", dlId(key)) : "";
    return '<input class="field sf-input" type="' + (kind === "url" ? "url" : "text") + '"' + common + list + attr("maxlength", s.maxLength) +
      ' spellcheck="false" autocomplete="off" value="' + esc(value == null ? "" : value) + '">' + datalist(key, h.suggestions);
  }

  function renderBoolean(s, value, key, label, required, ctx) {
    var unsettable = !required && !own(s, "default");
    var state = value === undefined
      ? (unsettable ? '<span class="sf-unset">not set</span>' : "")
      : unsettable ? '<button type="button" class="sf-link" data-sf-act="unset" data-sf-path="' + esc(key) + '">reset</button>' : "";
    return '<div class="sf-field sf-k-boolean' + (ctx.errors && ctx.errors[key] ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' +
      '<label class="sf-switch"><input type="checkbox" data-sf-path="' + esc(key) + '" data-sf-kind="boolean"' + (value === true || (value === undefined && s["default"] === true) ? " checked" : "") + ">" +
      '<span class="sf-track"><span class="sf-thumb"></span></span><span class="sf-switch-label">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + "</span>" + state + "</label>" +
      describe(s) + errorLine(ctx, key) + "</div>";
  }

  function renderTags(s, value, key, label, required, ctx) {
    var arr = Array.isArray(value) ? value : [];
    var item = resolve(s.items || {}, ctx.root);
    var h = merge(ui(item), ui(s));
    var chips = arr.map(function (v, i) {
      var err = ctx.errors && ctx.errors[key + "." + i];
      return '<span class="chip sf-chip' + (err ? " sf-chip-err" : "") + '"' + attr("title", err) + ">" + esc(v) +
        '<button type="button" data-sf-act="tag-remove" data-sf-path="' + esc(key) + '" data-sf-index="' + i + '" aria-label="Remove ' + esc(v) + '">\u00d7</button></span>';
    }).join("");
    return '<div class="sf-field sf-wide sf-k-tags' + (hasErrorUnder(ctx.errors || {}, key) ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' +
      (key.indexOf(".") >= 0 ? '<div class="sf-label">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + ' <span class="sf-count">' + arr.length + "</span></div>" : "") +
      '<div class="sf-tags">' + chips +
      '<input class="sf-tag-input" data-sf-tags="' + esc(key) + '"' + attr("placeholder", (h.placeholder ? h.placeholder + " \u2014 " : "") + "Enter or comma to add; paste a list") +
      (h.suggestions && h.suggestions.length ? attr("list", dlId(key)) : "") + ' autocomplete="off" spellcheck="false">' +
      '<button type="button" class="btn small" data-sf-act="tag-add" data-sf-path="' + esc(key) + '">Add</button>' +
      (arr.length ? '<button type="button" class="sf-link" data-sf-act="tag-clear" data-sf-path="' + esc(key) + '">clear</button>' : "") +
      "</div>" + datalist(key, h.suggestions) + (key.indexOf(".") >= 0 ? describe(s) : "") + errorLine(ctx, key) + "</div>";
  }

  function renderList(s, value, path, label, required, ctx) {
    var key = pathKey(path);
    var arr = Array.isArray(value) ? value : [];
    var itemSchema = resolve(s.items || {}, ctx.root);
    var itemLabel = itemLabelOf(s, ctx.root, path[path.length - 1]);
    var items = arr.map(function (item, i) {
      var ipath = path.concat(i);
      var ikey = pathKey(ipath);
      var open = ctx.isItemOpen ? ctx.isItemOpen(item, ikey) : false;
      var err = hasErrorUnder(ctx.errors || {}, ikey);
      var summary = summaryText(s, ctx.root, item);
      return '<div class="sf-item' + (open ? " open" : "") + (err ? " sf-has-err" : "") + '" data-sf-item="' + esc(ikey) + '">' +
        '<div class="sf-item-head">' +
        '<button type="button" class="sf-item-toggle" data-sf-act="item-toggle" data-sf-path="' + esc(ikey) + '" aria-expanded="' + (open ? "true" : "false") + '">' +
        '<span class="sf-chev">' + ICON.chevron + '</span><span class="sf-item-kind">' + esc(itemLabel) + " " + (i + 1) + "</span>" +
        '<span class="sf-item-sum" data-sf-summary="' + esc(ikey) + '">' + (summary ? esc(summary) : '<span class="muted">untitled</span>') + "</span>" +
        (err ? '<span class="badge danger">fix</span>' : "") + "</button>" +
        '<span class="sf-item-tools">' +
        '<button type="button" class="sf-icon" data-sf-act="item-up" data-sf-path="' + esc(ikey) + '" title="Move up"' + (i === 0 ? " disabled" : "") + ">" + ICON.up + "</button>" +
        '<button type="button" class="sf-icon" data-sf-act="item-down" data-sf-path="' + esc(ikey) + '" title="Move down"' + (i === arr.length - 1 ? " disabled" : "") + ">" + ICON.down + "</button>" +
        '<button type="button" class="sf-icon" data-sf-act="item-dup" data-sf-path="' + esc(ikey) + '" title="Duplicate">' + ICON.dup + "</button>" +
        '<button type="button" class="sf-icon sf-danger" data-sf-act="item-remove" data-sf-path="' + esc(ikey) + '" title="Remove">' + ICON.remove + "</button>" +
        "</span></div>" +
        (open ? '<div class="sf-item-body">' + errorLine(ctx, ikey) + renderObjectBody(itemSchema, item, ipath, ctx) + "</div>" : "") +
        "</div>";
    }).join("");
    var head = path.length > 1
      ? '<div class="sf-label">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + ' <span class="sf-count">' + arr.length + "</span></div>" + describe(s)
      : "";
    return '<div class="sf-field sf-wide sf-k-list' + (ctx.errors && ctx.errors[key] ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' + head +
      '<div class="sf-list">' + (items || '<div class="sf-empty">No ' + esc(label.toLowerCase()) + " yet.</div>") + "</div>" +
      '<button type="button" class="btn small sf-add" data-sf-act="item-add" data-sf-path="' + esc(key) + '">+ Add ' + esc(itemLabel) + "</button>" +
      errorLine(ctx, key) + "</div>";
  }

  function renderJson(s, value, key, label, required, ctx) {
    var text = value === undefined ? "" : JSON.stringify(value, null, 2);
    return '<div class="sf-field sf-wide sf-k-json' + (ctx.errors && ctx.errors[key] ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' +
      '<label class="sf-label"><span class="sf-label-text">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + ' <span class="badge">JSON</span></span></label>' +
      '<textarea class="field sf-input sf-textarea sf-mono" rows="4" data-sf-path="' + esc(key) + '" data-sf-kind="json" spellcheck="false">' + esc(text) + "</textarea>" +
      describe(s) + errorLine(ctx, key) + "</div>";
  }

  function renderNestedObject(s, value, path, label, required, ctx) {
    var key = pathKey(path);
    var toggle = !required && ui(s).optionalToggle;
    var enabled = value !== undefined;
    var head = '<div class="sf-object-head"><span class="sf-label">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + "</span>" +
      (toggle ? '<label class="sf-switch sf-switch-inline"><input type="checkbox" data-sf-path="' + esc(key) + '" data-sf-kind="objtoggle"' + (enabled ? " checked" : "") + ">" +
        '<span class="sf-track"><span class="sf-thumb"></span></span><span class="sf-switch-label">' + esc(toggle) + "</span></label>" : "") + "</div>";
    var body = !toggle || enabled ? '<div class="sf-object-body">' + renderObjectBody(s, enabled ? value : {}, path, ctx) + "</div>" : "";
    return '<fieldset class="sf-field sf-wide sf-object' + (toggle && !enabled ? " sf-off" : "") + (hasErrorUnder(ctx.errors || {}, key) ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' +
      head + describe(s) + errorLine(ctx, key) + body + "</fieldset>";
  }

  /** One property of an object (skips readOnly and hidden-by-visibleWhen fields). */
  function renderField(parent, k, value, path, parentValue, ctx) {
    var s = resolve(parent.properties[k], ctx.root);
    if (ui(s).readOnly || s.readOnly) return "";
    if (!isVisible(s, parentValue)) return "";
    var key = pathKey(path);
    var kind = kindOf(s, ctx.root);
    var label = labelOf(k, s);
    var required = isRequired(parent, k);
    if (kind === "boolean") return renderBoolean(s, value, key, label, required, ctx);
    if (kind === "tags") return renderTags(s, value, key, label, required, ctx);
    if (kind === "list") return renderList(s, value, path, label, required, ctx);
    if (kind === "object") return renderNestedObject(s, value, path, label, required, ctx);
    if (kind === "json") return renderJson(s, value, key, label, required, ctx);
    return '<div class="sf-field sf-k-' + kind + (isCompact(kind) ? "" : " sf-wide") + (ctx.errors && ctx.errors[key] ? " sf-has-err" : "") + '" data-sf-field="' + esc(key) + '">' +
      '<label class="sf-label"><span class="sf-label-text">' + esc(label) + (required ? '<span class="sf-req">*</span>' : "") + "</span>" + control(kind, s, value, key, required) + "</label>" +
      describe(s) + errorLine(ctx, key) + "</div>";
  }

  function renderObjectBody(s, value, path, ctx) {
    s = resolve(s, ctx.root);
    var v = isObj(value) ? value : {};
    var props = s.properties || {};
    var html = Object.keys(props).map(function (k) { return renderField(s, k, v[k], path.concat(k), v, ctx); }).join("");
    return '<div class="sf-grid">' + html + "</div>";
  }

  /**
   * The whole form: a jump bar, a "General" card for top-level primitives, then one collapsible
   * card per top-level object / array. ctx: { errors, isItemOpen(item, key), isSectionOpen(key) }.
   */
  function renderForm(schema, draft, ctx) {
    ctx = ctx || {};
    ctx.root = schema;
    var root = resolve(schema, schema);
    var props = root.properties || {};
    var value = isObj(draft) ? draft : {};
    var lay = layout(schema);
    var jump = ['<a href="#sf-sec-general" class="sf-jump" data-sf-act="jump" data-sf-key="general">General</a>'].concat(lay.sections.map(function (k) {
      var n = countOf(value[k]);
      var err = hasErrorUnder(ctx.errors || {}, k);
      return '<a href="#sf-sec-' + esc(k) + '" class="sf-jump' + (err ? " sf-jump-err" : "") + '" data-sf-act="jump" data-sf-key="' + esc(k) + '">' + esc(labelOf(k, resolve(props[k], schema))) +
        (n != null ? ' <span class="sf-count">' + n + "</span>" : "") + "</a>";
    })).join("");
    var general = '<section class="sf-section open" id="sf-sec-general" data-sf-section="general"><div class="sf-section-head static"><span class="sf-section-title">General</span></div>' +
      '<div class="sf-section-body"><div class="sf-grid">' + lay.general.map(function (k) { return renderField(root, k, value[k], [k], value, ctx); }).join("") + "</div></div></section>";
    var sections = lay.sections.map(function (k) {
      var s = resolve(props[k], schema);
      var open = ctx.isSectionOpen ? ctx.isSectionOpen(k) : true;
      var n = countOf(value[k]);
      var err = hasErrorUnder(ctx.errors || {}, k);
      var kind = kindOf(s, schema);
      var body = kind === "object"
        ? (value[k] === undefined && !isRequired(root, k) && ui(s).optionalToggle ? renderNestedObject(s, value[k], [k], labelOf(k, s), false, ctx) : errorLine(ctx, k) + renderObjectBody(s, value[k], [k], ctx))
        : renderField(root, k, value[k], [k], value, ctx);
      return '<section class="sf-section' + (open ? " open" : "") + (err ? " sf-has-err" : "") + '" id="sf-sec-' + esc(k) + '" data-sf-section="' + esc(k) + '">' +
        '<button type="button" class="sf-section-head" data-sf-act="section" data-sf-key="' + esc(k) + '" aria-expanded="' + (open ? "true" : "false") + '">' +
        '<span class="sf-chev">' + ICON.chevron + '</span><span class="sf-section-title">' + esc(labelOf(k, s)) + "</span>" +
        (n != null ? '<span class="badge">' + n + "</span>" : "") + (err ? '<span class="badge danger">needs fixes</span>' : "") +
        (s.description ? '<span class="sf-section-desc">' + esc(s.description) + "</span>" : "") + "</button>" +
        (open ? '<div class="sf-section-body">' + body + "</div>" : "") + "</section>";
    }).join("");
    return '<div class="sf-form"><nav class="sf-jumpbar" aria-label="Template sections">' + jump + "</nav>" + general + sections + "</div>";
  }

  return {
    esc: esc, clone: clone, isObj: isObj,
    pathKey: pathKey, parsePath: parsePath, getAt: getAt, setAt: setAt,
    resolve: resolve, typeOf: typeOf, ui: ui, kindOf: kindOf, isCompact: isCompact, labelOf: labelOf, humanize: humanize,
    itemLabelOf: itemLabelOf, summaryFieldsOf: summaryFieldsOf, summaryText: summaryText, schemaAt: schemaAt,
    defaultFor: defaultFor, prune: prune, isVisible: isVisible, countOf: countOf, layout: layout,
    issueMap: issueMap, hasErrorUnder: hasErrorUnder, renderForm: renderForm, renderObjectBody: renderObjectBody,
  };
})();
`;

export const TEMPLATE_FORM_STYLE = `
.tpl-modes { display: inline-flex; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 2px; gap: 2px; }
.tpl-modes button { background: none; border: 0; color: var(--text-2); padding: 5px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; }
.tpl-modes button.on { background: var(--panel-2); color: var(--text); box-shadow: 0 0 0 1px var(--line-strong); }
.tpl-toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
.tpl-toolbar .spacer { flex: 1; }
.sf-form { display: flex; flex-direction: column; gap: 12px; }
.sf-jumpbar { position: sticky; top: 58px; z-index: 3; display: flex; gap: 6px; flex-wrap: wrap; padding: 8px; background: rgba(15,17,21,0.92); backdrop-filter: blur(8px); border: 1px solid var(--line); border-radius: 12px; }
.sf-jump { display: inline-flex; align-items: center; gap: 6px; color: var(--text-2); text-decoration: none; font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid transparent; }
.sf-jump:hover { color: var(--text); border-color: var(--line-strong); background: var(--panel-2); }
.sf-jump-err { color: var(--danger); }
.sf-count { color: var(--text-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.sf-section { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); scroll-margin-top: 120px; }
.sf-section.sf-has-err { border-color: rgba(255,138,138,0.45); }
.sf-section-head { width: 100%; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; background: none; border: 0; color: inherit; text-align: left; padding: 12px 16px; cursor: pointer; }
.sf-section-head.static { cursor: default; }
.sf-section.open > .sf-section-head { border-bottom: 1px solid var(--line); }
.sf-section-title { font-weight: 600; color: var(--titanium); font-size: 14px; }
.sf-section-desc { flex-basis: 100%; color: var(--text-3); font-size: 12px; padding-left: 22px; }
.sf-section-head.static + .sf-section-body { padding-top: 14px; }
.sf-section-body { padding: 14px 16px 16px; }
.sf-chev { display: inline-block; width: 12px; color: var(--text-3); transition: transform 0.15s; font-size: 15px; line-height: 1; }
.sf-section.open > .sf-section-head .sf-chev, .sf-item.open > .sf-item-head .sf-chev { transform: rotate(90deg); }
.sf-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
.sf-wide { grid-column: 1 / -1; }
.sf-field { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.sf-label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; font-weight: 500; color: var(--text-2); }
div.sf-label { flex-direction: row; align-items: center; gap: 6px; }
.sf-req { color: var(--warn); margin-left: 3px; }
.sf-label-text { display: inline-flex; align-items: center; gap: 4px; }
.sf-desc { color: var(--text-3); font-size: 12px; line-height: 1.4; }
.sf-input { width: 100%; font-size: 13px; }
textarea.field.sf-textarea { resize: vertical; min-height: 84px; line-height: 1.5; font-family: var(--sans); }
textarea.field.sf-mono, .sf-mono { font-family: var(--mono); font-size: 12px; }
textarea.field:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); outline: none; }
.sf-has-err > .sf-label .field, .sf-has-err > .sf-label textarea, .sf-has-err > .sf-tags { border-color: var(--danger) !important; }
.sf-error { color: var(--danger); font-size: 12px; }
.sf-switch { display: inline-flex; align-items: center; gap: 9px; cursor: pointer; font-size: 13px; color: var(--text); user-select: none; }
.sf-switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.sf-track { position: relative; width: 32px; height: 18px; flex: 0 0 32px; border-radius: 999px; background: var(--line-strong); transition: background 0.15s; }
.sf-thumb { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--text-2); transition: transform 0.15s, background 0.15s; }
.sf-switch input:checked + .sf-track { background: var(--accent); }
.sf-switch input:checked + .sf-track .sf-thumb { transform: translateX(14px); background: #0b0c0f; }
.sf-switch input:focus-visible + .sf-track { box-shadow: 0 0 0 3px var(--accent-soft); }
.sf-k-boolean { justify-content: center; padding: 6px 0; }
.sf-unset { color: var(--text-3); font-size: 11px; border: 1px dashed var(--line-strong); border-radius: 999px; padding: 0 7px; }
.sf-link { background: none; border: 0; color: var(--accent); cursor: pointer; font-size: 12px; padding: 0 2px; }
.sf-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 9px; padding: 6px 8px; }
.sf-tags:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.sf-tags .chip { margin: 0; }
.sf-chip-err { border-color: var(--danger); color: var(--danger); }
.sf-tag-input { flex: 1 1 160px; min-width: 120px; background: none; border: 0; outline: none; padding: 3px 2px; font-size: 13px; }
.sf-list { display: flex; flex-direction: column; gap: 8px; }
.sf-empty { color: var(--text-3); font-size: 12px; padding: 10px 12px; border: 1px dashed var(--line-strong); border-radius: 10px; text-align: center; }
.sf-add { align-self: flex-start; margin-top: 8px; }
.sf-item { background: var(--panel-2); border: 1px solid var(--line); border-radius: 10px; }
.sf-item.open { border-color: var(--line-strong); }
.sf-item.sf-has-err { border-color: rgba(255,138,138,0.55); }
.sf-item-head { display: flex; align-items: center; gap: 6px; padding: 4px 6px 4px 0; }
.sf-item-toggle { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; background: none; border: 0; color: inherit; text-align: left; padding: 7px 10px; cursor: pointer; }
.sf-item-kind { color: var(--text-3); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; white-space: nowrap; }
.sf-item-sum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.sf-item-tools { display: flex; gap: 2px; flex-shrink: 0; }
.sf-icon { width: 26px; height: 26px; display: grid; place-items: center; background: none; border: 1px solid transparent; border-radius: 7px; color: var(--text-2); cursor: pointer; font-size: 13px; }
.sf-icon:hover:not(:disabled) { border-color: var(--line-strong); background: var(--panel); color: var(--text); }
.sf-icon:disabled { opacity: 0.3; cursor: default; }
.sf-icon.sf-danger:hover { color: var(--danger); }
.sf-item-body { padding: 4px 12px 14px; border-top: 1px solid var(--line); padding-top: 12px; }
.sf-object { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px 12px; margin: 0; background: rgba(255,255,255,0.012); }
.sf-object.sf-off { background: none; border-style: dashed; }
.sf-object-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.sf-object-head .sf-label { font-size: 13px; color: var(--text); }
.sf-object-body { margin-top: 10px; }
.sf-switch-inline { margin-left: auto; font-size: 12px; color: var(--text-2); }
.tpl-json-err { color: var(--danger); font-size: 12px; margin-top: 8px; }
@media (max-width: 720px) {
  .sf-grid { grid-template-columns: minmax(0, 1fr); }
  .sf-jumpbar { position: static; }
  .sf-item-kind { display: none; }
}
`;

export interface TemplateSchemaFormApi {
  pathKey(path: (string | number)[]): string;
  parsePath(key: string): (string | number)[];
  getAt(obj: unknown, path: (string | number)[]): unknown;
  setAt<T>(obj: T, path: (string | number)[], value: unknown): T;
  resolve(schema: unknown, root: unknown): Record<string, any>;
  kindOf(schema: unknown, root: unknown): string;
  layout(root: unknown): { general: string[]; sections: string[] };
  defaultFor(schema: unknown, root: unknown): unknown;
  prune(value: unknown, schema: unknown, root: unknown): any;
  isVisible(schema: unknown, parentValue: unknown): boolean;
  schemaAt(root: unknown, path: (string | number)[]): Record<string, any>;
  itemLabelOf(arraySchema: unknown, root: unknown, key?: string): string;
  summaryText(arraySchema: unknown, root: unknown, item: unknown): string;
  countOf(value: unknown): number | null;
  issueMap(issues: { path?: (string | number)[]; message: string }[]): Record<string, string>;
  hasErrorUnder(errors: Record<string, string>, key: string): boolean;
  renderForm(schema: unknown, draft: unknown, ctx?: {
    errors?: Record<string, string>;
    isItemOpen?: (item: unknown, key: string) => boolean;
    isSectionOpen?: (key: string) => boolean;
  }): string;
}

/** Evaluate `TEMPLATE_FORM_SCRIPT` (outside a browser — it only touches strings and plain data). */
export function loadTemplateSchemaForm(): TemplateSchemaFormApi {
  return new Function(`${TEMPLATE_FORM_SCRIPT}\nreturn HelmSchemaForm;`)() as TemplateSchemaFormApi;
}
