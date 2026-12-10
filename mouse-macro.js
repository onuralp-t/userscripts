// ==UserScript==
// @name         Universal Mouse Macro Recorder & Player
// @namespace    local.mouse.macro
// @version      1.2.0
// @description  Record (Alt+R), play once (Alt+T), or loop indefinitely (Alt+Y) mouse macros across SPAs, open/closed Shadow DOM, Trusted Types sites (Google/YouTube), Canvas/WebGL, and custom UI engines with a rendered cursor.
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// ==/UserScript==

(() => {
  'use strict';

  // Single controller in the top-level frame; same-origin iframes are pierced dynamically.
  if (window.top !== window.self) {
    return;
  }

  // ============================================================================
  // 1. Constants, Assertions & Geometry Utilities
  // ============================================================================

  const STORAGE_KEY = 'universal_mouse_macro_v1';
  const SYNTHETIC_POINTER_ID = 1;
  const MOVE_SAMPLE_HOVER_MS = 16;
  const MOVE_SAMPLE_DRAG_MS = 8;
  const MOVE_MIN_DIST_PX = 2;
  const DOM_DEPTH_MAX = 32;
  const WINDOW_SCAN_MAX = 128;
  const LOOP_YIELD_MIN_MS = 16;
  const COMPAT_MOUSE_DEDUP_WINDOW_MS = 80;
  const TOAST_DURATION_MS = 2200;
  const RIPPLE_CLEANUP_MS = 500;
  const POINTER_EVENTS_ONLY_TYPES = new Set(['pointermove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave']);

  const PAGE_WINDOW = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const ORIG_TOP_ATTACH_SHADOW =
    PAGE_WINDOW.Element &&
    PAGE_WINDOW.Element.prototype &&
    typeof PAGE_WINDOW.Element.prototype.attachShadow === 'function'
      ? PAGE_WINDOW.Element.prototype.attachShadow
      : null;

  function assert(condition, message) {
    if (!condition) {
      throw new Error(`[MouseMacro] Assertion failed: ${message}`);
    }
  }

  function now_ms() {
    return performance.now();
  }

  function yield_ms(delay_ms) {
    assert(Number.isFinite(delay_ms) && delay_ms >= 0, 'delay_ms must be non-negative');
    return new Promise((resolve) => setTimeout(resolve, delay_ms));
  }

  function button_index_to_mask(button_index) {
    switch (button_index) {
      case 0:
        return 1;
      case 1:
        return 4;
      case 2:
        return 2;
      case 3:
        return 8;
      case 4:
        return 16;
      default:
        return 0;
    }
  }

  function get_frame_content_offset_px(frame_el, host_win) {
    const rect = frame_el.getBoundingClientRect();
    let pad_left_px = 0;
    let pad_top_px = 0;
    try {
      const style = host_win.getComputedStyle(frame_el);
      pad_left_px = Number.parseFloat(style.paddingLeft) || 0;
      pad_top_px = Number.parseFloat(style.paddingTop) || 0;
    } catch {
      pad_left_px = 0;
      pad_top_px = 0;
    }
    return {
      offset_x_px: rect.left + (frame_el.clientLeft || 0) + pad_left_px,
      offset_y_px: rect.top + (frame_el.clientTop || 0) + pad_top_px,
    };
  }

  function translate_client_to_top_px(client_x_px, client_y_px, source_win) {
    assert(Number.isFinite(client_x_px) && Number.isFinite(client_y_px), 'Client coords must be finite');
    let x_px = client_x_px;
    let y_px = client_y_px;
    let current_win = source_win;
    let depth_count = 0;

    while (current_win && current_win !== PAGE_WINDOW && current_win !== window) {
      assert(depth_count < DOM_DEPTH_MAX, 'Exceeded maximum iframe nesting depth');
      const frame_el = current_win.frameElement;
      if (!frame_el) break;
      const parent_win = current_win.parent || PAGE_WINDOW;
      const offset = get_frame_content_offset_px(frame_el, parent_win);
      x_px += offset.offset_x_px;
      y_px += offset.offset_y_px;
      current_win = current_win.parent;
      depth_count += 1;
    }

    return { x_px, y_px };
  }

  // ============================================================================
  // 2. Macro Storage & Validation
  // ============================================================================

  const VALID_EVENT_TYPES = new Set([
    'move',
    'down',
    'up',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'wheel',
  ]);

  let memory_macro_cache = null;

  function is_valid_macro_event(evt) {
    return (
      Boolean(evt) &&
      typeof evt === 'object' &&
      VALID_EVENT_TYPES.has(evt.type) &&
      Number.isFinite(evt.t) &&
      evt.t >= 0 &&
      Number.isFinite(evt.x) &&
      Number.isFinite(evt.y)
    );
  }

  function is_valid_macro_payload(macro) {
    if (!macro || macro.version !== 1 || !Array.isArray(macro.events)) {
      return false;
    }
    for (let i = 0; i < macro.events.length; i += 1) {
      if (!is_valid_macro_event(macro.events[i])) {
        return false;
      }
    }
    return true;
  }

  function load_macro() {
    try {
      const raw = GM_getValue(STORAGE_KEY, '');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (is_valid_macro_payload(parsed)) {
          memory_macro_cache = parsed;
          return parsed;
        }
      }
    } catch (err) {
      console.warn('[MouseMacro] Failed to read GM storage:', err);
    }
    return memory_macro_cache;
  }

  function save_macro(macro) {
    assert(is_valid_macro_payload(macro), 'Invalid macro payload');
    memory_macro_cache = macro;
    try {
      GM_setValue(STORAGE_KEY, JSON.stringify(macro));
    } catch (err) {
      console.warn('[MouseMacro] Failed to write GM storage (kept in memory):', err);
    }
  }

  // ============================================================================
  // 3. Deep DOM, Open/Closed Shadow DOM & Same-Origin Iframe Resolution
  // ============================================================================

  const closed_shadow_roots = new WeakMap();
  const shadow_hooked_windows = new WeakSet();

  function install_attach_shadow_hook(win) {
    if (!win || shadow_hooked_windows.has(win)) return;
    shadow_hooked_windows.add(win);

    try {
      const proto = win.Element && win.Element.prototype;
      if (!proto || typeof proto.attachShadow !== 'function') return;
      const orig_attach_shadow = proto.attachShadow;

      proto.attachShadow = function patched_attach_shadow(init) {
        const shadow_root = orig_attach_shadow.call(this, init);
        if (init && init.mode === 'closed') {
          closed_shadow_roots.set(this, shadow_root);
        }
        return shadow_root;
      };
    } catch {
      // Element.prototype may be frozen or non-writable on hardened sites.
    }
  }

  function get_accessible_shadow_root(el) {
    if (!el) return null;
    return el.shadowRoot || closed_shadow_roots.get(el) || null;
  }

  function resolve_target_at_point(viewport_x_px, viewport_y_px) {
    assert(Number.isFinite(viewport_x_px) && Number.isFinite(viewport_y_px), 'Coordinates must be finite');

    let doc = document;
    let win = PAGE_WINDOW;
    let local_x_px = viewport_x_px;
    let local_y_px = viewport_y_px;
    let target = null;

    for (let depth_count = 0; depth_count < DOM_DEPTH_MAX; depth_count += 1) {
      let el = doc.elementFromPoint(local_x_px, local_y_px);
      if (!el) {
        target = doc.documentElement || doc.body;
        break;
      }

      let shadow_depth = 0;
      while (el && shadow_depth < DOM_DEPTH_MAX) {
        const shadow = get_accessible_shadow_root(el);
        if (!shadow || typeof shadow.elementFromPoint !== 'function') break;
        const inner = shadow.elementFromPoint(local_x_px, local_y_px);
        if (!inner || inner === el) break;
        el = inner;
        shadow_depth += 1;
      }

      const tag_upper = (el.tagName || '').toUpperCase();
      if (tag_upper === 'IFRAME' || tag_upper === 'FRAME') {
        let child_doc = null;
        let child_win = null;
        try {
          child_doc = el.contentDocument;
          child_win = el.contentWindow;
        } catch {
          child_doc = null;
          child_win = null;
        }

        if (child_doc && child_win) {
          const offset = get_frame_content_offset_px(el, win);
          local_x_px -= offset.offset_x_px;
          local_y_px -= offset.offset_y_px;
          doc = child_doc;
          win = child_win;
          target = el;
          continue;
        }
      }

      target = el;
      break;
    }

    return {
      element: target || doc.documentElement || doc.body,
      doc,
      win,
      client_x_px: local_x_px,
      client_y_px: local_y_px,
    };
  }

  function get_ancestor_chain(node) {
    const chain = [];
    let current = node;
    let step_count = 0;

    while (current && step_count < DOM_DEPTH_MAX * 16) {
      if (current.nodeType === 1) {
        chain.push(current);
      }
      if (current.parentNode) {
        current = current.parentNode;
      } else if (current.host) {
        current = current.host;
      } else {
        current = null;
      }
      step_count += 1;
    }

    return chain;
  }

  function find_lowest_common_ancestor(el_a, el_b) {
    if (!el_a || !el_b || !el_a.isConnected || !el_b.isConnected) return null;
    if (el_a === el_b) return el_a;
    if (el_a.ownerDocument !== el_b.ownerDocument) return null;

    const chain_a = get_ancestor_chain(el_a);
    const chain_b = get_ancestor_chain(el_b);
    const set_b = new Set(chain_b);

    for (let i = 0; i < chain_a.length; i += 1) {
      if (set_b.has(chain_a[i])) {
        return chain_a[i];
      }
    }
    return null;
  }

  function is_element_disabled(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled) return true;
    try {
      return typeof el.matches === 'function' && el.matches(':disabled');
    } catch {
      return false;
    }
  }

  function is_element_inert(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.inert) return true;
    try {
      return typeof el.closest === 'function' && Boolean(el.closest('[inert]'));
    } catch {
      return false;
    }
  }

  function find_disabled_form_control_ancestor(el) {
    let current = el;
    while (current) {
      if (current.nodeType === 1) {
        const tag = (current.tagName || '').toUpperCase();
        if (
          (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') &&
          is_element_disabled(current)
        ) {
          return current;
        }
      }
      current = current.parentNode || current.host || null;
    }
    return null;
  }

  function is_element_focusable(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (is_element_disabled(el) || is_element_inert(el)) return false;

    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' && el.type === 'hidden') return false;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return true;
    if ((tag === 'A' || tag === 'AREA') && el.hasAttribute('href')) return true;
    if (tag === 'SUMMARY') return true;
    if (el.hasAttribute('tabindex')) {
      const parsed = Number.parseInt(el.getAttribute('tabindex'), 10);
      return Number.isFinite(parsed);
    }
    if (el.isContentEditable) return true;
    return false;
  }

  function find_focusable_ancestor(element) {
    let current = element;
    while (current) {
      if (current.nodeType === 1 && is_element_focusable(current)) {
        return current;
      }
      current = current.parentNode || current.host || null;
    }
    return null;
  }

  function find_closest_interactive(element) {
    let current = element;
    while (current) {
      if (current.nodeType === 1) {
        const tag = (current.tagName || '').toUpperCase();
        if (
          tag === 'A' ||
          tag === 'AREA' ||
          tag === 'BUTTON' ||
          tag === 'INPUT' ||
          tag === 'SUMMARY' ||
          tag === 'LABEL'
        ) {
          return current;
        }
      }
      current = current.parentNode || current.host || null;
    }
    return null;
  }

  function can_scroll_on_axis(el, win, delta_x_px, delta_y_px) {
    const style = win.getComputedStyle(el);
    const can_y =
      delta_y_px !== 0 &&
      (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') &&
      el.scrollHeight > el.clientHeight &&
      ((delta_y_px > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) ||
        (delta_y_px < 0 && el.scrollTop > 0));

    const can_x =
      delta_x_px !== 0 &&
      (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay') &&
      el.scrollWidth > el.clientWidth &&
      ((delta_x_px > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) ||
        (delta_x_px < 0 && el.scrollLeft > 0));

    return can_x || can_y;
  }

  function apply_native_wheel_scroll(target, doc, win, evt) {
    let px_x = evt.deltaX || 0;
    let px_y = evt.deltaY || 0;
    if (evt.deltaMode === 1) {
      px_x *= 16;
      px_y *= 16;
    } else if (evt.deltaMode === 2) {
      px_x *= win.innerWidth || 800;
      px_y *= win.innerHeight || 600;
    }

    if (px_x === 0 && px_y === 0) return;

    let current = target;
    while (current) {
      if (current.nodeType === 1 && current !== doc.documentElement && current !== doc.body) {
        if (can_scroll_on_axis(current, win, px_x, px_y)) {
          current.scrollBy({ left: px_x, top: px_y, behavior: 'instant' });
          return;
        }
      }
      current = current.parentNode || current.host || null;
    }

    const root_scroller = doc.scrollingElement || doc.documentElement || doc.body;
    if (root_scroller && typeof root_scroller.scrollBy === 'function') {
      root_scroller.scrollBy({ left: px_x, top: px_y, behavior: 'instant' });
    } else {
      win.scrollBy(px_x, px_y);
    }
  }

  // ============================================================================
  // 4. Isolated Overlay UI & Rendered Playback Cursor (Trusted Types Safe)
  // ============================================================================

  const OVERLAY_CSS = `
    * {
      box-sizing: border-box !important;
      pointer-events: none !important;
      user-select: none !important;
    }
    .layer {
      position: fixed;
      inset: 0;
      overflow: hidden;
    }
    .cursor {
      position: fixed;
      top: 0;
      left: 0;
      width: 28px;
      height: 28px;
      margin: 0;
      transform: translate3d(-100px, -100px, 0);
      opacity: 0;
      will-change: transform, opacity;
      filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.45));
      transition: opacity 80ms linear;
    }
    .cursor.visible {
      opacity: 1;
    }
    .cursor.pressed svg {
      transform: scale(0.88);
      transform-origin: 2px 2px;
    }
    .cursor-dot {
      position: absolute;
      top: -3px;
      left: -3px;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: rgba(56, 189, 248, 0.9);
      opacity: 0;
      transform: scale(0.6);
      transition: opacity 60ms linear, transform 60ms linear;
    }
    .cursor.pressed .cursor-dot {
      opacity: 1;
      transform: scale(1);
    }
    .ripple {
      position: fixed;
      top: 0;
      left: 0;
      width: 26px;
      height: 26px;
      margin-left: -13px;
      margin-top: -13px;
      border-radius: 50%;
      border: 2.5px solid #38bdf8;
      background: rgba(56, 189, 248, 0.18);
      animation: vm-macro-ripple 380ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .ripple.right {
      border-color: #f59e0b;
      background: rgba(245, 158, 11, 0.2);
    }
    .ripple.middle {
      border-color: #a855f7;
      background: rgba(168, 85, 247, 0.2);
    }
    .ripple.wheel {
      border-color: #22c55e;
      background: rgba(34, 197, 94, 0.14);
      width: 20px;
      height: 20px;
      margin-left: -10px;
      margin-top: -10px;
    }
    @keyframes vm-macro-ripple {
      0% {
        transform: scale(0.35);
        opacity: 0.95;
      }
      100% {
        transform: scale(1.85);
        opacity: 0;
      }
    }
    .badge {
      position: fixed;
      top: 14px;
      right: 14px;
      display: none;
      align-items: center;
      gap: 8px;
      padding: 7px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.88);
      color: #f8fafc;
      font: 600 12px/1.2 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      letter-spacing: 0.01em;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
      border: 1px solid rgba(255, 255, 255, 0.14);
      backdrop-filter: blur(6px);
    }
    .badge.active {
      display: inline-flex;
    }
    .badge-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #ef4444;
    }
    .badge.rec .badge-dot {
      background: #ef4444;
      animation: vm-macro-pulse 1s ease-in-out infinite;
    }
    .badge.play .badge-dot {
      background: #38bdf8;
    }
    @keyframes vm-macro-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }
    .toast {
      position: fixed;
      bottom: 18px;
      right: 18px;
      padding: 8px 13px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.9);
      color: #f8fafc;
      font: 500 12px/1.3 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.32);
      opacity: 0;
      transform: translateY(6px);
      transition: opacity 150ms ease, transform 150ms ease;
    }
    .toast.visible {
      opacity: 1;
      transform: translateY(0);
    }
  `;

  const ui = {
    host: null,
    shadow: null,
    cursor: null,
    ripple_layer: null,
    badge: null,
    badge_text: null,
    toast: null,
    toast_timer_id: 0,
  };

  function ensure_overlay() {
    const root_target = document.documentElement || document.body;
    if (!root_target) return false;

    if (ui.host && ui.host.isConnected) {
      return true;
    }

    const host = document.createElement('div');
    host.id = '__vm_mouse_macro_overlay__';
    host.setAttribute(
      'style',
      [
        'position: fixed !important',
        'inset: 0 !important',
        'width: 100vw !important',
        'height: 100vh !important',
        'pointer-events: none !important',
        'z-index: 2147483647 !important',
        'margin: 0 !important',
        'padding: 0 !important',
        'border: 0 !important',
        'background: transparent !important',
        'overflow: visible !important',
      ].join('; ')
    );

    const shadow = ORIG_TOP_ATTACH_SHADOW
      ? ORIG_TOP_ATTACH_SHADOW.call(host, { mode: 'closed' })
      : host.attachShadow({ mode: 'closed' });

    // Construct DOM nodes directly without innerHTML so Trusted Types CSP cannot block overlay creation.
    const style_el = document.createElement('style');
    style_el.textContent = OVERLAY_CSS;

    const layer = document.createElement('div');
    layer.className = 'layer';

    const ripple_layer = document.createElement('div');
    ripple_layer.className = 'ripple-layer';

    const cursor = document.createElement('div');
    cursor.className = 'cursor';

    const cursor_dot = document.createElement('div');
    cursor_dot.className = 'cursor-dot';

    const svg_ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svg_ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');

    const path = document.createElementNS(svg_ns, 'path');
    path.setAttribute('d', 'M2.5 1.8 L2.5 19.6 L7.3 15.1 L10.7 21.8 L13.4 20.5 L10.0 13.8 L16.8 13.6 Z');
    path.setAttribute('fill', '#ffffff');
    path.setAttribute('stroke', '#0f172a');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linejoin', 'round');

    svg.appendChild(path);
    cursor.append(cursor_dot, svg);

    const badge = document.createElement('div');
    badge.className = 'badge';
    const badge_dot = document.createElement('span');
    badge_dot.className = 'badge-dot';
    const badge_text = document.createElement('span');
    badge_text.className = 'badge-text';
    badge.append(badge_dot, badge_text);

    const toast = document.createElement('div');
    toast.className = 'toast';

    layer.append(ripple_layer, cursor, badge, toast);
    shadow.append(style_el, layer);
    root_target.appendChild(host);

    ui.host = host;
    ui.shadow = shadow;
    ui.cursor = cursor;
    ui.ripple_layer = ripple_layer;
    ui.badge = badge;
    ui.badge_text = badge_text;
    ui.toast = toast;

    assert(ui.cursor && ui.badge && ui.toast, 'Overlay elements must be initialized');
    return true;
  }

  function render_cursor(x_px, y_px, is_visible, is_pressed) {
    if (!ensure_overlay()) return;
    ui.cursor.classList.toggle('visible', Boolean(is_visible));
    ui.cursor.classList.toggle('pressed', Boolean(is_pressed));
    if (is_visible) {
      ui.cursor.style.transform = `translate3d(${x_px}px, ${y_px}px, 0)`;
    }
  }

  function show_action_ripple(x_px, y_px, kind) {
    if (!ensure_overlay()) return;
    const ripple = document.createElement('div');
    ripple.className = `ripple ${kind || ''}`.trim();
    ripple.style.left = `${x_px}px`;
    ripple.style.top = `${y_px}px`;
    ui.ripple_layer.appendChild(ripple);
    ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
    setTimeout(() => {
      if (ripple.isConnected) ripple.remove();
    }, RIPPLE_CLEANUP_MS);
  }

  function set_status_badge(mode, text) {
    if (!ensure_overlay()) return;
    ui.badge.classList.remove('active', 'rec', 'play');
    if (mode === 'rec' || mode === 'play') {
      ui.badge.classList.add('active', mode);
      ui.badge_text.textContent = text;
    }
  }

  function show_toast(text) {
    if (!ensure_overlay()) return;
    clearTimeout(ui.toast_timer_id);
    ui.toast.textContent = text;
    ui.toast.classList.add('visible');
    ui.toast_timer_id = setTimeout(() => {
      if (ui.toast) ui.toast.classList.remove('visible');
    }, TOAST_DURATION_MS);
  }

  // ============================================================================
  // 5. Synthetic Event, Pointer-Capture & Native Control Engine
  // ============================================================================

  const playback_state = {
    active: false,
    loop: false,
    generation: 0,
    active_buttons_mask: 0,
    last_hovered_element: null,
    captured_element: null,
    last_down_target: null,
    last_up_target: null,
    last_viewport_x_px: NaN,
    last_viewport_y_px: NaN,
    patched_capture_windows: new Map(),
  };

  function dispatch_pointer_capture_event(el, type) {
    if (!el || !el.isConnected) return;
    const doc = el.ownerDocument;
    const win = (doc && doc.defaultView) || PAGE_WINDOW;
    const PointerCtor = win.PointerEvent || PAGE_WINDOW.PointerEvent || PointerEvent;
    const evt = new PointerCtor(type, {
      bubbles: true,
      cancelable: false,
      composed: true,
      view: win,
      pointerId: SYNTHETIC_POINTER_ID,
      pointerType: 'mouse',
      isPrimary: true,
    });
    el.dispatchEvent(evt);
  }

  function acquire_capture_shim(win) {
    if (!win || !win.Element || !win.Element.prototype) return;
    if (playback_state.patched_capture_windows.has(win)) return;

    const proto = win.Element.prototype;
    const orig_set = proto.setPointerCapture;
    const orig_release = proto.releasePointerCapture;
    const orig_has = proto.hasPointerCapture;

    try {
      proto.setPointerCapture = function patched_set_pointer_capture(pointer_id) {
        if (pointer_id === SYNTHETIC_POINTER_ID) {
          if (!this.isConnected) {
            throw new win.DOMException('Element is not connected.', 'InvalidStateError');
          }
          if (playback_state.active_buttons_mask === 0) {
            throw new win.DOMException('No active buttons for pointer capture.', 'InvalidStateError');
          }
          if (
            playback_state.captured_element &&
            playback_state.captured_element !== this &&
            playback_state.captured_element.isConnected
          ) {
            dispatch_pointer_capture_event(playback_state.captured_element, 'lostpointercapture');
          }
          playback_state.captured_element = this;
          dispatch_pointer_capture_event(this, 'gotpointercapture');
          return;
        }
        return orig_set.call(this, pointer_id);
      };

      proto.releasePointerCapture = function patched_release_pointer_capture(pointer_id) {
        if (pointer_id === SYNTHETIC_POINTER_ID) {
          if (playback_state.captured_element === this) {
            playback_state.captured_element = null;
            dispatch_pointer_capture_event(this, 'lostpointercapture');
          }
          return;
        }
        return orig_release.call(this, pointer_id);
      };

      proto.hasPointerCapture = function patched_has_pointer_capture(pointer_id) {
        if (pointer_id === SYNTHETIC_POINTER_ID) {
          return playback_state.captured_element === this;
        }
        return orig_has.call(this, pointer_id);
      };

      playback_state.patched_capture_windows.set(win, { orig_set, orig_release, orig_has });
    } catch {
      // Ignore if Element.prototype is non-writable/frozen on a hardened site.
    }
  }

  function release_all_capture_shims() {
    if (playback_state.captured_element && playback_state.captured_element.isConnected) {
      dispatch_pointer_capture_event(playback_state.captured_element, 'lostpointercapture');
    }
    playback_state.captured_element = null;

    for (const [win, orig] of playback_state.patched_capture_windows.entries()) {
      try {
        win.Element.prototype.setPointerCapture = orig.orig_set;
        win.Element.prototype.releasePointerCapture = orig.orig_release;
        win.Element.prototype.hasPointerCapture = orig.orig_has;
      } catch {
        // Ignore cleanup failure on detached iframes.
      }
    }
    playback_state.patched_capture_windows.clear();
  }

  function release_playback_resources() {
    playback_state.active_buttons_mask = 0;
    playback_state.last_hovered_element = null;
    playback_state.last_down_target = null;
    playback_state.last_up_target = null;
    playback_state.last_viewport_x_px = NaN;
    playback_state.last_viewport_y_px = NaN;
    release_all_capture_shims();
    render_cursor(-100, -100, false, false);
    set_status_badge('off', '');
  }

  function build_mouse_event_init(win, doc, local_x_px, local_y_px, evt, opts) {
    const related =
      opts.relatedTarget && opts.relatedTarget.isConnected && opts.relatedTarget.ownerDocument === doc
        ? opts.relatedTarget
        : null;
    const movement_x_px = opts.movementX !== undefined ? opts.movementX : 0;
    const movement_y_px = opts.movementY !== undefined ? opts.movementY : 0;

    return {
      bubbles: opts.bubbles !== undefined ? opts.bubbles : true,
      cancelable: opts.cancelable !== undefined ? opts.cancelable : true,
      composed: opts.composed !== undefined ? opts.composed : true,
      view: win,
      detail: opts.detail !== undefined ? opts.detail : evt.detail || 0,
      screenX: Math.round((win.screenX || 0) + local_x_px),
      screenY: Math.round((win.screenY || 0) + local_y_px),
      clientX: local_x_px,
      clientY: local_y_px,
      movementX: Math.round(movement_x_px),
      movementY: Math.round(movement_y_px),
      ctrlKey: Boolean(evt.ctrl),
      shiftKey: Boolean(evt.shift),
      altKey: Boolean(evt.alt),
      metaKey: Boolean(evt.meta),
      button: opts.button !== undefined ? opts.button : evt.button || 0,
      buttons: opts.buttons !== undefined ? opts.buttons : playback_state.active_buttons_mask,
      relatedTarget: related,
    };
  }

  function dispatch_pointer_event(target, win, doc, type, local_x_px, local_y_px, evt, opts = {}) {
    if (!target || !target.isConnected) return null;
    const safe_win = win && win.MouseEvent ? win : PAGE_WINDOW;
    const PointerCtor = safe_win.PointerEvent || safe_win.MouseEvent;
    const init = build_mouse_event_init(safe_win, doc, local_x_px, local_y_px, evt, opts);

    if (safe_win.PointerEvent) {
      init.pointerId = SYNTHETIC_POINTER_ID;
      init.pointerType = 'mouse';
      init.isPrimary = true;
      init.width = 1;
      init.height = 1;
      init.pressure = opts.pressure !== undefined ? opts.pressure : 0;
    }

    const dom_event = new PointerCtor(type, init);
    target.dispatchEvent(dom_event);
    return dom_event;
  }

  function dispatch_mouse_event(target, win, doc, type, local_x_px, local_y_px, evt, opts = {}) {
    if (!target || !target.isConnected) return null;
    const safe_win = win && win.MouseEvent ? win : PAGE_WINDOW;
    const MouseCtor = safe_win.MouseEvent;
    const init = build_mouse_event_init(safe_win, doc, local_x_px, local_y_px, evt, opts);
    const dom_event = new MouseCtor(type, init);
    target.dispatchEvent(dom_event);
    return dom_event;
  }

  function sync_hover_state(target, win, doc, local_x_px, local_y_px, evt) {
    const prev = playback_state.last_hovered_element;
    if (prev === target) return;

    const prev_chain = prev && prev.isConnected ? get_ancestor_chain(prev) : [];
    const next_chain = target && target.isConnected ? get_ancestor_chain(target) : [];
    const next_set = new Set(next_chain);
    const prev_set = new Set(prev_chain);

    if (prev && prev.isConnected) {
      const prev_doc = prev.ownerDocument || doc;
      const prev_win = prev_doc.defaultView || win;
      dispatch_pointer_event(prev, prev_win, prev_doc, 'pointerout', local_x_px, local_y_px, evt, {
        button: -1,
        relatedTarget: target,
      });
      dispatch_mouse_event(prev, prev_win, prev_doc, 'mouseout', local_x_px, local_y_px, evt, {
        button: 0,
        relatedTarget: target,
      });

      for (let i = 0; i < prev_chain.length; i += 1) {
        const el = prev_chain[i];
        if (next_set.has(el)) break;
        const el_doc = el.ownerDocument || prev_doc;
        const el_win = el_doc.defaultView || prev_win;
        dispatch_pointer_event(el, el_win, el_doc, 'pointerleave', local_x_px, local_y_px, evt, {
          bubbles: false,
          cancelable: false,
          composed: false,
          button: -1,
          relatedTarget: target,
        });
        dispatch_mouse_event(el, el_win, el_doc, 'mouseleave', local_x_px, local_y_px, evt, {
          bubbles: false,
          cancelable: false,
          composed: false,
          button: 0,
          relatedTarget: target,
        });
      }
    }

    if (target && target.isConnected) {
      dispatch_pointer_event(target, win, doc, 'pointerover', local_x_px, local_y_px, evt, {
        button: -1,
        relatedTarget: prev,
      });
      dispatch_mouse_event(target, win, doc, 'mouseover', local_x_px, local_y_px, evt, {
        button: 0,
        relatedTarget: prev,
      });

      const enter_targets = [];
      for (let i = 0; i < next_chain.length; i += 1) {
        const el = next_chain[i];
        if (prev_set.has(el)) break;
        enter_targets.push(el);
      }

      // Enter events fire top-down from LCA child down to target.
      for (let i = enter_targets.length - 1; i >= 0; i -= 1) {
        const el = enter_targets[i];
        const el_doc = el.ownerDocument || doc;
        const el_win = el_doc.defaultView || win;
        dispatch_pointer_event(el, el_win, el_doc, 'pointerenter', local_x_px, local_y_px, evt, {
          bubbles: false,
          cancelable: false,
          composed: false,
          button: -1,
          relatedTarget: prev,
        });
        dispatch_mouse_event(el, el_win, el_doc, 'mouseenter', local_x_px, local_y_px, evt, {
          bubbles: false,
          cancelable: false,
          composed: false,
          button: 0,
          relatedTarget: prev,
        });
      }
    }

    playback_state.last_hovered_element = target;
  }

  function apply_click_focus(target, doc) {
    const focus_target = find_focusable_ancestor(target);
    if (focus_target) {
      if (doc.activeElement !== focus_target && typeof focus_target.focus === 'function') {
        focus_target.focus({ preventScroll: true });
      }
      return;
    }

    const active = doc.activeElement;
    if (
      active &&
      active !== doc.body &&
      active !== doc.documentElement &&
      typeof active.blur === 'function'
    ) {
      active.blur();
    }
  }

  function set_native_input_checked(win, input_el, is_checked) {
    // Use the native prototype setter so frameworks tracking instance setters (e.g. React) detect the change on click.
    try {
      const ctor = win.HTMLInputElement || HTMLInputElement;
      const desc = Object.getOwnPropertyDescriptor(ctor.prototype, 'checked');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(input_el, Boolean(is_checked));
        return;
      }
    } catch {
      // Fallback to direct assignment below.
    }
    input_el.checked = Boolean(is_checked);
  }

  function find_checked_radio_in_group(doc, radio_el) {
    if (!radio_el.name) return null;
    const scope = radio_el.form || doc;
    if (!scope || typeof scope.querySelectorAll !== 'function') return null;

    const radios = scope.querySelectorAll('input[type="radio"]');
    for (let i = 0; i < radios.length; i += 1) {
      const candidate = radios[i];
      if (candidate !== radio_el && candidate.name === radio_el.name && candidate.checked) {
        return candidate;
      }
    }
    return null;
  }

  function begin_checkable_pre_click(interactive_el, win, doc) {
    if (!interactive_el || is_element_disabled(interactive_el) || is_element_inert(interactive_el)) {
      return null;
    }
    const tag = (interactive_el.tagName || '').toUpperCase();
    if (tag !== 'INPUT') return null;
    if (interactive_el.type !== 'checkbox' && interactive_el.type !== 'radio') return null;

    const prev_checked = Boolean(interactive_el.checked);
    const prev_radio =
      interactive_el.type === 'radio' ? find_checked_radio_in_group(doc, interactive_el) : null;
    const next_checked = interactive_el.type === 'checkbox' ? !prev_checked : true;

    set_native_input_checked(win, interactive_el, next_checked);
    return {
      input_el: interactive_el,
      prev_checked,
      prev_radio,
    };
  }

  function finish_checkable_post_click(pre_click_state, win, is_prevented) {
    if (!pre_click_state || !pre_click_state.input_el.isConnected) return;
    const { input_el, prev_checked, prev_radio } = pre_click_state;

    if (is_prevented) {
      set_native_input_checked(win, input_el, prev_checked);
      if (prev_radio && prev_radio.isConnected) {
        set_native_input_checked(win, prev_radio, true);
      }
      return;
    }

    if (input_el.type === 'checkbox' || !prev_checked) {
      input_el.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
      input_el.dispatchEvent(new win.Event('change', { bubbles: true }));
    }
  }

  function resolve_anchor_href(anchor_el) {
    const raw_attr = (anchor_el.getAttribute('href') || '').trim();
    if (!raw_attr || raw_attr === '#' || /^javascript:/i.test(raw_attr)) {
      return '';
    }
    if (typeof anchor_el.href === 'string') {
      return anchor_el.href;
    }
    if (anchor_el.href && typeof anchor_el.href.baseVal === 'string') {
      return anchor_el.href.baseVal;
    }
    return raw_attr;
  }

  function activate_label_control(ctrl, win, doc, client_x_px, client_y_px, evt) {
    if (!ctrl || !ctrl.isConnected || is_element_disabled(ctrl) || is_element_inert(ctrl)) return;
    if (is_element_focusable(ctrl) && typeof ctrl.focus === 'function') {
      ctrl.focus({ preventScroll: true });
    }

    const pre_click = begin_checkable_pre_click(ctrl, win, doc);
    const ctrl_click_evt = dispatch_pointer_event(ctrl, win, doc, 'click', client_x_px, client_y_px, evt, {
      button: 0,
      buttons: 0,
      detail: 1,
      pressure: 0,
    });
    const is_prevented = Boolean(ctrl_click_evt && ctrl_click_evt.defaultPrevented);
    if (pre_click) {
      finish_checkable_post_click(pre_click, win, is_prevented);
    }
  }

  function apply_click_default_action(hit_target, win, doc, client_x_px, client_y_px, evt, before_href) {
    const el = find_closest_interactive(hit_target);
    if (!el || is_element_disabled(el) || is_element_inert(el)) return;

    const tag = (el.tagName || '').toUpperCase();

    if (tag === 'LABEL') {
      const ctrl = el.control;
      if (ctrl && !ctrl.contains(hit_target)) {
        activate_label_control(ctrl, win, doc, client_x_px, client_y_px, evt);
      }
      return;
    }

    if (tag === 'INPUT') {
      if ((el.type === 'submit' || el.type === 'image') && el.form) {
        if (typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit(el);
        }
        return;
      }
      if (el.type === 'reset' && el.form) {
        el.form.reset();
        return;
      }
    }

    if (tag === 'BUTTON' && el.form) {
      if (el.type === 'submit') {
        if (typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit(el);
        }
        return;
      }
      if (el.type === 'reset') {
        el.form.reset();
        return;
      }
    }

    if (tag === 'SUMMARY') {
      const parent = el.parentNode;
      if (parent && (parent.tagName || '').toUpperCase() === 'DETAILS') {
        parent.open = !parent.open;
      }
      return;
    }

    if ((tag === 'A' || tag === 'AREA') && el.hasAttribute('href') && !el.hasAttribute('download')) {
      const resolved_href = resolve_anchor_href(el);
      if (!resolved_href) return;

      if (win.location.href === before_href) {
        const target_attr = typeof el.target === 'string' ? el.target : '';
        if (target_attr === '_blank' || evt.ctrl || evt.meta) {
          win.open(resolved_href, '_blank');
        } else if (!evt.shift) {
          win.location.assign(resolved_href);
        }
      }
    }
  }

  function resolve_click_target(hit_target, down_target, up_target) {
    const lca = find_lowest_common_ancestor(down_target, up_target);
    if (lca) return lca;
    if (up_target && up_target.isConnected) return up_target;
    return hit_target;
  }

  function replay_mouse_event(evt) {
    assert(is_valid_macro_event(evt), 'Replay received invalid macro event');

    const resolved = resolve_target_at_point(evt.x, evt.y);
    const { element: hit_target, doc, win, client_x_px, client_y_px } = resolved;
    acquire_capture_shim(win);

    const delta_x_px = Number.isFinite(playback_state.last_viewport_x_px)
      ? evt.x - playback_state.last_viewport_x_px
      : 0;
    const delta_y_px = Number.isFinite(playback_state.last_viewport_y_px)
      ? evt.y - playback_state.last_viewport_y_px
      : 0;
    playback_state.last_viewport_x_px = evt.x;
    playback_state.last_viewport_y_px = evt.y;

    if (evt.type === 'move') {
      playback_state.active_buttons_mask = evt.buttons || 0;
      const pointer_target =
        playback_state.captured_element && playback_state.captured_element.isConnected
          ? playback_state.captured_element
          : hit_target;

      if (!playback_state.captured_element) {
        sync_hover_state(hit_target, win, doc, client_x_px, client_y_px, evt);
      }

      const p_doc = pointer_target.ownerDocument || doc;
      const p_win = p_doc.defaultView || win;
      const pressure = playback_state.active_buttons_mask !== 0 ? 0.5 : 0;

      dispatch_pointer_event(pointer_target, p_win, p_doc, 'pointermove', client_x_px, client_y_px, evt, {
        button: -1,
        buttons: playback_state.active_buttons_mask,
        pressure,
        movementX: delta_x_px,
        movementY: delta_y_px,
      });
      dispatch_mouse_event(hit_target, win, doc, 'mousemove', client_x_px, client_y_px, evt, {
        button: 0,
        buttons: playback_state.active_buttons_mask,
        movementX: delta_x_px,
        movementY: delta_y_px,
      });
      render_cursor(evt.x, evt.y, true, playback_state.active_buttons_mask !== 0);
      return;
    }

    if (evt.type === 'down') {
      sync_hover_state(hit_target, win, doc, client_x_px, client_y_px, evt);
      const button_idx = evt.button !== undefined ? evt.button : 0;
      const forced_mask = button_index_to_mask(button_idx);
      playback_state.active_buttons_mask = (evt.buttons !== undefined ? evt.buttons : 0) | forced_mask;
      playback_state.last_down_target = hit_target;
      playback_state.last_up_target = null;

      render_cursor(evt.x, evt.y, true, true);
      const ripple_kind = button_idx === 2 ? 'right' : button_idx === 1 ? 'middle' : '';
      show_action_ripple(evt.x, evt.y, ripple_kind);

      dispatch_pointer_event(hit_target, win, doc, 'pointerdown', client_x_px, client_y_px, evt, {
        button: button_idx,
        buttons: playback_state.active_buttons_mask,
        detail: evt.detail || 1,
        pressure: 0.5,
      });
      const mouse_down_evt = dispatch_mouse_event(hit_target, win, doc, 'mousedown', client_x_px, client_y_px, evt, {
        button: button_idx,
        buttons: playback_state.active_buttons_mask,
        detail: evt.detail || 1,
      });

      if (mouse_down_evt && !mouse_down_evt.defaultPrevented && !is_element_inert(hit_target)) {
        apply_click_focus(hit_target, doc);
      }
      return;
    }

    if (evt.type === 'up') {
      const pointer_target =
        playback_state.captured_element && playback_state.captured_element.isConnected
          ? playback_state.captured_element
          : hit_target;
      const p_doc = pointer_target.ownerDocument || doc;
      const p_win = p_doc.defaultView || win;
      const button_idx = evt.button !== undefined ? evt.button : 0;

      playback_state.last_up_target = hit_target;
      playback_state.active_buttons_mask = evt.buttons !== undefined ? evt.buttons : 0;
      render_cursor(evt.x, evt.y, true, playback_state.active_buttons_mask !== 0);

      dispatch_pointer_event(pointer_target, p_win, p_doc, 'pointerup', client_x_px, client_y_px, evt, {
        button: button_idx,
        buttons: playback_state.active_buttons_mask,
        detail: evt.detail || 1,
        pressure: 0,
      });

      if (playback_state.captured_element && playback_state.active_buttons_mask === 0) {
        const prev_cap = playback_state.captured_element;
        playback_state.captured_element = null;
        dispatch_pointer_capture_event(prev_cap, 'lostpointercapture');
      }

      dispatch_mouse_event(hit_target, win, doc, 'mouseup', client_x_px, client_y_px, evt, {
        button: button_idx,
        buttons: playback_state.active_buttons_mask,
        detail: evt.detail || 1,
      });
      return;
    }

    if (evt.type === 'click' || evt.type === 'auxclick' || evt.type === 'contextmenu') {
      const target =
        evt.type === 'click'
          ? resolve_click_target(hit_target, playback_state.last_down_target, playback_state.last_up_target)
          : hit_target;

      if (evt.type === 'click') {
        playback_state.last_down_target = null;
        playback_state.last_up_target = null;
      }

      render_cursor(evt.x, evt.y, true, playback_state.active_buttons_mask !== 0);
      if (is_element_inert(target) || find_disabled_form_control_ancestor(target)) {
        return;
      }

      const target_doc = target.ownerDocument || doc;
      const target_win = target_doc.defaultView || win;
      const before_href = target_win.location.href;
      const button_idx = evt.button || 0;
      const is_left_click = evt.type === 'click' && button_idx === 0;

      const interactive_el = is_left_click ? find_closest_interactive(target) : null;
      const pre_click_checkable = is_left_click
        ? begin_checkable_pre_click(interactive_el, target_win, target_doc)
        : null;

      // W3C Pointer Events Level 3 defines click/auxclick/contextmenu as PointerEvent (inherits MouseEvent).
      const dom_event = dispatch_pointer_event(target, target_win, target_doc, evt.type, client_x_px, client_y_px, evt, {
        button: button_idx,
        buttons: evt.buttons !== undefined ? evt.buttons : 0,
        detail: evt.detail !== undefined ? evt.detail : 1,
        pressure: 0,
      });

      const is_prevented = Boolean(dom_event && dom_event.defaultPrevented);
      if (pre_click_checkable) {
        finish_checkable_post_click(pre_click_checkable, target_win, is_prevented);
      } else if (is_left_click && dom_event && !is_prevented) {
        apply_click_default_action(target, target_win, target_doc, client_x_px, client_y_px, evt, before_href);
      }
      return;
    }

    if (evt.type === 'dblclick') {
      render_cursor(evt.x, evt.y, true, playback_state.active_buttons_mask !== 0);
      if (is_element_inert(hit_target) || find_disabled_form_control_ancestor(hit_target)) {
        return;
      }
      dispatch_mouse_event(hit_target, win, doc, 'dblclick', client_x_px, client_y_px, evt, {
        button: evt.button || 0,
        buttons: evt.buttons !== undefined ? evt.buttons : 0,
        detail: evt.detail !== undefined ? evt.detail : 2,
      });
      return;
    }

    if (evt.type === 'wheel') {
      render_cursor(evt.x, evt.y, true, playback_state.active_buttons_mask !== 0);
      show_action_ripple(evt.x, evt.y, 'wheel');
      const safe_win = win && win.WheelEvent ? win : PAGE_WINDOW;
      const wheel_init = build_mouse_event_init(safe_win, doc, client_x_px, client_y_px, evt, {
        button: 0,
        buttons: playback_state.active_buttons_mask,
      });
      wheel_init.deltaX = evt.deltaX || 0;
      wheel_init.deltaY = evt.deltaY || 0;
      wheel_init.deltaZ = evt.deltaZ || 0;
      wheel_init.deltaMode = evt.deltaMode || 0;

      const wheel_evt = new safe_win.WheelEvent('wheel', wheel_init);
      hit_target.dispatchEvent(wheel_evt);

      if (!wheel_evt.defaultPrevented) {
        apply_native_wheel_scroll(hit_target, doc, win, evt);
      }
      return;
    }

    assert(false, `Unknown recorded event type: ${evt.type}`);
  }

  // ============================================================================
  // 6. Recorder (Early Document-Start Capture & Dynamic Iframe Discovery)
  // ============================================================================

  const RECORDED_EVENT_TYPES = [
    'pointermove',
    'mousemove',
    'pointerdown',
    'mousedown',
    'pointerup',
    'mouseup',
    'pointercancel',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'wheel',
  ];

  const record_state = {
    active: false,
    start_ms: 0,
    last_move_ms: 0,
    last_event_ms: 0,
    last_x_px: NaN,
    last_y_px: NaN,
    last_buttons_mask: 0,
    pending_down_index: -1,
    pending_up_index: -1,
    events: [],
    attached_windows: new WeakSet(),
    mutation_observer: null,
  };

  function extract_modifiers(e) {
    return {
      ctrl: e.ctrlKey ? 1 : 0,
      shift: e.shiftKey ? 1 : 0,
      alt: e.altKey ? 1 : 0,
      meta: e.metaKey ? 1 : 0,
    };
  }

  function push_move_if_changed(x_px, y_px, t_ms, buttons_mask, modifiers) {
    if (x_px === record_state.last_x_px && y_px === record_state.last_y_px) return;
    record_state.last_move_ms = t_ms;
    record_state.last_x_px = x_px;
    record_state.last_y_px = y_px;
    record_state.events.push({
      type: 'move',
      t: t_ms,
      x: x_px,
      y: y_px,
      buttons: buttons_mask,
      ...modifiers,
    });
  }

  function try_patch_pending_mouse_detail(pending_idx, expected_type, e, t_ms) {
    if (pending_idx < 0 || pending_idx >= record_state.events.length) return false;
    const prev = record_state.events[pending_idx];
    if (!prev || prev.type !== expected_type) return false;
    if (prev.button !== e.button) return false;
    if (t_ms - prev.t > COMPAT_MOUSE_DEDUP_WINDOW_MS) return false;

    prev.detail = e.detail || 1;
    prev.buttons = prev.buttons | (e.buttons || 0);
    return true;
  }

  function handle_recorded_mouse_event(e) {
    if (!record_state.active || !e.isTrusted) return;
    if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;

    // Ignore non-pointer keyboard activations (Enter/Space on focused buttons) that report (0, 0).
    if (
      e.type === 'click' &&
      e.detail === 0 &&
      e.clientX === 0 &&
      e.clientY === 0 &&
      'pointerType' in e &&
      e.pointerType === ''
    ) {
      return;
    }

    const source_win = e.view || PAGE_WINDOW;
    const { x_px, y_px } = translate_client_to_top_px(e.clientX, e.clientY, source_win);
    const raw_t_ms = Math.round((now_ms() - record_state.start_ms) * 100) / 100;
    const t_ms = Math.max(record_state.last_event_ms, raw_t_ms);
    record_state.last_event_ms = t_ms;
    const modifiers = extract_modifiers(e);

    if (e.type === 'pointermove') {
      if (!e.isPrimary || e.pointerType === 'mouse') return;
    }

    if (e.type === 'mousemove' || e.type === 'pointermove') {
      const buttons_mask = e.buttons || 0;
      const min_ms = buttons_mask !== 0 ? MOVE_SAMPLE_DRAG_MS : MOVE_SAMPLE_HOVER_MS;
      const dist_px = Math.hypot(x_px - record_state.last_x_px, y_px - record_state.last_y_px);
      if (t_ms - record_state.last_move_ms < min_ms && dist_px < MOVE_MIN_DIST_PX) {
        return;
      }
      record_state.last_move_ms = t_ms;
      record_state.last_x_px = x_px;
      record_state.last_y_px = y_px;
      record_state.last_buttons_mask = buttons_mask;
      record_state.events.push({
        type: 'move',
        t: t_ms,
        x: x_px,
        y: y_px,
        buttons: buttons_mask,
        ...modifiers,
      });
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    if (e.type === 'pointerdown') {
      if (!e.isPrimary) return;
      const btn_mask = button_index_to_mask(e.button);
      const pre_buttons_mask = (e.buttons || 0) & ~btn_mask;
      push_move_if_changed(x_px, y_px, t_ms, pre_buttons_mask, modifiers);

      const down_buttons_mask = (e.buttons || 0) | btn_mask;
      record_state.last_buttons_mask = down_buttons_mask;
      record_state.events.push({
        type: 'down',
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button,
        buttons: down_buttons_mask,
        detail: e.detail || 1,
        ...modifiers,
      });
      record_state.pending_down_index = record_state.events.length - 1;
      record_state.pending_up_index = -1;
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    if (e.type === 'mousedown') {
      if (try_patch_pending_mouse_detail(record_state.pending_down_index, 'down', e, t_ms)) {
        record_state.pending_down_index = -1;
        return;
      }
      record_state.pending_down_index = -1;

      const btn_mask = button_index_to_mask(e.button);
      const pre_buttons_mask = (e.buttons || 0) & ~btn_mask;
      push_move_if_changed(x_px, y_px, t_ms, pre_buttons_mask, modifiers);

      const down_buttons_mask = (e.buttons || 0) | btn_mask;
      record_state.last_buttons_mask = down_buttons_mask;
      record_state.events.push({
        type: 'down',
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button,
        buttons: down_buttons_mask,
        detail: e.detail || 1,
        ...modifiers,
      });
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    if (e.type === 'pointerup') {
      if (!e.isPrimary) return;
      push_move_if_changed(x_px, y_px, t_ms, record_state.last_buttons_mask, modifiers);

      record_state.last_buttons_mask = e.buttons || 0;
      record_state.events.push({
        type: 'up',
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button,
        buttons: e.buttons || 0,
        detail: e.detail || 1,
        ...modifiers,
      });
      record_state.pending_down_index = -1;
      record_state.pending_up_index = record_state.events.length - 1;
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    if (e.type === 'mouseup') {
      if (try_patch_pending_mouse_detail(record_state.pending_up_index, 'up', e, t_ms)) {
        record_state.pending_up_index = -1;
        return;
      }
      record_state.pending_up_index = -1;
      record_state.pending_down_index = -1;

      push_move_if_changed(x_px, y_px, t_ms, record_state.last_buttons_mask, modifiers);
      record_state.last_buttons_mask = e.buttons || 0;
      record_state.events.push({
        type: 'up',
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button,
        buttons: e.buttons || 0,
        detail: e.detail || 1,
        ...modifiers,
      });
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    if (e.type === 'pointercancel') {
      if (!e.isPrimary || record_state.last_buttons_mask === 0) return;
      record_state.last_buttons_mask = 0;
      record_state.pending_down_index = -1;
      record_state.pending_up_index = -1;
      record_state.events.push({
        type: 'up',
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button || 0,
        buttons: 0,
        detail: 1,
        ...modifiers,
      });
      set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
      return;
    }

    // Ensure exact pointer coordinates precede click/wheel actions without mutating button state early.
    push_move_if_changed(x_px, y_px, t_ms, record_state.last_buttons_mask, modifiers);

    if (
      e.type === 'click' ||
      e.type === 'dblclick' ||
      e.type === 'auxclick' ||
      e.type === 'contextmenu'
    ) {
      record_state.events.push({
        type: e.type,
        t: t_ms,
        x: x_px,
        y: y_px,
        button: e.button,
        buttons: e.buttons,
        detail: e.detail || 1,
        ...modifiers,
      });
    } else if (e.type === 'wheel') {
      record_state.events.push({
        type: 'wheel',
        t: t_ms,
        x: x_px,
        y: y_px,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        deltaZ: e.deltaZ,
        deltaMode: e.deltaMode,
        ...modifiers,
      });
    }

    set_status_badge('rec', `REC (${record_state.events.length}) · Alt+R to stop`);
  }

  function collect_child_windows(doc) {
    const child_windows = [];
    if (!doc || !doc.documentElement) return child_windows;

    const root_queue = [doc];
    let visited_count = 0;

    while (root_queue.length > 0 && visited_count < WINDOW_SCAN_MAX) {
      const current_root = root_queue.pop();
      visited_count += 1;

      const frames = current_root.querySelectorAll('iframe, frame');
      for (let i = 0; i < frames.length; i += 1) {
        try {
          if (frames[i].contentWindow) {
            child_windows.push(frames[i].contentWindow);
          }
        } catch {
          // Cross-origin frame cannot be accessed.
        }
      }

      const elements = current_root.querySelectorAll('*');
      for (let i = 0; i < elements.length; i += 1) {
        const shadow = get_accessible_shadow_root(elements[i]);
        if (shadow) {
          root_queue.push(shadow);
        }
      }
    }

    return child_windows;
  }

  function handle_frame_load(e) {
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    const tag = (target.tagName || '').toUpperCase();
    if (tag !== 'IFRAME' && tag !== 'FRAME') return;

    try {
      if (target.contentWindow) {
        attach_window_listeners(target.contentWindow);
      }
    } catch {
      // Cross-origin frame cannot be accessed.
    }
  }

  function attach_window_listeners(root_win) {
    if (!root_win) return;

    const queue = [root_win];
    const seen = new Set();

    while (queue.length > 0 && seen.size < WINDOW_SCAN_MAX) {
      const win = queue.pop();
      if (!win || seen.has(win)) continue;
      seen.add(win);

      install_attach_shadow_hook(win);

      if (!record_state.attached_windows.has(win)) {
        record_state.attached_windows.add(win);
        try {
          for (let i = 0; i < RECORDED_EVENT_TYPES.length; i += 1) {
            win.addEventListener(RECORDED_EVENT_TYPES[i], handle_recorded_mouse_event, {
              capture: true,
              passive: true,
            });
          }
          win.addEventListener('load', handle_frame_load, { capture: true, passive: true });
        } catch {
          // Ignore detached or restricted windows.
        }
      }

      try {
        const child_windows = collect_child_windows(win.document);
        for (let i = 0; i < child_windows.length; i += 1) {
          if (!seen.has(child_windows[i])) {
            queue.push(child_windows[i]);
          }
        }
      } catch {
        // Ignore cross-origin or detached documents.
      }
    }
  }

  function acquire_recording_observer() {
    if (record_state.mutation_observer || typeof MutationObserver !== 'function') return;

    const observer = new MutationObserver((mutations) => {
      if (!record_state.active) return;
      for (let i = 0; i < mutations.length; i += 1) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j += 1) {
          const node = added[j];
          if (!node || node.nodeType !== 1) continue;
          const tag = (node.tagName || '').toUpperCase();
          if (tag === 'IFRAME' || tag === 'FRAME') {
            try {
              if (node.contentWindow) attach_window_listeners(node.contentWindow);
            } catch {
              // Cross-origin frame.
            }
          } else if (typeof node.querySelectorAll === 'function') {
            const nested_frames = node.querySelectorAll('iframe, frame');
            for (let k = 0; k < nested_frames.length; k += 1) {
              try {
                if (nested_frames[k].contentWindow) {
                  attach_window_listeners(nested_frames[k].contentWindow);
                }
              } catch {
                // Cross-origin frame.
              }
            }
          }
        }
      }
    });

    observer.observe(document, { childList: true, subtree: true });
    record_state.mutation_observer = observer;
  }

  function release_recording_observer() {
    if (!record_state.mutation_observer) return;
    record_state.mutation_observer.disconnect();
    record_state.mutation_observer = null;
  }

  function persist_recorded_events() {
    const count = record_state.events.length;
    if (count === 0) return 0;

    save_macro({
      version: 1,
      recordedAt: Date.now(),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      events: record_state.events,
    });
    return count;
  }

  function start_recording() {
    assert(!record_state.active, 'Recording is already active');
    if (playback_state.active) {
      stop_playback();
    }

    record_state.active = true;
    record_state.start_ms = now_ms();
    record_state.last_move_ms = -Infinity;
    record_state.last_event_ms = 0;
    record_state.last_x_px = NaN;
    record_state.last_y_px = NaN;
    record_state.last_buttons_mask = 0;
    record_state.pending_down_index = -1;
    record_state.pending_up_index = -1;
    record_state.events = [];

    attach_window_listeners(PAGE_WINDOW);
    acquire_recording_observer();
    set_status_badge('rec', 'REC (0) · Alt+R to stop');
    show_toast('Recording started — press Alt+R to stop');
  }

  function stop_recording() {
    assert(record_state.active, 'Recording is not active');
    record_state.active = false;
    release_recording_observer();
    set_status_badge('off', '');

    const count = persist_recorded_events();
    if (count === 0) {
      show_toast('Recording stopped (no mouse events captured)');
      return;
    }

    show_toast(`Saved ${count} mouse events — Alt+T once / Alt+Y loop`);
  }

  function handle_page_hide() {
    if (record_state.active) {
      persist_recorded_events();
    }
  }

  // ============================================================================
  // 7. Player
  // ============================================================================

  function wait_until(target_timestamp_ms, generation) {
    const remaining_ms = target_timestamp_ms - now_ms();
    if (remaining_ms <= 1) {
      return Promise.resolve(playback_state.active && playback_state.generation === generation);
    }

    return new Promise((resolve) => {
      const timer_id = setTimeout(() => {
        resolve(playback_state.active && playback_state.generation === generation);
      }, remaining_ms);

      const check_abort = () => {
        if (!playback_state.active || playback_state.generation !== generation) {
          clearTimeout(timer_id);
          resolve(false);
        } else if (now_ms() < target_timestamp_ms) {
          requestAnimationFrame(check_abort);
        }
      };

      if (remaining_ms > 50) {
        requestAnimationFrame(check_abort);
      }
    });
  }

  function stop_playback() {
    if (!playback_state.active) return;
    playback_state.active = false;
    playback_state.loop = false;
    playback_state.generation += 1;
    release_playback_resources();
  }

  function format_play_badge(loop_count, index, total) {
    if (playback_state.loop) {
      return `LOOP #${loop_count} (${index}/${total}) · Alt+Y / Esc to stop`;
    }
    return `PLAYING ${index}/${total} · Alt+T / Esc to stop`;
  }

  async function play_macro({ loop = false } = {}) {
    if (record_state.active) {
      show_toast('Press Alt+R to stop recording before playing');
      return;
    }

    if (playback_state.active) {
      if (loop && !playback_state.loop) {
        playback_state.loop = true;
        show_toast('Switched to loop playback — press Alt+Y or Esc to stop');
        return;
      }
      const was_looping = playback_state.loop;
      stop_playback();
      show_toast(was_looping ? 'Loop playback stopped' : 'Playback stopped');
      return;
    }

    const macro = load_macro();
    if (!macro || macro.events.length === 0) {
      show_toast('No macro recorded yet — press Alt+R to record');
      return;
    }

    playback_state.active = true;
    playback_state.loop = Boolean(loop);
    playback_state.generation += 1;
    const gen = playback_state.generation;

    const events = macro.events;
    const total = events.length;
    let loop_count = 0;

    if (playback_state.loop) {
      show_toast(`Looping macro (${total} events) — press Alt+Y or Esc to stop`);
    }

    try {
      do {
        loop_count += 1;
        release_playback_resources();

        const play_start_ms = now_ms();
        render_cursor(events[0].x, events[0].y, true, false);
        set_status_badge('play', format_play_badge(loop_count, 0, total));

        for (let i = 0; i < total; i += 1) {
          const evt = events[i];
          const ok = await wait_until(play_start_ms + evt.t, gen);
          if (!ok) return;

          replay_mouse_event(evt);

          if (i === total - 1 || evt.type !== 'move' || i % 5 === 0) {
            set_status_badge('play', format_play_badge(loop_count, i + 1, total));
          }
        }

        if (playback_state.loop && playback_state.active && playback_state.generation === gen) {
          // Always yield at least one macrotask frame so short macros cannot freeze the tab.
          await yield_ms(LOOP_YIELD_MIN_MS);
          if (!playback_state.active || playback_state.generation !== gen) return;
        }
      } while (playback_state.loop && playback_state.active && playback_state.generation === gen);

      show_toast(`Macro finished (${total} events)`);
    } finally {
      if (playback_state.generation === gen) {
        playback_state.active = false;
        playback_state.loop = false;
        release_playback_resources();
      }
    }
  }

  // ============================================================================
  // 8. Hotkey Router & Document-Start Bootstrap
  // ============================================================================

  function is_alt_letter(e, code, letter) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return false;
    return e.code === code || (typeof e.key === 'string' && e.key.toLowerCase() === letter);
  }

  function handle_key_down(e) {
    if (!e.isTrusted || e.repeat) return;

    if (is_alt_letter(e, 'KeyR', 'r')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (record_state.active) {
        stop_recording();
      } else {
        start_recording();
      }
      return;
    }

    if (is_alt_letter(e, 'KeyT', 't')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      play_macro({ loop: false });
      return;
    }

    if (is_alt_letter(e, 'KeyY', 'y')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      play_macro({ loop: true });
      return;
    }

    if (e.key === 'Escape' && playback_state.active) {
      e.preventDefault();
      e.stopImmediatePropagation();
      stop_playback();
      show_toast('Playback stopped');
    }
  }

  // Register capture listeners at document-start so page scripts cannot swallow inputs via stopImmediatePropagation.
  attach_window_listeners(PAGE_WINDOW);
  PAGE_WINDOW.addEventListener('keydown', handle_key_down, { capture: true });
  PAGE_WINDOW.addEventListener('pagehide', handle_page_hide, { capture: true });
})();
