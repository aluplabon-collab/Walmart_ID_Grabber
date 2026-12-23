// Background service worker for Walmart ID Grabber
// Maintains extension action badge count and deduplicated session storage.

const MAX_SESSION_ITEMS = 10000;
const NUMERIC_ID_REGEX = /^\d{5,15}$/;

const DEFAULT_SETTINGS = {
  showBadges: true,
  autoCollect: false,
  skipSponsored: false,
  walmartOnly: false,
  inStockOnly: false,
  includeVariants: false,
  copyDelimiter: "newline"
};

function sanitizeUrl(rawUrl, id) {
  if (typeof rawUrl === "string") {
    try {
      const u = new URL(rawUrl);
      if (
        u.protocol === "https:" &&
        (u.hostname === "www.walmart.com" || u.hostname === "walmart.com") &&
        u.pathname.includes("/ip/")
      ) {
        return `https://www.walmart.com${u.pathname}`;
      }
    } catch (_) {}
  }
  return `https://www.walmart.com/ip/${id}`;
}

function sanitizeItem(item) {
  if (!item || typeof item !== "object") return null;
  const id = String(item.id || "").trim();
  if (!NUMERIC_ID_REGEX.test(id)) return null;
  return {
    id,
    brand: typeof item.brand === "string" ? item.brand.slice(0, 100) : "",
    title: typeof item.title === "string" ? item.title.slice(0, 300) : "",
    price: typeof item.price === "string" ? item.price.slice(0, 32) : "",
    seller: typeof item.seller === "string" ? item.seller.slice(0, 100) : "",
    availability: typeof item.availability === "string" ? item.availability.slice(0, 40) : "",
    url: sanitizeUrl(item.url, id),
    isSponsored: Boolean(item.isSponsored),
    isVariant: Boolean(item.isVariant),
    source: typeof item.source === "string" ? item.source.slice(0, 20) : "dom"
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await chrome.storage.local.get(["settings", "sessionItems"]);
    const mergedSettings = { ...DEFAULT_SETTINGS, ...(existing.settings || {}) };
    const updates = { settings: mergedSettings };
    if (!existing.sessionItems || typeof existing.sessionItems !== "object") {
      updates.sessionItems = {};
    }
    await chrome.storage.local.set(updates);
  } catch (err) {
    console.warn("[Walmart ID Grabber] Failed to initialize defaults:", err);
  }
});

function setTabBadge(tabId, count) {
  if (typeof tabId !== "number" || tabId < 0) return;
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const text = safeCount > 0 ? (safeCount > 999 ? "999+" : String(safeCount)) : "";
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#0071CE" }).catch(() => {});
  if (chrome.action.setBadgeTextColor) {
    chrome.action.setBadgeTextColor({ tabId, color: "#FFFFFF" }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "WMID_UPDATE_BADGE") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      setTabBadge(tabId, message.count || 0);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "WMID_MERGE_SESSION") {
    const incoming = Array.isArray(message.items) ? message.items : [];
    (async () => {
      try {
        const { sessionItems = {} } = await chrome.storage.local.get("sessionItems");
        const safeMap = sessionItems && typeof sessionItems === "object" ? sessionItems : {};
        let currentTotal = Object.keys(safeMap).length;
        let added = 0;
        let capReached = false;

        for (const raw of incoming) {
          const item = sanitizeItem(raw);
          if (!item) continue;
          const prev = safeMap[item.id];
          if (!prev) {
            if (currentTotal >= MAX_SESSION_ITEMS) {
              capReached = true;
              continue;
            }
            safeMap[item.id] = {
              ...item,
              collectedAt: Date.now()
            };
            added++;
            currentTotal++;
          } else {
            safeMap[item.id] = {
              ...prev,
              brand: item.brand || prev.brand || "",
              title: item.title || prev.title,
              price: item.price || prev.price,
              seller: item.seller || prev.seller,
              availability: item.availability || prev.availability,
              url: item.url.length > (prev.url || "").length ? item.url : prev.url,
              isSponsored: Boolean(prev.isSponsored) && Boolean(item.isSponsored),
              isVariant: Boolean(prev.isVariant) && Boolean(item.isVariant)
            };
          }
        }

        await chrome.storage.local.set({ sessionItems: safeMap });
        sendResponse({ ok: true, added, total: currentTotal, capReached });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  return false;
});
