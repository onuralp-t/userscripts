"use strict";

const MENU_ID_PAGE = "discard_current_page";
const MENU_ID_TAB = "discard_target_tab";

async function find_or_create_fallback_tab(window_id, excluded_tab_id) {
  if (typeof window_id !== "number" || typeof excluded_tab_id !== "number") {
    throw new Error("Invalid window_id or excluded_tab_id");
  }

  const window_tabs = await chrome.tabs.query({ windowId: window_id });

  for (const candidate_tab of window_tabs) {
    if (candidate_tab.id !== excluded_tab_id && !candidate_tab.discarded) {
      return candidate_tab.id;
    }
  }

  for (const candidate_tab of window_tabs) {
    if (candidate_tab.id !== excluded_tab_id) {
      return candidate_tab.id;
    }
  }

  const created_tab = await chrome.tabs.create({
    windowId: window_id,
    active: true
  });
  return created_tab.id;
}

async function discard_tab_safely(target_tab) {
  if (!target_tab || typeof target_tab.id !== "number") {
    return;
  }

  // Chromium refuses to discard the currently active tab.
  if (target_tab.active) {
    const fallback_tab_id = await find_or_create_fallback_tab(
      target_tab.windowId,
      target_tab.id
    );
    await chrome.tabs.update(fallback_tab_id, { active: true });
  }

  try {
    await chrome.tabs.discard(target_tab.id);
  } catch (err) {
    // Expected for ineligible tabs (e.g., brave:// pages or active media).
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID_PAGE,
    title: "Discard This Tab",
    contexts: ["page"]
  });

  try {
    chrome.contextMenus.create({
      id: MENU_ID_TAB,
      title: "Discard Tab",
      contexts: ["tab"]
    });
  } catch (err) {
    // "tab" context requires Chromium 150+; "page" context still works.
  }
});

chrome.action.onClicked.addListener(async (active_tab) => {
  await discard_tab_safely(active_tab);
});

chrome.contextMenus.onClicked.addListener(async (click_info, target_tab) => {
  const is_discard_menu =
    click_info.menuItemId === MENU_ID_PAGE ||
    click_info.menuItemId === MENU_ID_TAB;

  if (!is_discard_menu) {
    return;
  }

  await discard_tab_safely(target_tab);
});
