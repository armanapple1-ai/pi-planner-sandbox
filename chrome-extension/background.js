'use strict';
chrome.action.onClicked.addListener(async tab => {
  if (!tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle-story-view' });
  } catch {
    await chrome.action.setTitle({ tabId: tab.id, title: 'Open a Jira issue and reload the tab after installing.' });
  }
});
