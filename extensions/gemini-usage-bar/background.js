// Background service worker for Gemini Usage Bar

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-usage-visibility") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0] && tabs[0].id) {
        chrome.tabs.sendMessage(tabs[0].id, { action: "toggle_visibility" });
      }
    });
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "push_tinybar" && msg.payload) {
    fetch("http://127.0.0.1:39876/gemini-usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload)
    }).catch(() => {});
  }
});
