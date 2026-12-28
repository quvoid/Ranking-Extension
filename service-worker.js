// Service worker for SERP Rank Tracker
// Opens the side panel when the user clicks the extension icon.

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error('Failed to set side panel behavior:', error));
