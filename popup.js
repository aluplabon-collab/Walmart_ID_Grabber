const DEFAULT_SETTINGS = {
  showBadges: true,
  autoCollect: false,
  skipSponsored: false,
  walmartOnly: false,
  inStockOnly: false,
  includeVariants: false,
  copyDelimiter: "newline"
};

let settings = { ...DEFAULT_SETTINGS };
let activeTabMode = "page"; // "page" | "session"
let currentTab = null;
let isWalmartTab = false;
let pageItems = [];
let sessionItems = [];
let toastTimer = null;

const els = {
  statusText: document.getElementById("statusText"),
  rescanBtn: document.getElementById("rescanBtn"),
  notWalmartBanner: document.getElementById("notWalmartBanner"),
  tabs: document.querySelectorAll(".tab"),
  pageCount: document.getElementById("pageCount"),
  sessionCount: document.getElementById("sessionCount"),
  statShowing: document.getElementById("statShowing"),
  statSponsored: document.getElementById("statSponsored"),
  statVariants: document.getElementById("statVariants"),
  searchInput: document.getElementById("searchInput"),
  filterSkipSponsored: document.getElementById("filterSkipSponsored"),
  filterWalmartOnly: document.getElementById("filterWalmartOnly"),
  filterInStock: document.getElementById("filterInStock"),
  filterVariants: document.getElementById("filterVariants"),
  itemsList: document.getElementById("itemsList"),
  emptyState: document.getElementById("emptyState"),
  copyAllBtn: document.getElementById("copyAllBtn"),
  copyPricesBtn: document.getElementById("copyPricesBtn"),
  copyBrandsBtn: document.getElementById("copyBrandsBtn"),
  copyDelimiter: document.getElementById("copyDelimiter"),
  exportCsvBtn: document.getElementById("exportCsvBtn"),
  exportTxtBtn: document.getElementById("exportTxtBtn"),
  saveSessionBtn: document.getElementById("saveSessionBtn"),
  clearSessionBtn: document.getElementById("clearSessionBtn"),
  toggleBadges: document.getElementById("toggleBadges"),
  toggleAutoCollect: document.getElementById("toggleAutoCollect"),
  versionBadge: document.getElementById("versionBadge"),
  toast: document.getElementById("toast")
};

function showToast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.classList.toggle("toast-error", isError);
  els.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add("hidden");
    els.toast.classList.remove("toast-error");
  }, 1800);
}

function isWalmartUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "www.walmart.com" || u.hostname === "walmart.com");
  } catch (_) {
    return false;
  }
}

function safeItemUrl(item) {
  if (item?.url) {
    try {
      const u = new URL(item.url);
      if (
        u.protocol === "https:" &&
        (u.hostname === "www.walmart.com" || u.hostname === "walmart.com")
      ) {
        return u.href;
      }
    } catch (_) {}
  }
  return `https://www.walmart.com/ip/${encodeURIComponent(item.id)}`;
}

function isWalmartSeller(seller) {
  return Boolean(seller && /\bwalmart\b/i.test(seller));
}

function getSourceItems() {
  return activeTabMode === "page" ? pageItems : sessionItems;
}

