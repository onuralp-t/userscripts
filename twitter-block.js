// ==UserScript==
// @name         X (Twitter) One-Click Block
// @namespace    violentmonkey-x-one-click-block
// @version      1.1.0
// @description  Adds a one-click Block button next to the three-dots menu on tweets in x.com
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const BUTTON_ATTR = 'data-ocb-button';
  const HIDE_LAYERS_CLASS = 'x-ocb-hiding-layers';

  const MENU_WAIT_TIMEOUT_MS = 1500;
  const CONFIRM_WAIT_TIMEOUT_MS = 1500;
  const LAYER_UNHIDE_DELAY_MS = 120;

  const SELECTORS = {
    tweet: 'article[data-testid="tweet"], article',
    caret_legacy: '[data-testid="caret"]',
    caret_xds: 'button[data-slot="xds-menu-trigger"][aria-haspopup="menu"]',
    caret_icon: 'use[href="#icon-more-dots-hor"], svg[data-icon="icon-more-dots-hor"]',
    action_bar_ancestor: '[data-engagement-action], div[role="group"]',
    menu_item: '[role="menu"] [role="menuitem"], [data-slot="xds-menu-content"] [data-slot="xds-menu-item"]',
    block_menu_item: '[data-testid="block"]',
    confirm_button: [
      '[data-testid="confirmationSheetConfirm"]',
      '[role="dialog"][data-slot="xds-modal-surface"] button[data-slot="xds-button"][class*="destructive"]',
      '[role="alertdialog"][data-slot="xds-modal-surface"] button[data-slot="xds-button"][class*="destructive"]',
      '[data-base-ui-portal] button[data-slot="xds-button"].bg-btn-destructive',
    ].join(', '),
    open_popup: [
      '[role="menu"]',
      '[data-slot="xds-menu-content"]',
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[data-slot="xds-modal-surface"]',
    ].join(', '),
  };

  let is_block_in_progress = false;

  function assert(condition, message) {
    if (!condition) {
      throw new Error(`[X One-Click Block] ${message}`);
    }
  }

  function inject_styles() {
    const style_id = 'x-ocb-styles';
    if (document.getElementById(style_id)) return;

    const style_el = document.createElement('style');
    style_el.id = style_id;
    style_el.textContent = `
      .x-ocb-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 24px;
        padding: 0 8px;
        margin-right: 6px;
        border-radius: 9999px;
        border: 1px solid rgba(244, 33, 46, 0.45);
        background: transparent;
        color: rgb(244, 33, 46);
        font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
        cursor: pointer;
        flex-shrink: 0;
        transition: background-color 0.15s ease, opacity 0.15s ease;
      }

      .x-ocb-btn:hover:not(:disabled) {
        background-color: rgba(244, 33, 46, 0.14);
      }

      .x-ocb-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }

      html.${HIDE_LAYERS_CLASS} #layers > div:has([role="menu"], [role="dialog"], [data-testid="Dropdown"]),
      html.${HIDE_LAYERS_CLASS} [data-base-ui-portal]:has([role="menu"], [data-slot="xds-menu-content"], [role="dialog"], [role="alertdialog"], [data-slot="xds-modal-surface"], [data-slot="xds-modal-backdrop"]) {
        opacity: 0 !important;
        pointer-events: none !important;
      }
    `;
    document.head.appendChild(style_el);
  }

  function wait_for_value(get_value, timeout_ms) {
    assert(typeof get_value === 'function', 'wait_for_value requires a getter function.');
    assert(timeout_ms > 0, 'timeout_ms must be positive.');

    const immediate = get_value();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      let settled = false;

      const observer = new MutationObserver(() => {
        const result = get_value();
        if (result && !settled) {
          settled = true;
          clearTimeout(timer_id);
          observer.disconnect();
          resolve(result);
        }
      });

      const timer_id = setTimeout(() => {
        if (!settled) {
          settled = true;
          observer.disconnect();
          resolve(null);
        }
      }, timeout_ms);

      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  function find_caret_button(tweet_el) {
    assert(tweet_el instanceof Element, 'tweet_el must be an Element.');

    const legacy_carets = tweet_el.querySelectorAll(SELECTORS.caret_legacy);
    for (const btn of legacy_carets) {
      if (btn.closest('article') === tweet_el) return btn;
    }

    const xds_triggers = tweet_el.querySelectorAll(SELECTORS.caret_xds);
    for (const btn of xds_triggers) {
      if (btn.closest('article') !== tweet_el) continue;
      if (btn.closest(SELECTORS.action_bar_ancestor)) continue;
      if (btn.querySelector(SELECTORS.caret_icon)) return btn;
    }

    for (const btn of xds_triggers) {
      if (btn.closest('article') !== tweet_el) continue;
      if (btn.closest(SELECTORS.action_bar_ancestor)) continue;
      return btn;
    }

    return null;
  }

  function find_block_menu_item() {
    const by_test_id = document.querySelector(SELECTORS.block_menu_item);
    if (by_test_id) return by_test_id;

    const items = document.querySelectorAll(SELECTORS.menu_item);
    for (const item of items) {
      if (item.querySelector('svg[data-icon*="block" i], use[href*="block" i]')) {
        return item;
      }
      const text = (item.textContent || '').trim();
      if (!text.includes('@')) continue;
      if (/^(block\s+@|.*adlı kişiyi engelle|engelle\s+@)/i.test(text)) {
        return item;
      }
    }

    return null;
  }

  function dismiss_open_popups() {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      bubbles: true,
    }));

    if (document.querySelector(SELECTORS.open_popup)) {
      document.body.click();
    }
  }

  async function execute_one_click_block(tweet_el, block_btn) {
    assert(tweet_el instanceof Element, 'Tweet element missing.');
    assert(block_btn instanceof Element, 'Block button element missing.');

    if (is_block_in_progress) return;
    is_block_in_progress = true;

    block_btn.disabled = true;
    block_btn.textContent = '...';
    document.documentElement.classList.add(HIDE_LAYERS_CLASS);

    let is_blocked = false;

    try {
      const caret_btn = find_caret_button(tweet_el);
      assert(caret_btn !== null, 'Could not find tweet three-dots menu button.');

      caret_btn.click();

      const menu_items = await wait_for_value(() => {
        const items = document.querySelectorAll(SELECTORS.menu_item);
        return items.length > 0 ? items : null;
      }, MENU_WAIT_TIMEOUT_MS);
      assert(menu_items !== null, 'Tweet options menu did not open in time.');

      const block_menu_item = find_block_menu_item();
      if (!block_menu_item) {
        dismiss_open_popups();
        return;
      }

      block_menu_item.click();

      const confirm_btn = await wait_for_value(
        () => document.querySelector(SELECTORS.confirm_button),
        CONFIRM_WAIT_TIMEOUT_MS
      );
      assert(confirm_btn !== null, 'Block confirmation button did not appear.');

      confirm_btn.click();
      is_blocked = true;
    } catch (error) {
      console.error(error);
      dismiss_open_popups();
    } finally {
      if (is_blocked) {
        block_btn.textContent = 'Blocked';
        block_btn.disabled = true;
      } else {
        block_btn.textContent = 'Block';
        block_btn.disabled = false;
      }

      setTimeout(() => {
        document.documentElement.classList.remove(HIDE_LAYERS_CLASS);
        is_block_in_progress = false;
      }, LAYER_UNHIDE_DELAY_MS);
    }
  }

  function find_direct_child_containing(container_el, target_el) {
    let node = target_el;
    while (node && node.parentElement !== container_el) {
      node = node.parentElement;
    }
    return node;
  }

  function find_horizontal_container_for_caret(caret_btn) {
    let current = caret_btn.parentElement;
    for (let depth = 0; depth < 4 && current; depth += 1) {
      const style = window.getComputedStyle(current);
      if (style.display.includes('flex') && style.flexDirection === 'row') {
        const anchor = find_direct_child_containing(current, caret_btn) || caret_btn;
        return { container: current, anchor };
      }
      current = current.parentElement;
    }
    return { container: caret_btn.parentElement, anchor: caret_btn };
  }

  function stop_event(event) {
    event.stopPropagation();
  }

  function create_block_button(tweet_el) {
    const button_el = document.createElement('button');
    button_el.type = 'button';
    button_el.className = 'x-ocb-btn';
    button_el.setAttribute(BUTTON_ATTR, 'true');
    button_el.title = 'Block this account in one click';
    button_el.textContent = 'Block';

    button_el.addEventListener('pointerdown', stop_event);
    button_el.addEventListener('mousedown', stop_event);
    button_el.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      execute_one_click_block(tweet_el, button_el);
    });

    return button_el;
  }

  function inject_button_into_tweet(tweet_el) {
    const caret_btn = find_caret_button(tweet_el);
    if (!caret_btn) return;

    const { container, anchor } = find_horizontal_container_for_caret(caret_btn);
    if (!container || container.querySelector(`[${BUTTON_ATTR}]`)) return;

    const block_btn = create_block_button(tweet_el);
    container.insertBefore(block_btn, anchor);
  }

  function scan_visible_tweets() {
    const tweets = document.querySelectorAll(SELECTORS.tweet);
    for (const tweet_el of tweets) {
      if (tweet_el.parentElement && tweet_el.parentElement.closest('article')) {
        continue;
      }
      inject_button_into_tweet(tweet_el);
    }
  }

  function start_tweet_observer() {
    let is_scheduled = false;

    const observer = new MutationObserver(() => {
      if (is_scheduled) return;
      is_scheduled = true;
      requestAnimationFrame(() => {
        is_scheduled = false;
        scan_visible_tweets();
      });
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  function main() {
    assert(document.body !== null, 'document.body must exist at document-idle.');
    inject_styles();
    scan_visible_tweets();
    start_tweet_observer();
  }

  main();
})();
