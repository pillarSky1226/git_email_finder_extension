// Clicking the toolbar icon opens the side panel on the right (like MetaMask).
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(console.error);