function getFilteredItems() {
  const source = getSourceItems();
  const query = els.searchInput.value.trim().toLowerCase();

  return source.filter((item) => {
    if (settings.skipSponsored && item.isSponsored) return false;
    if (settings.walmartOnly && !isWalmartSeller(item.seller)) return false;
    if (settings.inStockOnly && item.availability && /out of stock/i.test(item.availability)) {
      return false;
    }
    if (!settings.includeVariants && item.isVariant) return false;

    if (query) {
      const hay = `${item.id} ${item.brand || ""} ${item.title || ""} ${item.seller || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

function getDelimiterChar() {
  if (settings.copyDelimiter === "comma") return ",";
  if (settings.copyDelimiter === "space") return " ";
  return "\n";
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (__) {
      return false;
    }
  }
}

// Neutralize spreadsheet formula injection while properly quoting CSV fields
function escapeCsvCell(val) {
  let str = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

async function saveSettings(partial) {
  settings = { ...settings, ...partial };
  try {
    await chrome.storage.local.set({ settings });
  } catch (_) {
    showToast("Could not save settings", true);
    return;
  }

  if (isWalmartTab && currentTab?.id) {
    chrome.tabs.sendMessage(currentTab.id, {
      type: "WMID_UPDATE_SETTINGS",
      settings
    }).catch(() => {});
  }
}

async function loadSessionItems() {
  try {
    const { sessionItems: stored = {} } = await chrome.storage.local.get("sessionItems");
    sessionItems = Object.values(stored && typeof stored === "object" ? stored : {}).sort(
      (a, b) => (b.collectedAt || 0) - (a.collectedAt || 0)
    );
  } catch (_) {
    sessionItems = [];
  }
  els.sessionCount.textContent = String(sessionItems.length);
}

async function removeSessionItem(id) {
  try {
    const { sessionItems: stored = {} } = await chrome.storage.local.get("sessionItems");
    if (stored && Object.prototype.hasOwnProperty.call(stored, id)) {
      delete stored[id];
      await chrome.storage.local.set({ sessionItems: stored });
    }
    sessionItems = sessionItems.filter((x) => x.id !== id);
    render();
    showToast(`Removed ${id}`);
  } catch (_) {
    showToast("Failed to remove item", true);
  }
}

function render() {
  const source = getSourceItems();
  const filtered = getFilteredItems();

  els.pageCount.textContent = String(pageItems.filter((x) => settings.includeVariants || !x.isVariant).length);
  els.sessionCount.textContent = String(sessionItems.filter((x) => settings.includeVariants || !x.isVariant).length);

  els.statShowing.textContent = String(filtered.length);
  els.statSponsored.textContent = String(source.filter((x) => x.isSponsored).length);
  els.statVariants.textContent = String(source.filter((x) => x.isVariant).length);

  const hasFiltered = filtered.length > 0;
  const nonEmptyPrices = filtered.filter((x) => Boolean(x.price)).length;
  const nonEmptyBrands = filtered.filter((x) => Boolean(x.brand)).length;

  els.copyAllBtn.disabled = !hasFiltered;
  els.copyPricesBtn.disabled = nonEmptyPrices === 0;
  els.copyBrandsBtn.disabled = nonEmptyBrands === 0;
  els.copyPricesBtn.title =
    nonEmptyPrices === 0 && hasFiltered
      ? "No prices detected on this view — try refreshing the tab (F5)"
      : "Copy all filtered prices using the selected separator";
  els.copyBrandsBtn.title =
    nonEmptyBrands === 0 && hasFiltered
      ? "No brand metadata detected on this view — try refreshing the tab (F5) or opening the product page"
      : "Copy all filtered brand names using the selected separator";
  els.exportCsvBtn.disabled = !hasFiltered;
  els.exportTxtBtn.disabled = !hasFiltered;

  els.saveSessionBtn.classList.toggle("hidden", activeTabMode !== "page");
  els.saveSessionBtn.disabled = !hasFiltered;
  els.clearSessionBtn.classList.toggle("hidden", activeTabMode !== "session");
  els.clearSessionBtn.disabled = sessionItems.length === 0;

  els.itemsList.replaceChildren();
  els.emptyState.classList.toggle("hidden", hasFiltered);

  if (!hasFiltered) {
    if (source.length === 0) {
      els.emptyState.textContent =
        activeTabMode === "session"
          ? "No saved session IDs yet. Save items from a page or enable Auto-collect."
          : isWalmartTab
            ? "No Walmart IDs found on this page yet. Try scrolling down or clicking refresh (↻)."
            : "Open a walmart.com page to extract IDs.";
    } else {
      els.emptyState.textContent = "No Walmart IDs match the current filters.";
    }
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of filtered) {
    const row = document.createElement("div");
    row.className = "item-row";

    const main = document.createElement("div");
    main.className = "item-main";

    const idLine = document.createElement("div");
    idLine.className = "item-id-line";

    const idLink = document.createElement("a");
    idLink.className = "item-id";
    idLink.textContent = item.id;
    idLink.href = safeItemUrl(item);
    idLink.target = "_blank";
    idLink.rel = "noopener noreferrer";
    idLine.append(idLink);

    if (item.isSponsored) {
      const tag = document.createElement("span");
      tag.className = "mini-tag sp";
      tag.textContent = "SP";
      tag.title = "Sponsored";
      idLine.append(tag);
    }
    if (isWalmartSeller(item.seller)) {
      const tag = document.createElement("span");
      tag.className = "mini-tag wm";
      tag.textContent = "WM";
      tag.title = "Sold by Walmart";
      idLine.append(tag);
    }
    if (item.isVariant) {
      const tag = document.createElement("span");
      tag.className = "mini-tag var";
      tag.textContent = "VAR";
      tag.title = "Variant ID";
      idLine.append(tag);
    }
    if (item.availability && /out of stock/i.test(item.availability)) {
      const tag = document.createElement("span");
      tag.className = "mini-tag oos";
      tag.textContent = "OOS";
      tag.title = "Out of stock";
      idLine.append(tag);
    }

    main.append(idLine);

    if (item.brand || item.title) {
      const title = document.createElement("div");
      title.className = "item-title";
      if (item.brand) {
        const brandSpan = document.createElement("span");
        brandSpan.className = "item-brand";
        brandSpan.textContent = item.brand;
        title.append(brandSpan);
        if (item.title) {
          title.append(document.createTextNode(` · ${item.title}`));
        }
      } else {
        title.textContent = item.title;
      }
      title.title = [item.brand, item.title].filter(Boolean).join(" · ");
      main.append(title);
    }

    const side = document.createElement("div");
    side.className = "item-side";

    if (item.price) {
      const price = document.createElement("span");
      price.className = "item-price";
      price.textContent = item.price;
      side.append(price);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "row-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.setAttribute("aria-label", `Copy ID ${item.id}`);
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(item.id);
      if (ok) {
        copyBtn.textContent = "✓";
        copyBtn.classList.add("copied");
        setTimeout(() => {
          copyBtn.textContent = "Copy";
          copyBtn.classList.remove("copied");
        }, 1000);
      } else {
        showToast("Clipboard copy failed", true);
      }
    });
    side.append(copyBtn);

    if (activeTabMode === "session") {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "row-del-btn";
      delBtn.textContent = "×";
      delBtn.title = "Remove from session";
      delBtn.setAttribute("aria-label", `Remove ID ${item.id} from session`);
      delBtn.addEventListener("click", () => removeSessionItem(item.id));
      side.append(delBtn);
    }

    row.append(main, side);
    frag.append(row);
  }

  els.itemsList.append(frag);
}

async function fetchPageItems(rescan = false) {
  if (!isWalmartTab || !currentTab?.id) {
    pageItems = [];
    els.statusText.textContent = "Not on walmart.com";
    els.notWalmartBanner.classList.remove("hidden");
    render();
    return;
  }

  els.notWalmartBanner.classList.add("hidden");
  els.statusText.textContent = rescan ? "Rescanning page..." : "Scanning page...";

  const msgType = rescan ? "WMID_RESCAN" : "WMID_GET_ITEMS";

  let response;
  try {
    response = await chrome.tabs.sendMessage(currentTab.id, { type: msgType });
  } catch (_) {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId: currentTab.id },
        files: ["content.css"]
      });
      await chrome.scripting.executeScript({
        target: { tabId: currentTab.id },
        files: ["content.js"]
      });
      await new Promise((r) => setTimeout(r, 250));
      response = await chrome.tabs.sendMessage(currentTab.id, { type: msgType });
    } catch (_) {
      els.statusText.textContent = "Refresh this Walmart tab to scan";
      pageItems = [];
      render();
      return;
    }
  }

  if (response?.ok) {
    pageItems = Array.isArray(response.items) ? response.items : [];
    const mainCount = pageItems.filter((x) => !x.isVariant).length;
    els.statusText.textContent = response.isPdp
      ? `Product page · ID ${response.mainPdpId}`
      : `Found ${mainCount} unique item${mainCount === 1 ? "" : "s"}`;
  } else {
    pageItems = [];
    els.statusText.textContent = "Could not read page items";
  }

  await loadSessionItems();
  render();
}

function syncControlsFromSettings() {
  els.filterSkipSponsored.checked = settings.skipSponsored;
  els.filterWalmartOnly.checked = settings.walmartOnly;
  els.filterInStock.checked = settings.inStockOnly;
  els.filterVariants.checked = settings.includeVariants;
  els.copyDelimiter.value = settings.copyDelimiter || "newline";
  els.toggleBadges.checked = settings.showBadges;
  els.toggleAutoCollect.checked = settings.autoCollect;
}

function bindEvents() {
  els.rescanBtn.addEventListener("click", () => fetchPageItems(true));

  els.tabs.forEach((tab) => {
    tab.addEventListener("click", async () => {
      activeTabMode = tab.dataset.tab;
      els.tabs.forEach((t) => {
        const active = t === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      if (activeTabMode === "session") {
        await loadSessionItems();
      }
      render();
    });
  });

  els.searchInput.addEventListener("input", render);

  els.filterSkipSponsored.addEventListener("change", () => {
    saveSettings({ skipSponsored: els.filterSkipSponsored.checked });
    render();
  });
  els.filterWalmartOnly.addEventListener("change", () => {
    saveSettings({ walmartOnly: els.filterWalmartOnly.checked });
    render();
  });
  els.filterInStock.addEventListener("change", () => {
    saveSettings({ inStockOnly: els.filterInStock.checked });
    render();
  });
  els.filterVariants.addEventListener("change", () => {
    saveSettings({ includeVariants: els.filterVariants.checked });
    render();
  });

  els.copyDelimiter.addEventListener("change", () => {
    saveSettings({ copyDelimiter: els.copyDelimiter.value });
  });

  els.toggleBadges.addEventListener("change", () => {
    saveSettings({ showBadges: els.toggleBadges.checked });
    showToast(els.toggleBadges.checked ? "On-page badges shown" : "On-page badges hidden");
  });

  els.toggleAutoCollect.addEventListener("change", () => {
    saveSettings({ autoCollect: els.toggleAutoCollect.checked });
    showToast(els.toggleAutoCollect.checked ? "Auto-collect enabled" : "Auto-collect paused");
  });

  els.copyAllBtn.addEventListener("click", async () => {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    const text = filtered.map((x) => x.id).join(getDelimiterChar());
    const ok = await copyText(text);
    showToast(
      ok
        ? `Copied ${filtered.length} ID${filtered.length === 1 ? "" : "s"}`
        : "Clipboard copy failed",
      !ok
    );
  });

  async function copyColumn(field, labelSingular, labelPlural) {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    const values = filtered.map((x) => x[field] || "");
    const nonEmptyCount = values.filter(Boolean).length;
    if (nonEmptyCount === 0) {
      showToast(`No ${labelPlural} found to copy`, true);
      return;
    }
    const delim = getDelimiterChar();
    // Preserve blank rows for newline paste so columns align with Copy All IDs in spreadsheets
    const out = delim === "\n" ? values : values.filter(Boolean);
    const ok = await copyText(out.join(delim));
    if (!ok) {
      showToast("Clipboard copy failed", true);
      return;
    }
    const suffix =
      delim === "\n" && nonEmptyCount < filtered.length
        ? ` (${nonEmptyCount}/${filtered.length} aligned)`
        : "";
    showToast(
      `Copied ${nonEmptyCount} ${nonEmptyCount === 1 ? labelSingular : labelPlural}${suffix}`
    );
  }

  els.copyPricesBtn.addEventListener("click", () =>
    copyColumn("price", "price", "prices")
  );

  els.copyBrandsBtn.addEventListener("click", () =>
    copyColumn("brand", "brand", "brands")
  );

  els.exportTxtBtn.addEventListener("click", () => {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    const content = filtered.map((x) => x.id).join("\n") + "\n";
    downloadFile(`walmart-ids-${buildTimestamp()}.txt`, content, "text/plain;charset=utf-8");
    showToast(`Exported ${filtered.length} IDs (TXT)`);
  });

  els.exportCsvBtn.addEventListener("click", () => {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    const header = ["Walmart ID", "Brand", "Title", "Price", "Seller", "Availability", "Sponsored", "Variant", "URL"];
    const rows = filtered.map((item) => [
      item.id,
      item.brand || "",
      item.title || "",
      item.price || "",
      item.seller || "",
      item.availability || "",
      item.isSponsored ? "Yes" : "No",
      item.isVariant ? "Yes" : "No",
      safeItemUrl(item)
    ]);
    // Prepend UTF-8 BOM so Excel opens Unicode titles cleanly
    const csv =
      "\uFEFF" +
      [header, ...rows]
        .map((r) => r.map(escapeCsvCell).join(","))
        .join("\r\n");
    downloadFile(`walmart-ids-${buildTimestamp()}.csv`, csv, "text/csv;charset=utf-8");
    showToast(`Exported ${filtered.length} items (CSV)`);
  });

  els.saveSessionBtn.addEventListener("click", async () => {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "WMID_MERGE_SESSION",
        items: filtered
      });
      await loadSessionItems();
      render();
      if (res?.ok) {
        const suffix = res.capReached ? " (session limit reached)" : "";
        showToast(`Saved (${res.added} new · ${res.total} total)${suffix}`);
      } else {
        showToast("Could not save session", true);
      }
    } catch (_) {
      showToast("Could not save session", true);
    }
  });

  els.clearSessionBtn.addEventListener("click", async () => {
    if (!sessionItems.length) return;
    try {
      await chrome.storage.local.set({ sessionItems: {} });
      sessionItems = [];
      render();
      showToast("Session cleared");
    } catch (_) {
      showToast("Failed to clear session", true);
    }
  });
}

async function init() {
  try {
    const manifest = chrome.runtime.getManifest();
    if (els.versionBadge && manifest?.version) {
      els.versionBadge.textContent = `v${manifest.version}`;
    }
  } catch (_) {}

  try {
    const stored = await chrome.storage.local.get("settings");
    if (stored.settings) {
      settings = { ...DEFAULT_SETTINGS, ...stored.settings };
    }
  } catch (_) {}

  syncControlsFromSettings();
  bindEvents();

  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (_) {}
  currentTab = tab || null;
  isWalmartTab = isWalmartUrl(tab?.url);

  await loadSessionItems();

  if (!isWalmartTab && sessionItems.length > 0) {
    activeTabMode = "session";
    els.tabs.forEach((t) => {
      const active = t.dataset.tab === "session";
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", String(active));
    });
  }

  await fetchPageItems(false);
}

init();
