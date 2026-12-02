(() => {
  "use strict";
  if (window.__gubPageQuota) return;
  window.__gubPageQuota = true;

  const RPC_QUOTA = "qpEbW";
  const ARGS_COMPUTE = JSON.stringify([[[1, 2]]]);
  const ARGS_WEEK = JSON.stringify([[[null, 2]]]);
  const ARGS_ALL = "[]";
  const nativeFetch = window.fetch.bind(window);
  let seq = Math.floor(Math.random() * 9000) + 1000;

  function post(type, payload) {
    try {
      window.postMessage(Object.assign({ source: "gub-page", type }, payload || {}), location.origin);
    } catch (_) {}
  }

  function authPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function parseRows(text) {
    const rows = [];
    if (typeof text !== "string") return rows;
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s.startsWith("[")) continue;
      let arr;
      try { arr = JSON.parse(s); } catch (_) { continue; }
      if (!Array.isArray(arr)) continue;
      for (const env of arr) {
        if (!Array.isArray(env) || env[0] !== "wrb.fr" || env[1] !== RPC_QUOTA) continue;
        if (Array.isArray(env[5]) && env[5][0] != null) continue;
        try {
          const data = typeof env[2] === "string" ? JSON.parse(env[2]) : null;
          if (Array.isArray(data) && Array.isArray(data[0])) rows.push(...data[0]);
        } catch (_) {}
      }
    }
    return rows;
  }

  async function callQuota(args) {
    const W = window.WIZ_global_data || {};
    const at = W.SNlM0e;
    if (!at) throw new Error("signed_out");
    const qs = new URLSearchParams({
      rpcids: RPC_QUOTA,
      "source-path": "/usage",
      bl: W.cfb2h || "",
      "f.sid": W.FdrFJe || "",
      hl: document.documentElement.lang || "en",
      _reqid: String((seq += 100000)),
      rt: "c"
    });
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[[RPC_QUOTA, args, null, "generic"]]]),
      at
    });
    const res = await nativeFetch(authPrefix() + "/_/BardChatUi/data/batchexecute?" + qs.toString(), {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "x-same-domain": "1"
      },
      body
    });
    if (res.status === 401 || res.status === 403) throw new Error("signed_out");
    if (!res.ok) throw new Error("http_" + res.status);
    return parseRows(await res.text());
  }

  async function fetchQuota() {
    const [r1, r2, r3] = await Promise.allSettled([
      callQuota(ARGS_COMPUTE),
      callQuota(ARGS_WEEK),
      callQuota(ARGS_ALL)
    ]);
    if (r1.status === "rejected" && r2.status === "rejected" && r3.status === "rejected") throw r1.reason;
    const rows = [];
    for (const r of [r1, r2, r3]) {
      if (r.status === "fulfilled") rows.push(...r.value);
    }
    return rows;
  }

  // Sniff app's own quota (both fetch and Angular XMLHttpRequest) without altering requests
  function handleSniff(url, text) {
    if (url.includes("/batchexecute")) {
      if (url.includes(RPC_QUOTA)) {
        const rows = parseRows(text);
        if (rows.length) post("quota_rows", { rows });
      }
      if (typeof text === "string" && (text.includes("1796") || text.includes("WEEKLY") || text.includes("weekly"))) {
        const m = url.match(/rpcids=([^&]+)/);
        console.log("[Gemini Usage Bar] sniffed batchexecute rpc:", m ? decodeURIComponent(m[1]) : url);
      }
    }
  }

  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const p = nativeFetch(input, init);
    if (url.includes("/batchexecute") && url.includes(RPC_QUOTA)) {
      p.then((r) => r.clone().text()).then((t) => handleSniff(url, t)).catch(() => {});
    } else if (url.includes("/StreamGenerate")) {
      p.finally(() => setTimeout(() => post("gen_done"), 800));
    }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__gubUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const u = this.__gubUrl || "";
    if (u.includes("/batchexecute") && u.includes(RPC_QUOTA)) {
      this.addEventListener("load", function () {
        if (this.responseType === "" || this.responseType === "text") {
          handleSniff(u, this.responseText);
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const d = ev.data;
    if (!d || d.source !== "gub-cs" || d.type !== "fetch_quota") return;
    fetchQuota()
      .then((rows) => post("quota_result", { id: d.id, rows }))
      .catch((e) => post("quota_result", { id: d.id, error: String((e && e.message) || e) }));
  });
})();
