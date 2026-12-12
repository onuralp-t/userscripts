// ==UserScript==
// @name         Artificial Analysis - ATVS Column
// @namespace    https://artificialanalysis.ai/
// @version      1.0.0
// @description  Adds Agentic Terminal Value Score (ATVS = I^2 / (100 * Cost)) column with API/Subsidized toggle and sorting to the AA LLM Leaderboard.
// @author       You
// @match        https://artificialanalysis.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // =========================================================================
  // LAYER 0: Constants & Assertions
  // =========================================================================

  const TARGET_PATH_PREFIX = "/leaderboards/models";
  const TRY_PER_USD_RATE = 51.0;
  const OBSERVER_DEBOUNCE_MS = 120;

  const ATVS_TIER_ELITE_MIN = 100.0;
  const ATVS_TIER_STRONG_MIN = 30.0;
  const ATVS_TIER_DECENT_MIN = 10.0;

  const STYLE_ELEMENT_ID = "aa_atvs_injected_styles";
  const ATTR_HEADER_MARKER = "data-atvs-header";
  const ATTR_CELL_MARKER = "data-atvs-cell";
  const ATTR_ORIG_COLSPAN = "data-atvs-orig-colspan";
  const ATTR_ORIG_ROW_IDX = "data-atvs-orig-idx";
  const ATTR_SORT_VALUE = "data-atvs-sort-val";

  // Ordered most-specific first; exclude_substr prevents false matches (e.g. GLM-5.3-Flash vs GLM-5.3).
  const SUBSIDY_RULES = [
    { match_substr: "deepseek v4.1 flash", exclude_substr: "", multiplier: 10.0, plan_tag: "10x Go" },
    { match_substr: "kimi k3.1 pro", exclude_substr: "", multiplier: 6.0, plan_tag: "6x Go" },
    { match_substr: "glm-5.3", exclude_substr: "flash", multiplier: 20.0, plan_tag: "20x Go" },
    { match_substr: "minimax-m3.1-flash", exclude_substr: "", multiplier: 2.0, plan_tag: "2x Go" },
    { match_substr: "minimax-m4", exclude_substr: "", multiplier: 1.5, plan_tag: "1.5x Go" },
    { match_substr: "glm-5.4", exclude_substr: "", multiplier: 1.5, plan_tag: "1.5x Go" },
    { match_substr: "qwen4 max", exclude_substr: "", multiplier: 1.5, plan_tag: "1.5x Go" },
    { match_substr: "claude haiku 5.5", exclude_substr: "", multiplier: 1.5, plan_tag: "1.5x Go" },
    { match_substr: "gpt-6 luna", exclude_substr: "", multiplier: 1.5, plan_tag: "1.5x Go" },
    { match_substr: "gpt-6.2 sol", exclude_substr: "", multiplier: 2.5, plan_tag: "~2.5x Plus" },
    { match_substr: "gpt-6.2 astra", exclude_substr: "", multiplier: 2.5, plan_tag: "~2.5x Plus" },
    { match_substr: "gemini 4 neon", exclude_substr: "", multiplier: 3.0, plan_tag: "~3x TR" }
  ];

  function assert_invariant(condition_bool, message_str) {
    if (!condition_bool) {
      throw new Error("[AA-ATVS] Invariant failed: " + message_str);
    }
  }

  // =========================================================================
  // LAYER 1: Pure Domain Math & Parsers (No DOM Side Effects)
  // =========================================================================

  function parse_intelligence_index(raw_text) {
    assert_invariant(typeof raw_text === "string", "intelligence text must be string");
    const cleaned = raw_text.trim();
    if (cleaned === "" || cleaned === "--" || cleaned === "-") {
      return null;
    }
    const parsed_num = Number.parseFloat(cleaned.replace(/,/g, ""));
    if (!Number.isFinite(parsed_num) || parsed_num <= 0) {
      return null;
    }
    return parsed_num;
  }

  function parse_cost_usd_per_task(raw_text) {
    assert_invariant(typeof raw_text === "string", "cost text must be string");
    const cleaned = raw_text.trim();
    if (cleaned === "" || cleaned === "--" || cleaned === "-") {
      return null;
    }
    const numeric_str = cleaned.replace(/[$,\s]/g, "");
    const parsed_num = Number.parseFloat(numeric_str);
    if (!Number.isFinite(parsed_num) || parsed_num < 0) {
      return null;
    }
    return parsed_num;
  }

  function lookup_subsidy_rule(model_name_raw) {
    assert_invariant(typeof model_name_raw === "string", "model name must be string");
    const normalized = model_name_raw.toLowerCase();
    for (let i = 0; i < SUBSIDY_RULES.length; i += 1) {
      const rule = SUBSIDY_RULES[i];
      const has_match = normalized.indexOf(rule.match_substr) !== -1;
      const has_excluded = rule.exclude_substr !== "" && normalized.indexOf(rule.exclude_substr) !== -1;
      if (has_match && !has_excluded) {
        return rule;
      }
    }
    return null;
  }

  function compute_atvs_metrics(intelligence_score, cost_usd_per_task, subsidy_rule, use_subsidy_mode) {
    if (intelligence_score === null || cost_usd_per_task === null) {
      return { kind: "missing", atvs_score: -1, effective_cost_usd: null, plan_tag: "" };
    }
    if (cost_usd_per_task === 0) {
      return { kind: "free", atvs_score: 0, effective_cost_usd: 0, plan_tag: "FREE" };
    }

    assert_invariant(intelligence_score > 0 && cost_usd_per_task > 0, "positive score and cost required");

    let multiplier = 1.0;
    let plan_tag = "";
    if (use_subsidy_mode && subsidy_rule !== null) {
      multiplier = subsidy_rule.multiplier;
      plan_tag = subsidy_rule.plan_tag;
    }

    const effective_cost_usd = cost_usd_per_task / multiplier;
    const atvs_score = (intelligence_score * intelligence_score) / (100.0 * effective_cost_usd);

    assert_invariant(Number.isFinite(atvs_score) && atvs_score > 0, "atvs_score must be finite > 0");
    return {
      kind: "numeric",
      atvs_score: atvs_score,
      effective_cost_usd: effective_cost_usd,
      plan_tag: plan_tag
    };
  }

  function classify_atvs_tier(atvs_metrics) {
    if (atvs_metrics.kind === "missing") {
      return "aa-atvs-muted";
    }
    if (atvs_metrics.kind === "free") {
      return "aa-atvs-free";
    }
    if (atvs_metrics.atvs_score >= ATVS_TIER_ELITE_MIN) {
      return "aa-atvs-elite";
    }
    if (atvs_metrics.atvs_score >= ATVS_TIER_STRONG_MIN) {
      return "aa-atvs-strong";
    }
    if (atvs_metrics.atvs_score >= ATVS_TIER_DECENT_MIN) {
      return "aa-atvs-decent";
    }
    return "aa-atvs-low";
  }

  function format_atvs_display(atvs_metrics) {
    if (atvs_metrics.kind === "missing") {
      return "--";
    }
    if (atvs_metrics.kind === "free") {
      return "FREE ($0)";
    }
    if (atvs_metrics.atvs_score >= 100) {
      return atvs_metrics.atvs_score.toFixed(0);
    }
    return atvs_metrics.atvs_score.toFixed(1);
  }

  function format_atvs_tooltip(intelligence_score, cost_usd_per_task, atvs_metrics) {
    if (atvs_metrics.kind === "missing") {
      return "ATVS unavailable (missing Intelligence Index or Cost/Task)";
    }
    if (atvs_metrics.kind === "free") {
      return "Listed at $0.00/task (I=" + intelligence_score + ")";
    }
    const cost_try = atvs_metrics.effective_cost_usd * TRY_PER_USD_RATE;
    return (
      "ATVS = " + intelligence_score + "^2 / (100 * $" + atvs_metrics.effective_cost_usd.toFixed(4) + ")" +
      " | API: $" + cost_usd_per_task.toFixed(4) +
      " | Eff: ~" + cost_try.toFixed(2) + " TRY/task"
    );
  }

  // =========================================================================
  // LAYER 2: DOM Table Discovery & Column Mapping
  // =========================================================================

  function find_leaderboard_table_context() {
    const tables = document.querySelectorAll("table");
    for (let i = 0; i < tables.length; i += 1) {
      const table_el = tables[i];
      const thead_el = table_el.tHead;
      const tbody_el = table_el.tBodies.length > 0 ? table_el.tBodies[0] : null;
      if (!thead_el || !tbody_el || thead_el.rows.length === 0) {
        continue;
      }

      const leaf_header_row = thead_el.rows[thead_el.rows.length - 1];
      const col_map = map_header_columns(leaf_header_row);
      if (col_map !== null) {
        return {
          table_el: table_el,
          thead_el: thead_el,
          tbody_el: tbody_el,
          group_header_row: thead_el.rows.length >= 2 ? thead_el.rows[0] : null,
          leaf_header_row: leaf_header_row,
          col_map: col_map
        };
      }
    }
    return null;
  }

  function map_header_columns(leaf_header_row) {
    assert_invariant(leaf_header_row instanceof HTMLTableRowElement, "leaf_header_row must be tr");
    let col_idx_model = 0;
    let col_idx_intelligence = -1;
    let col_idx_cost_usd = -1;
    let col_idx_atvs = -1;

    const cells = leaf_header_row.cells;
    for (let c = 0; c < cells.length; c += 1) {
      const cell_el = cells[c];
      if (cell_el.hasAttribute(ATTR_HEADER_MARKER)) {
        col_idx_atvs = c;
        continue;
      }
      const header_text = (cell_el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (header_text === "model" || header_text.indexOf("model ") === 0) {
        col_idx_model = c;
      } else if (header_text.indexOf("intelligence index") !== -1) {
        col_idx_intelligence = c;
      } else if (header_text.indexOf("cost per task") !== -1) {
        col_idx_cost_usd = c;
      }
    }

    if (col_idx_intelligence === -1 || col_idx_cost_usd === -1) {
      return null;
    }

    return {
      col_idx_model: col_idx_model,
      col_idx_intelligence: col_idx_intelligence,
      col_idx_cost_usd: col_idx_cost_usd,
      col_idx_atvs: col_idx_atvs
    };
  }

  // =========================================================================
  // LAYER 3: DOM Rendering, Style Injection, & Row Sorting
  // =========================================================================

  function ensure_styles_injected() {
    if (document.getElementById(STYLE_ELEMENT_ID)) {
      return;
    }
    const style_el = document.createElement("style");
    style_el.id = STYLE_ELEMENT_ID;
    style_el.textContent = [
      ".aa-atvs-th { white-space: nowrap; user-select: none; vertical-align: middle; }",
      ".aa-atvs-th-inner { display: inline-flex; align-items: center; gap: 6px; }",
      ".aa-atvs-sort-btn { cursor: pointer; background: none; border: none; color: inherit; font: inherit; padding: 0; display: inline-flex; align-items: center; gap: 3px; }",
      ".aa-atvs-sort-btn:hover { text-decoration: underline; }",
      ".aa-atvs-mode-btn { cursor: pointer; font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px; border: 1px solid currentColor; background: transparent; color: inherit; opacity: 0.85; }",
      ".aa-atvs-mode-btn[data-active='true'] { background: #10b981; border-color: #10b981; color: #052e16; opacity: 1; }",
      ".aa-atvs-td { white-space: nowrap; font-variant-numeric: tabular-nums; text-align: right; }",
      ".aa-atvs-pill { display: inline-block; padding: 1px 6px; border-radius: 6px; font-weight: 600; font-size: 12px; }",
      ".aa-atvs-elite { background: rgba(16, 185, 129, 0.20); color: #10b981; }",
      ".aa-atvs-strong { background: rgba(59, 130, 246, 0.18); color: #3b82f6; }",
      ".aa-atvs-decent { background: rgba(245, 158, 11, 0.16); color: #d97706; }",
      ".aa-atvs-low { opacity: 0.72; }",
      ".aa-atvs-free { background: rgba(139, 92, 246, 0.16); color: #8b5cf6; font-size: 11px; }",
      ".aa-atvs-muted { opacity: 0.45; }",
      ".aa-atvs-sub-tag { margin-left: 4px; font-size: 10px; opacity: 0.8; font-weight: 500; }"
    ].join("\n");
    document.head.appendChild(style_el);
  }

  function sync_group_header_colspan(group_header_row, target_col_idx) {
    if (!group_header_row) {
      return;
    }
    let span_cursor = 0;
    const cells = group_header_row.cells;
    for (let i = 0; i < cells.length; i += 1) {
      const group_cell = cells[i];
      const orig_span = group_cell.hasAttribute(ATTR_ORIG_COLSPAN)
        ? Number.parseInt(group_cell.getAttribute(ATTR_ORIG_COLSPAN), 10)
        : group_cell.colSpan;

      const span_end = span_cursor + orig_span;
      if (target_col_idx >= span_cursor && target_col_idx < span_end) {
        if (!group_cell.hasAttribute(ATTR_ORIG_COLSPAN)) {
          group_cell.setAttribute(ATTR_ORIG_COLSPAN, String(orig_span));
          group_cell.colSpan = orig_span + 1;
        }
        return;
      }
      span_cursor = span_end;
    }
  }

  function ensure_atvs_header_cell(ctx, app_state, on_sort_click, on_mode_click) {
    const leaf_row = ctx.leaf_header_row;
    let header_cell = null;

    if (ctx.col_map.col_idx_atvs !== -1) {
      header_cell = leaf_row.cells[ctx.col_map.col_idx_atvs];
    } else {
      header_cell = document.createElement("th");
      header_cell.setAttribute(ATTR_HEADER_MARKER, "1");
      header_cell.className = "aa-atvs-th " + (leaf_row.cells[ctx.col_map.col_idx_cost_usd].className || "");

      const inner_wrap = document.createElement("div");
      inner_wrap.className = "aa-atvs-th-inner";

      const sort_btn = document.createElement("button");
      sort_btn.type = "button";
      sort_btn.className = "aa-atvs-sort-btn";
      sort_btn.title = "ATVS = I^2 / (100 * Cost). Click to sort.";
      sort_btn.addEventListener("click", on_sort_click);

      const mode_btn = document.createElement("button");
      mode_btn.type = "button";
      mode_btn.className = "aa-atvs-mode-btn";
      mode_btn.title = "Toggle between raw AA API cost and known subsidized plan cost";
      mode_btn.addEventListener("click", on_mode_click);

      inner_wrap.appendChild(sort_btn);
      inner_wrap.appendChild(mode_btn);
      header_cell.appendChild(inner_wrap);

      const insert_before_node = leaf_row.cells[ctx.col_map.col_idx_cost_usd + 1] || null;
      leaf_row.insertBefore(header_cell, insert_before_node);
      sync_group_header_colspan(ctx.group_header_row, ctx.col_map.col_idx_cost_usd);
    }

    update_header_controls(header_cell, app_state);
    return map_header_columns(leaf_row);
  }

  function update_header_controls(header_cell, app_state) {
    const sort_btn = header_cell.querySelector(".aa-atvs-sort-btn");
    const mode_btn = header_cell.querySelector(".aa-atvs-mode-btn");
    assert_invariant(sort_btn !== null && mode_btn !== null, "header control buttons must exist");

    let arrow = "⇅";
    if (app_state.sort_dir === "desc") {
      arrow = "↓";
    } else if (app_state.sort_dir === "asc") {
      arrow = "↑";
    }
    sort_btn.textContent = "ATVS " + arrow;
    mode_btn.textContent = app_state.use_subsidy_mode ? "Sub" : "API";
    mode_btn.setAttribute("data-active", app_state.use_subsidy_mode ? "true" : "false");
  }

  function render_atvs_cell(row_el, col_map, use_subsidy_mode) {
    if (row_el.cells.length <= col_map.col_idx_cost_usd || row_el.cells.length <= col_map.col_idx_intelligence) {
      return;
    }

    const model_text = row_el.cells[col_map.col_idx_model].textContent || "";
    const intel_text = row_el.cells[col_map.col_idx_intelligence].textContent || "";
    const cost_text = row_el.cells[col_map.col_idx_cost_usd].textContent || "";

    const intelligence_score = parse_intelligence_index(intel_text);
    const cost_usd_per_task = parse_cost_usd_per_task(cost_text);
    const subsidy_rule = lookup_subsidy_rule(model_text);
    const atvs_metrics = compute_atvs_metrics(
      intelligence_score,
      cost_usd_per_task,
      subsidy_rule,
      use_subsidy_mode
    );

    let atvs_cell = row_el.cells[col_map.col_idx_atvs];
    if (!atvs_cell || !atvs_cell.hasAttribute(ATTR_CELL_MARKER)) {
      atvs_cell = document.createElement("td");
      atvs_cell.setAttribute(ATTR_CELL_MARKER, "1");
      atvs_cell.className = "aa-atvs-td " + (row_el.cells[col_map.col_idx_cost_usd].className || "");
      const insert_before_node = row_el.cells[col_map.col_idx_atvs] || null;
      row_el.insertBefore(atvs_cell, insert_before_node);
    }

    atvs_cell.setAttribute(ATTR_SORT_VALUE, String(atvs_metrics.atvs_score));
    atvs_cell.title = format_atvs_tooltip(intelligence_score, cost_usd_per_task, atvs_metrics);

    const pill_span = document.createElement("span");
    pill_span.className = "aa-atvs-pill " + classify_atvs_tier(atvs_metrics);
    pill_span.textContent = format_atvs_display(atvs_metrics);

    atvs_cell.textContent = "";
    atvs_cell.appendChild(pill_span);

    if (atvs_metrics.plan_tag !== "" && atvs_metrics.kind === "numeric") {
      const tag_span = document.createElement("span");
      tag_span.className = "aa-atvs-sub-tag";
      tag_span.textContent = atvs_metrics.plan_tag;
      atvs_cell.appendChild(tag_span);
    }
  }

  function sort_tbody_by_atvs(tbody_el, col_idx_atvs, sort_dir) {
    const row_list = [];
    const rows = tbody_el.rows;
    for (let i = 0; i < rows.length; i += 1) {
      const row_el = rows[i];
      if (!row_el.hasAttribute(ATTR_ORIG_ROW_IDX)) {
        row_el.setAttribute(ATTR_ORIG_ROW_IDX, String(i));
      }
      row_list.push(row_el);
    }

    row_list.sort(function (row_a, row_b) {
      if (sort_dir === "none") {
        const idx_a = Number.parseInt(row_a.getAttribute(ATTR_ORIG_ROW_IDX) || "0", 10);
        const idx_b = Number.parseInt(row_b.getAttribute(ATTR_ORIG_ROW_IDX) || "0", 10);
        return idx_a - idx_b;
      }

      const cell_a = row_a.cells[col_idx_atvs];
      const cell_b = row_b.cells[col_idx_atvs];
      const val_a = cell_a ? Number.parseFloat(cell_a.getAttribute(ATTR_SORT_VALUE) || "-1") : -1;
      const val_b = cell_b ? Number.parseFloat(cell_b.getAttribute(ATTR_SORT_VALUE) || "-1") : -1;

      if (val_a <= 0 && val_b <= 0) {
        return val_b - val_a;
      }
      if (val_a <= 0) {
        return 1;
      }
      if (val_b <= 0) {
        return -1;
      }
      return sort_dir === "desc" ? val_b - val_a : val_a - val_b;
    });

    const frag = document.createDocumentFragment();
    for (let i = 0; i < row_list.length; i += 1) {
      frag.appendChild(row_list[i]);
    }
    tbody_el.appendChild(frag);
  }

  // =========================================================================
  // LAYER 4: Lifecycle, State & Resource Orchestrator
  // =========================================================================

  const app_state = {
    use_subsidy_mode: false,
    sort_dir: "none",
    is_updating_dom: false,
    debounce_timer_id: null,
    mutation_observer: null,
    orig_push_state: null,
    orig_replace_state: null,
    bound_route_handler: null,
    bound_unmount_handler: null
  };

  function is_leaderboard_route() {
    return window.location.pathname.indexOf(TARGET_PATH_PREFIX) === 0;
  }

  function apply_table_update() {
    if (!is_leaderboard_route() || app_state.is_updating_dom) {
      return;
    }

    const ctx = find_leaderboard_table_context();
    if (!ctx) {
      return;
    }

    // Disconnect mutations via flag so our own DOM writes do not re-trigger the observer.
    app_state.is_updating_dom = true;
    try {
      ensure_styles_injected();
      const updated_col_map = ensure_atvs_header_cell(
        ctx,
        app_state,
        handle_sort_click,
        handle_mode_click
      );
      assert_invariant(updated_col_map !== null && updated_col_map.col_idx_atvs !== -1, "ATVS header index valid");

      const body_rows = ctx.tbody_el.rows;
      for (let r = 0; r < body_rows.length; r += 1) {
        render_atvs_cell(body_rows[r], updated_col_map, app_state.use_subsidy_mode);
      }

      if (app_state.sort_dir !== "none") {
        sort_tbody_by_atvs(ctx.tbody_el, updated_col_map.col_idx_atvs, app_state.sort_dir);
      }
    } finally {
      app_state.is_updating_dom = false;
    }
  }

  function schedule_table_update() {
    if (app_state.debounce_timer_id !== null) {
      window.clearTimeout(app_state.debounce_timer_id);
    }
    app_state.debounce_timer_id = window.setTimeout(function () {
      app_state.debounce_timer_id = null;
      apply_table_update();
    }, OBSERVER_DEBOUNCE_MS);
  }

  function handle_sort_click(event_obj) {
    event_obj.stopPropagation();
    if (app_state.sort_dir === "none") {
      app_state.sort_dir = "desc";
    } else if (app_state.sort_dir === "desc") {
      app_state.sort_dir = "asc";
    } else {
      app_state.sort_dir = "none";
    }

    const ctx = find_leaderboard_table_context();
    if (!ctx || ctx.col_map.col_idx_atvs === -1) {
      return;
    }

    app_state.is_updating_dom = true;
    try {
      update_header_controls(ctx.leaf_header_row.cells[ctx.col_map.col_idx_atvs], app_state);
      sort_tbody_by_atvs(ctx.tbody_el, ctx.col_map.col_idx_atvs, app_state.sort_dir);
    } finally {
      app_state.is_updating_dom = false;
    }
  }

  function handle_mode_click(event_obj) {
    event_obj.stopPropagation();
    app_state.use_subsidy_mode = !app_state.use_subsidy_mode;
    apply_table_update();
  }

  function mount_resources() {
    assert_invariant(app_state.mutation_observer === null, "observer must not be double-mounted");

    app_state.mutation_observer = new MutationObserver(function () {
      if (!app_state.is_updating_dom) {
        schedule_table_update();
      }
    });
    app_state.mutation_observer.observe(document.body, { childList: true, subtree: true });

    app_state.bound_route_handler = function () {
      app_state.sort_dir = "none";
      schedule_table_update();
    };
    app_state.bound_unmount_handler = unmount_resources;

    app_state.orig_push_state = history.pushState;
    app_state.orig_replace_state = history.replaceState;

    history.pushState = function () {
      const result = app_state.orig_push_state.apply(this, arguments);
      app_state.bound_route_handler();
      return result;
    };
    history.replaceState = function () {
      const result = app_state.orig_replace_state.apply(this, arguments);
      app_state.bound_route_handler();
      return result;
    };

    window.addEventListener("popstate", app_state.bound_route_handler);
    window.addEventListener("pagehide", app_state.bound_unmount_handler);

    apply_table_update();
  }

  function unmount_resources() {
    if (app_state.debounce_timer_id !== null) {
      window.clearTimeout(app_state.debounce_timer_id);
      app_state.debounce_timer_id = null;
    }
    if (app_state.mutation_observer !== null) {
      app_state.mutation_observer.disconnect();
      app_state.mutation_observer = null;
    }
    if (app_state.orig_push_state !== null) {
      history.pushState = app_state.orig_push_state;
      app_state.orig_push_state = null;
    }
    if (app_state.orig_replace_state !== null) {
      history.replaceState = app_state.orig_replace_state;
      app_state.orig_replace_state = null;
    }
    if (app_state.bound_route_handler !== null) {
      window.removeEventListener("popstate", app_state.bound_route_handler);
      app_state.bound_route_handler = null;
    }
    if (app_state.bound_unmount_handler !== null) {
      window.removeEventListener("pagehide", app_state.bound_unmount_handler);
      app_state.bound_unmount_handler = null;
    }
  }

  mount_resources();
})();
