// Gemini Tweaks - Content Script

(function () {
  // We only run this script in the top-level main application page
  if (window.self !== window.top) {
    return;
  }

  console.log("[Gemini Tweaks] Running in main chat application mode...");

  let usageData = null;
  let isPillVisible = true;
  let isGeneratingResponse = false;
  let iframeElement = null;
  let pollInterval = null;
  let cachedSidebarElement = null;

  // Load visibility settings on startup
  chrome.storage.local.get({ usageBarVisible: true }, (result) => {
    isPillVisible = result.usageBarVisible;
    updateVisibilityDOM();
  });

  // Create the hidden iframe (disabled: now using native same-origin RPC via page-quota.js)
  function initIframe() {}

  const pendingRpc = new Map();
  let rpcSeq = 0;

  function parseQuotaRows(rawRows, prevData) {
    const now = Date.now();
    if (Array.isArray(rawRows) && rawRows.length) {
      console.log("[Gemini Usage Bar] raw rows:", JSON.stringify(rawRows));
    }
    const rows = (rawRows || []).map((r) => {
      if (!Array.isArray(r)) return null;
      const ctx = Array.isArray(r[0]) ? r[0] : [];
      const action = Number(ctx[1]);
      const ts = Array.isArray(r[3]) && typeof r[3][0] === "number" ? r[3][0] * 1000 : null;
      const hasPct = r[2] != null && r[2] !== "";
      if (!hasPct && ts == null) return null;
      const pct = hasPct ? Math.max(0, Math.min(100, Math.round(Number(r[2]) || 0))) : null;
      return { action: Number.isFinite(action) ? action : -1, unit: Number(r[1]), pct, resetsAt: ts };
    }).filter(Boolean);

    if (!rows.length) return null;
    // Prefer rows with explicit pct and action===2 compute rows
    const byKey = new Map();
    for (const r of rows) {
      if (!r.resetsAt || r.resetsAt <= now) continue;
      const bucket = r.resetsAt - now > 6 * 3600 * 1000 ? "weekly" : "short";
      const existing = byKey.get(bucket);
      const rScore = (r.pct != null ? 2 : 0) + (r.action === 2 ? 1 : 0);
      const eScore = existing ? (existing.pct != null ? 2 : 0) + (existing.action === 2 ? 1 : 0) : -1;
      if (!existing || rScore > eScore) {
        byKey.set(bucket, r);
      }
    }
    const shortRow = byKey.get("short") || null;
    const weeklyRow = byKey.get("weekly") || null;
    const isLimitReachedUI = !!(document.body && /Limit reached/i.test(document.body.innerText || ""));
    const resolvePct = (row, prevPct) => {
      if (row && row.pct != null) return row.pct;
      if (row && isLimitReachedUI) return 100;
      return typeof prevPct === "number" ? prevPct : 0;
    };

    const fmtReset = (ms) => {
      if (!ms) return "未知重置时间";
      const d = new Date(ms);
      const diff = ms - now;
      if (diff <= 0) return "即将重置";
      if (diff <= 24 * 3600 * 1000) {
        return "重置于 " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
      }
      return "重置于 " + (d.getMonth() + 1) + "/" + d.getDate() + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    };

    return {
      currentPercent: resolvePct(shortRow, prevData ? prevData.currentPercent : undefined),
      currentReset: shortRow ? fmtReset(shortRow.resetsAt) : (prevData ? prevData.currentReset : "暂无数据"),
      currentResetsAtMs: shortRow && shortRow.resetsAt ? shortRow.resetsAt : (prevData ? prevData.currentResetsAtMs || null : null),
      weeklyPercent: resolvePct(weeklyRow, prevData ? prevData.weeklyPercent : undefined),
      weeklyReset: weeklyRow ? fmtReset(weeklyRow.resetsAt) : (prevData ? prevData.weeklyReset : "暂无数据"),
      weeklyResetsAtMs: weeklyRow && weeklyRow.resetsAt ? weeklyRow.resetsAt : (prevData ? prevData.weeklyResetsAtMs || null : null)
    };
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const d = ev.data;
    if (!d || d.source !== "gub-page") return;
    if (d.type === "quota_result") {
      const resolve = pendingRpc.get(d.id);
      if (resolve) {
        pendingRpc.delete(d.id);
        resolve(d);
      }
    } else if (d.type === "quota_rows") {
      const parsed = parseQuotaRows(d.rows, usageData);
      if (parsed) {
        usageData = parsed;
        updateUsageUI();
      }
    } else if (d.type === "gen_done") {
      setTimeout(refreshUsageData, 800);
    }
  });

  function requestQuotaFromPage() {
    return new Promise((resolve) => {
      const id = ++rpcSeq;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        resolve({ error: "timeout" });
      }, 8000);
      pendingRpc.set(id, (d) => {
        clearTimeout(timer);
        resolve(d);
      });
      window.postMessage({ source: "gub-cs", type: "fetch_quota", id }, location.origin);
    });
  }

  // Fallback: read directly from /usage DOM when user visits /usage, and persist to storage
  function scrapeVisibleUsagePage() {
    if (!location.pathname.startsWith('/usage')) return null;
    const text = document.body ? document.body.innerText : "";
    if (!text) return null;
    const curMatch = text.match(/Current usage[\s\S]{0,160}?(\d+)%\s*used/i);
    const curResetMatch = text.match(/Current usage[\s\S]{0,160}?(Resets[^\n]+)/i);
    const wkMatch = text.match(/Weekly limit[\s\S]{0,160}?(\d+)%\s*used/i);
    const wkResetMatch = text.match(/Weekly limit[\s\S]{0,160}?(Resets[^\n]+)/i);
    if (!curMatch && !wkMatch) return null;
    return {
      currentPercent: curMatch ? parseInt(curMatch[1], 10) : (usageData ? usageData.currentPercent : 0),
      currentReset: curResetMatch ? curResetMatch[1].trim() : (usageData ? usageData.currentReset : "暂无数据"),
      weeklyPercent: wkMatch ? parseInt(wkMatch[1], 10) : (usageData ? usageData.weeklyPercent : 0),
      weeklyReset: wkResetMatch ? wkResetMatch[1].trim() : (usageData ? usageData.weeklyReset : "暂无数据")
    };
  }

  // Refresh quota via native same-origin RPC + local storage cache
  async function refreshUsageData() {
    setPillLoading(true);
    const domData = scrapeVisibleUsagePage();
    if (domData) {
      usageData = domData;
      chrome.storage.local.set({ cachedUsageData: domData });
      updateUsageUI();
      return;
    }

    const res = await requestQuotaFromPage();
    if (res && res.error === "signed_out") {
      setAuthWarning();
      return;
    }
    if (res && Array.isArray(res.rows)) {
      chrome.storage.local.get({ cachedUsageData: null }, (stored) => {
        const base = usageData || stored.cachedUsageData;
        const parsed = parseQuotaRows(res.rows, base);
        if (parsed) {
          usageData = parsed;
          chrome.storage.local.set({ cachedUsageData: parsed });
          updateUsageUI();
          return;
        }
        setPillLoading(false);
      });
      return;
    }
    setPillLoading(false);
  }

  // Show authorization required warning
  function setAuthWarning() {
    setPillLoading(false);
    
    const valText = document.getElementById('gt-pill-val');
    const indicator = document.getElementById('gt-pill-indicator');
    const curVal = document.getElementById('gt-current-val');
    const curReset = document.getElementById('gt-current-reset');
    
    if (valText) valText.textContent = "Auth 🔑";
    if (indicator) {
      indicator.style.width = '100%';
      indicator.style.backgroundColor = 'var(--gt-accent-high)';
    }
    if (curVal) curVal.textContent = "Sign-in required";
    if (curReset) {
      curReset.innerHTML = '<a href="https://gemini.google.com/usage" target="_blank" style="color: var(--gt-accent-weekly); text-decoration: underline;">Open usage page to sign in</a>';
    }
  }

  // Listen for toggle messages from background script (shortcut Alt+U)
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === "toggle_visibility") {
      toggleVisibility();
    }
  });

  // Create or retrieve the UI elements
  function getOrCreateUI() {
    let container = document.getElementById('gemini-usage-pill-container');
    if (container) return container;

    container = document.createElement('div');
    container.id = 'gemini-usage-pill-container';
    container.className = 'gemini-usage-pill-container gt-loading';

    // Inner Pill HTML
    container.innerHTML = `
      <div class="gemini-usage-pill" id="gt-pill-btn" title="点击查看用量详情">
        <span class="gt-pill-label">已用:</span>
        <span class="gt-pill-value" id="gt-pill-val">--%</span>
        <div class="gt-pill-track">
          <div class="gt-pill-indicator" id="gt-pill-indicator"></div>
        </div>
      </div>
      <button class="gt-eye-toggle-btn gt-hidden" id="gt-eye-toggle" title="Show usage bar (Alt+U)">
        <svg viewBox="0 0 24 24">
          <path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>
        </svg>
      </button>
      <div class="gemini-usage-dropdown" id="gt-dropdown">
        <div class="gt-dropdown-header">
          <h3>Gemini 已用额度</h3>
          <div style="display: flex; align-items: center; gap: 8px;">
            <button class="gt-action-btn" id="gt-refresh-btn" title="Refresh Usage">
              <svg viewBox="0 0 24 24" width="14" height="14">
                <path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
              </svg>
            </button>
            <button class="gt-close-btn" id="gt-dropdown-close" title="Hide Pill (Alt+U)">&times;</button>
          </div>
        </div>
        <div class="gt-dropdown-content">
          <!-- Current Usage -->
          <div class="gt-usage-section">
            <div class="gt-section-title-row">
              <span class="gt-section-title">5h 周期限额</span>
              <span class="gt-section-value" id="gt-current-val">--% 已用</span>
            </div>
            <div class="gt-dropdown-track">
              <div class="gt-dropdown-indicator" id="gt-current-indicator"></div>
            </div>
            <div class="gt-reset-time" id="gt-current-reset">Loading...</div>
          </div>
          
          <!-- Weekly Usage -->
          <div class="gt-usage-section" style="margin-top: 8px;">
            <div class="gt-section-title-row">
              <span class="gt-section-title">本周总限额</span>
              <span class="gt-section-value" id="gt-weekly-val">--% 已用</span>
            </div>
            <div class="gt-dropdown-track">
              <div class="gt-dropdown-indicator" id="gt-weekly-indicator" style="background-color: var(--gt-accent-weekly);"></div>
            </div>
            <div class="gt-reset-time" id="gt-weekly-reset">Loading...</div>
          </div>
        </div>
      </div>
    `;

    // Event: Toggle dropdown on pill click
    const pillBtn = container.querySelector('#gt-pill-btn');
    pillBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      container.classList.toggle('dropdown-open');
    });

    // Event: Close pill from dropdown close button
    const closeBtn = container.querySelector('#gt-dropdown-close');
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      container.classList.remove('dropdown-open');
      toggleVisibility(false);
    });

    // Event: Click on eye toggle button to show the usage bar
    const eyeBtn = container.querySelector('#gt-eye-toggle');
    eyeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleVisibility(true);
    });

    // Event: Manual refresh button click
    const refreshBtn = container.querySelector('#gt-refresh-btn');
    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshUsageData();
    });

    // Prevent closing when clicking inside the dropdown
    const dropdown = container.querySelector('#gt-dropdown');
    dropdown.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    // Close dropdown when clicking anywhere else
    document.addEventListener('click', () => {
      container.classList.remove('dropdown-open');
    });

    return container;
  }

  // Set UI loading state
  function setPillLoading(isLoading) {
    const container = getOrCreateUI();
    if (isLoading) {
      if (!container.classList.contains('gt-loading')) {
        container.classList.add('gt-loading');
      }
    } else {
      if (container.classList.contains('gt-loading')) {
        container.classList.remove('gt-loading');
      }
    }

    const refreshBtn = document.getElementById('gt-refresh-btn');
    if (refreshBtn) {
      if (isLoading) {
        if (!refreshBtn.classList.contains('spinning')) {
          refreshBtn.classList.add('spinning');
        }
      } else {
        if (refreshBtn.classList.contains('spinning')) {
          refreshBtn.classList.remove('spinning');
        }
      }
    }
  }

  // Find the sidebar element in a completely robust way
  function findSidebarElement() {
    if (cachedSidebarElement && cachedSidebarElement.isConnected) {
      return cachedSidebarElement;
    }

    // Search for the vertical sidebar container on the left side of the screen
    const allElements = document.querySelectorAll('*');
    const candidates = [];
    const minWidth = 40;
    const maxWidth = Math.min(450, window.innerWidth * 0.5);

    for (const el of allElements) {
      const rect = el.getBoundingClientRect();
      if (rect.left <= 15 && 
          rect.height >= window.innerHeight * 0.7 && 
          rect.width >= minWidth && rect.width <= maxWidth) {
        candidates.push(el);
      }
    }

    if (candidates.length > 0) {
      // Find the outermost matching container (the element not contained in any other candidate)
      const outermost = candidates.find(c => !candidates.some(other => other !== c && other.contains(c)));
      if (outermost) {
        cachedSidebarElement = outermost;
        return outermost;
      }
    }
    
    return null;
  }

  // Adjust pill position (anchored cleanly at top-right so it never overlaps titles)
  function adjustPillPosition() {
    const container = document.getElementById('gemini-usage-pill-container');
    if (!container) return;
    container.style.left = 'auto';
    container.style.right = '24px';
    const dropdown = document.getElementById('gt-dropdown');
    if (dropdown) {
      dropdown.style.left = 'auto';
      dropdown.style.right = '0';
    }
  }

  // Mount UI in the header or fallback
  function mountUI() {
    const container = getOrCreateUI();

    // Since we use always-fixed positioning, we mount directly to document.body
    if (container.parentElement !== document.body) {
      document.body.appendChild(container);
    }

    updateVisibilityDOM();
    adjustPillPosition();
  }

  // Update UI elements with scraped data
  function updateUsageUI() {
    if (!usageData) return;
    setPillLoading(false);
    try {
      chrome.runtime.sendMessage({
        type: "push_tinybar",
        payload: {
          currentPercent: usageData.currentPercent || 0,
          currentReset: usageData.currentReset || null,
          currentResetsAtMs: usageData.currentResetsAtMs || null,
          weeklyPercent: usageData.weeklyPercent || 0,
          weeklyReset: usageData.weeklyReset || null,
          weeklyResetsAtMs: usageData.weeklyResetsAtMs || null,
          updatedAtMs: Date.now()
        }
      });
    } catch (_) {}

    const valText = document.getElementById('gt-pill-val');
    const indicator = document.getElementById('gt-pill-indicator');
    const curVal = document.getElementById('gt-current-val');
    const curIndicator = document.getElementById('gt-current-indicator');
    const curReset = document.getElementById('gt-current-reset');
    
    const wkVal = document.getElementById('gt-weekly-val');
    const wkIndicator = document.getElementById('gt-weekly-indicator');
    const wkReset = document.getElementById('gt-weekly-reset');

    if (valText) valText.textContent = `5h ${usageData.currentPercent}% · 周 ${usageData.weeklyPercent}%`;
    if (indicator) {
      indicator.style.width = `${usageData.currentPercent}%`;
      // Choose accent color based on limit threshold
      if (usageData.currentPercent < 50) {
        indicator.style.backgroundColor = 'var(--gt-accent-low)';
      } else if (usageData.currentPercent < 80) {
        indicator.style.backgroundColor = 'var(--gt-accent-medium)';
      } else {
        indicator.style.backgroundColor = 'var(--gt-accent-high)';
      }
    }

    // Update dropdown details
    if (curVal) curVal.textContent = `${usageData.currentPercent}% 已用`;
    if (curIndicator) {
      curIndicator.style.width = `${usageData.currentPercent}%`;
      if (usageData.currentPercent < 50) {
        curIndicator.style.backgroundColor = 'var(--gt-accent-low)';
      } else if (usageData.currentPercent < 80) {
        curIndicator.style.backgroundColor = 'var(--gt-accent-medium)';
      } else {
        curIndicator.style.backgroundColor = 'var(--gt-accent-high)';
      }
    }
    if (curReset) curReset.textContent = usageData.currentReset;

    if (wkVal) wkVal.textContent = `${usageData.weeklyPercent}% 已用`;
    if (wkIndicator) wkIndicator.style.width = `${usageData.weeklyPercent}%`;
    if (wkReset) wkReset.textContent = usageData.weeklyReset;
  }

  // Toggle the visible state
  function toggleVisibility(forceState) {
    isPillVisible = forceState !== undefined ? forceState : !isPillVisible;
    chrome.storage.local.set({ usageBarVisible: isPillVisible });
    updateVisibilityDOM();
  }

  // Sync visibility state with the DOM
  function updateVisibilityDOM() {
    const container = document.getElementById('gemini-usage-pill-container');
    if (!container) return;

    const pill = container.querySelector('#gt-pill-btn');
    const eyeBtn = container.querySelector('#gt-eye-toggle');

    if (isPillVisible) {
      if (pill && pill.classList.contains('gt-hidden')) {
        pill.classList.remove('gt-hidden');
      }
      if (eyeBtn && !eyeBtn.classList.contains('gt-hidden')) {
        eyeBtn.classList.add('gt-hidden');
      }
    } else {
      if (pill && !pill.classList.contains('gt-hidden')) {
        pill.classList.add('gt-hidden');
      }
      if (eyeBtn && eyeBtn.classList.contains('gt-hidden')) {
        eyeBtn.classList.remove('gt-hidden');
      }
      if (container.classList.contains('dropdown-open')) {
        container.classList.remove('dropdown-open');
      }
    }
  }

  // Monitor response status
  function checkResponseState() {
    // Look for a Stop Button or Generating Indicators
    const stopBtn = document.querySelector('button[aria-label*="Stop" i]') ||
                    document.querySelector('button[aria-label*="stop" i]') ||
                    document.querySelector('button[aria-label*="Cancel" i]') ||
                    document.querySelector('mat-icon[fonticon="stop"]') ||
                    document.querySelector('gem-icon[name="stop"]') ||
                    document.querySelector('.generating-indicator') ||
                    document.querySelector('div[class*="generating" i]');
    
    const currentlyGenerating = !!stopBtn;

    if (currentlyGenerating && !isGeneratingResponse) {
      // Just started generating
      isGeneratingResponse = true;
      console.log("[Gemini Tweaks] Generation started...");
    } else if (!currentlyGenerating && isGeneratingResponse) {
      // Just finished generating
      isGeneratingResponse = false;
      console.log("[Gemini Tweaks] Generation completed! Triggering refresh.");
      // Give the page a slight moment to process backend logs before fetching
      setTimeout(refreshUsageData, 1000);
    }
  }

  // Initialize all components
  function init() {
    initIframe();
    mountUI();

    // Listen to window resize to reposition the pill if sidebar width changes
    window.addEventListener('resize', adjustPillPosition);

    // Mutation observer to maintain injection and dynamically adjust position
    const bodyObserver = new MutationObserver(() => {
      const container = document.getElementById('gemini-usage-pill-container');
      if (!container || !container.isConnected) {
        mountUI();
      }
      adjustPillPosition();
      checkResponseState();
    });

    bodyObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'aria-expanded']
    });

    // Initial layout mounting checks
    setTimeout(mountUI, 500);
    setTimeout(mountUI, 1500);
    setTimeout(mountUI, 3000);

    // Initial fetch of usage data
    setTimeout(refreshUsageData, 1000);

    // Periodically refresh the data (e.g. every 5 minutes in case of external usage)
    setInterval(refreshUsageData, 5 * 60 * 1000);
  }

  // Run initialization when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
