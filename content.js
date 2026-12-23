(() => {
  if (window.__WMID_GRABBER_LOADED__) return;
  window.__WMID_GRABBER_LOADED__ = true;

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
  let extractedMap = new Map(); // id -> item object
  let mainPdpId = null;
  const initialUrl = location.href;
  let lastUrl = location.href;
  let pdpDismissedForUrl = null;
  let scanTimer = null;
  let isScanning = false;
  let lastBadgeCount = -1;
  let lastAutoCollectSig = "";
  let domObserver = null;
  let urlPollInterval = null;
  let isDestroyed = false;

  const IP_REGEX = /\/ip\/(?:[^/?#]+\/)?(\d{5,15})(?=[/?#]|$)/i;
  const NUMERIC_ID_REGEX = /^\d{5,15}$/;

  // ------------------------------------------------------------
  // Runtime lifecycle safety (prevents MV3 invalidated-context errors)
  // ------------------------------------------------------------
  function isContextValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function destroy() {
    if (isDestroyed) return;
    isDestroyed = true;
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    if (urlPollInterval) {
      clearInterval(urlPollInterval);
      urlPollInterval = null;
    }
  }

  function safeSendMessage(payload) {
    if (!isContextValid()) {
      destroy();
      return;
    }
    try {
      const maybePromise = chrome.runtime.sendMessage(payload);
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {});
      }
    } catch (_) {
      destroy();
    }
  }

  // ------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------
  function cleanText(val) {
    if (typeof val !== "string") return "";
    return val.replace(/\s+/g, " ").trim();
  }

  function getUrlKey(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return u.origin + u.pathname + u.search;
    } catch (_) {
      return String(rawUrl || "");
    }
  }

  const initialUrlKey = getUrlKey(initialUrl);

  function formatPrice(raw) {
    if (raw === null || raw === undefined || raw === "") return "";
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return `$${raw.toFixed(2)}`;
    }
    const str = String(raw).trim();
    if (!str) return "";
    if (/^\$?\s*\d{1,5}(?:,\d{3})*\.\d$/.test(str)) {
      const cleaned = str.replace(/^\$\s*/, "");
      return `$${cleaned}0`;
    }
    if (str.startsWith("$")) return str.slice(0, 32);
    const match = str.match(/\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?/);
    if (!match) return str.slice(0, 32);
    const num = match[0];
    return /\.\d$/.test(num) ? `$${num}0` : `$${num}`;
  }

  function extractIdFromUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;

    // Direct /ip/ match
    const direct = rawUrl.match(IP_REGEX);
    if (direct) return direct[1];

    // Check wrapped redirect query params (e.g. sponsored /sp/track?rd=...)
    try {
      const parsed = new URL(rawUrl, location.origin);
      const redirectKeys = ["rd", "redirect", "url", "u", "dest", "target"];
      for (const key of redirectKeys) {
        const val = parsed.searchParams.get(key);
        if (!val) continue;
        let decoded = val;
        try {
          decoded = decodeURIComponent(val);
        } catch (_) {}
        const nested = decoded.match(IP_REGEX);
        if (nested) return nested[1];
        try {
          const twice = decodeURIComponent(decoded);
          const nested2 = twice.match(IP_REGEX);
          if (nested2) return nested2[1];
        } catch (_) {}
      }
      for (const param of ["usItemId", "itemId", "selectedItemId"]) {
        const v = parsed.searchParams.get(param);
        if (v && NUMERIC_ID_REGEX.test(v)) return v;
      }
    } catch (_) {}

    return null;
  }

  function buildCanonicalUrl(id, rawUrl) {
    if (rawUrl && typeof rawUrl === "string") {
      try {
        const u = new URL(rawUrl, "https://www.walmart.com");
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

  function isSponsoredUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    return /\/sp\/track\b/i.test(rawUrl) || /[?&]athsp=/i.test(rawUrl) || /[?&]adUid=/i.test(rawUrl);
  }

  function detectCardSponsored(el, href) {
    if (isSponsoredUrl(href)) return true;
    if (!el) return false;
    const autoId = el.getAttribute("data-automation-id") || "";
    if (autoId.toLowerCase().includes("sponsored")) return true;
    const text = el.innerText || "";
    if (/\bSponsored\b/i.test(text.slice(0, 140))) return true;
    return false;
  }

  function normalizeAvailability(raw) {
    if (!raw) return "";
    const s = String(raw).toUpperCase();
    if (s.includes("OUT_OF_STOCK") || s.includes("OUT OF STOCK") || s === "UNAVAILABLE") return "Out of stock";
    if (s.includes("IN_STOCK") || s.includes("IN STOCK") || s === "AVAILABLE") return "In stock";
    if (s.includes("LIMITED")) return "Limited stock";
    return cleanText(String(raw)).replace(/_/g, " ").slice(0, 40);
  }

  function normalizeSeller(sellerName, sellerType) {
    const name = cleanText(sellerName || "");
    const type = cleanText(sellerType || "").toUpperCase();
    if (/walmart/i.test(name) || type === "INTERNAL") {
      return name || "Walmart.com";
    }
    if (name) return name.slice(0, 100);
    if (type === "EXTERNAL") return "3rd-party seller";
    return "";
  }

  let knownBrands = new Set(); // Official brand names collected from Walmart facets/items

  function normalizeBrand(raw) {
    if (!raw) return "";
    if (typeof raw === "object") {
      return normalizeBrand(raw.name || raw.displayName || "");
    }
    const str = cleanText(String(raw)).replace(/^brand:\s*/i, "");
    if (!str || /^https?:\/\//i.test(str) || str.length < 2) return "";
    return str.slice(0, 100);
  }

  function extractBrandFromNode(node) {
    if (!node || typeof node !== "object") return "";
    return (
      normalizeBrand(node.brandName) ||
      normalizeBrand(node.brand) ||
      normalizeBrand(node.primaryBrand) ||
      normalizeBrand(node.basic?.brand) ||
      normalizeBrand(node.product?.brand) ||
      normalizeBrand(node.productAttributes?.brand) ||
      normalizeBrand(node.manufacturerName) ||
      ""
    );
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  const GENERIC_BRAND_WORDS = new Set([
    "all", "now", "one", "two", "the", "and", "for", "with", "new", "free",
    "plus", "pure", "best", "good", "real", "big", "mini", "pro", "max",
    "gold", "blue", "red", "green", "black", "white", "easy", "fast",
    "fresh", "hot", "cold", "kids", "men", "women", "home", "life", "time",
    "value", "great", "family", "original", "simple", "smart", "total",
    "select", "choice", "daily", "basic", "basics", "natural", "organic"
  ]);

  function addKnownBrand(set, raw) {
    const b = normalizeBrand(raw);
    if (!b || b.length < 2 || b.length > 60) return;
    set.add(b);
  }

  function collectFacetBrands(root, set) {
    if (!root || typeof root !== "object") return;

    const visited = new WeakSet();
    const MAX_FACET_NODES = 15000;
    let count = 0;

    function extractFacetValues(facet) {
      const arrays = [facet.values, facet.options, facet.items, facet.list, facet.facets];
      for (const arr of arrays) {
        if (!Array.isArray(arr)) continue;
        for (const v of arr) {
          if (typeof v === "string") {
            addKnownBrand(set, v);
          } else if (v && typeof v === "object") {
            addKnownBrand(set, v.name || v.displayName || v.title || v.label || v.value);
          }
        }
      }
    }

    function walkFacets(node, depth) {
      if (!node || typeof node !== "object" || depth > 18 || count > MAX_FACET_NODES) return;
      if (visited.has(node)) return;
      visited.add(node);
      count++;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walkFacets(node[i], depth + 1);
          if (count > MAX_FACET_NODES) break;
        }
        return;
      }

      const type = String(node.type || node.identifier || node.id || node.facetId || node.key || "").toLowerCase();
      const name = String(node.name || node.displayName || node.title || node.label || "").trim().toLowerCase();
      if (
        type === "brand" ||
        type === "facet_brand" ||
        type.endsWith(":brand") ||
        name === "brand" ||
        name === "brands"
      ) {
        extractFacetValues(node);
      }

      // Catch individual pills/filters encoded as "brand:Great Value" or "brand%3AGreat+Value"
      for (const k of ["id", "query", "url", "facet", "seoValue", "value"]) {
        const val = node[k];
        if (typeof val === "string" && /brand(?:%3A|:)/i.test(val)) {
          const m = val.match(/brand(?:%3A|:)([^&,;]+)/i);
          if (m) {
            try {
              const decoded = decodeURIComponent(m[1].replace(/\+/g, " "));
              addKnownBrand(set, decoded);
            } catch (_) {}
          }
        }
      }

      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        if (
          key === "reviews" ||
          key === "customerReviews" ||
          key === "seo" ||
          key === "header" ||
          key === "footer" ||
          key === "itemStacks"
        ) {
          continue;
        }
        const child = node[key];
        if (child && typeof child === "object") {
          walkFacets(child, depth + 1);
        }
      }
    }

    walkFacets(root, 0);
  }

  function collectDomBrandFilters(set) {
    // Only inspect links/inputs explicitly tied to Walmart's Brand facet filter
    const brandLinks = document.querySelectorAll('a[href*="/brand/"]');
    for (const a of brandLinks) {
      if (a.closest(".wmid-badge, .wmid-pdp-panel, header, nav, footer")) continue;
      addKnownBrand(set, a.textContent || "");
    }
    const brandInputs = document.querySelectorAll(
      '[href*="facet="][href*="brand%3A"], [href*="facet="][href*="brand:"]'
    );
    for (const el of brandInputs) {
      const href = el.getAttribute("href") || "";
      const match = href.match(/brand(?:%3A|:)([^&]+)/i);
      if (match) {
        try {
          addKnownBrand(set, decodeURIComponent(match[1].replace(/\+/g, " ")));
        } catch (_) {}
      }
    }
  }

  function matchBrandFromTitle(title, sortedBrands) {
    if (!title || sortedBrands.length === 0) return "";
    // Strip leading pack prefix like "(2 pack) ", "2-Pack ", "Pack of 4 "
    const stripped = title
      .replace(/^(?:\(\s*\d+\s*[- ]?(?:pack|pk|ct|count)\s*\)|\d+\s*[- ]?(?:pack|pk|ct|count)|pack\s+of\s+\d+)\s+/i, "")
      .trim();

    // Pass 1: match at the start of the title (highest precision)
    for (const brand of sortedBrands) {
      const lower = brand.toLowerCase();
      if (GENERIC_BRAND_WORDS.has(lower)) continue;
      const re = new RegExp(`^${escapeRegex(brand)}(?:\\b|[\\s,'’®™!-])`, "i");
      if (re.test(stripped) || re.test(title)) {
        return brand;
      }
    }

    // Pass 2: multi-word or distinctive (4+ char) brand anywhere in title
    for (const brand of sortedBrands) {
      const lower = brand.toLowerCase();
      if (GENERIC_BRAND_WORDS.has(lower)) continue;
      if (!/\s/.test(brand) && brand.length < 4) continue;
      const re = new RegExp(`\\b${escapeRegex(brand)}\\b`, "i");
      if (re.test(stripped)) {
        return brand;
      }
    }

    return "";
  }

  // Well-known multi-word brand prefixes used ONLY as a fallback when Walmart omits brand metadata
  const KNOWN_MULTI_WORD_BRANDS = [
    "Better Homes & Gardens", "Birds Eye Voila!", "Birds Eye", "Ben's Original",
    "Great Value", "Freshness Guaranteed", "Sam's Choice", "Member's Mark",
    "Kirkland Signature", "Parent's Choice", "Spring Valley", "Ozark Trail",
    "Time and Tru", "No Boundaries", "Wonder Nation", "Old El Paso",
    "Betty Crocker", "Nature Valley", "Hidden Valley", "Sweet Baby Ray's",
    "Marie Callender's", "Healthy Choice", "Lean Cuisine", "Hillshire Farm",
    "Oscar Mayer", "Jimmy Dean", "Chef Boyardee", "Hamburger Helper",
    "Core Power", "Optimum Nutrition", "Best Foods", "Kid Cuisine",
    "Boston Market", "Smart Ones", "Saffron Road", "Michael Angelo's",
    "Foster Farms", "Barber Foods", "Van de Kamp's", "Farm Rich",
    "TGI Fridays", "White Castle", "State Fair", "Hebrew National",
    "Ball Park", "Hot Pockets", "Bagel Bites", "El Monterey",
    "Red Baron", "Green Giant", "Del Monte", "Bumble Bee",
    "Chicken of the Sea", "Hormel Compleats", "Dinty Moore",
    "Top Ramen", "Cup Noodles", "General Mills", "Uncle Ben's",
    "Trader Joe's", "Kraft Mac & Cheese", "Stouffer's", "Annie's",
    "Amy's", "Jimmy Dean", "Jack Link's", "Sara Lee", "Pepperidge Farm",
    "Nature's Own", "Dave's Killer Bread", "Thomas'", "Bob's Red Mill",
    "Simply Orange", "Minute Maid", "Tropicana", "Ocean Spray",
    "Blue Diamond", "Planters", "Snyder's of Hanover", "Cape Cod",
    "Kettle Brand", "Smartfood", "Frito-Lay", "Mountain Dew",
    "Coca-Cola", "Dr Pepper", "Monster Energy", "Red Bull"
  ].sort((a, b) => b.length - a.length);

  const TITLE_NON_BRAND_FIRST_WORDS = new Set([
    ...GENERIC_BRAND_WORDS,
    "men", "men's", "mens", "women", "women's", "womens", "kids", "kids'",
    "baby", "toddler", "boys", "girls", "adult", "unisex", "youth",
    "pack", "set", "lot", "pair", "bundle", "bulk", "variety", "assorted",
    "combo", "multi", "twin", "single", "double", "triple", "case", "box",
    "frozen", "canned", "dried", "baked", "grilled", "roasted", "fried",
    "smoked", "sliced", "diced", "chopped", "shredded", "crushed", "ground",
    "spicy", "mild", "sweet", "sour", "salty", "creamy", "crispy", "crunchy",
    "classic", "traditional", "homestyle", "deluxe", "premium", "extra",
    "super", "ultra", "mega", "jumbo", "giant", "large", "medium", "small",
    "tiny", "long", "short", "tall", "wide", "heavy", "light", "lite",
    "low", "high", "zero", "sugar", "fat", "gluten", "dairy", "keto",
    "vegan", "vegetarian", "kosher", "halal", "non", "all", "ready",
    "instant", "quick", "microwave", "oven", "air", "slow", "pre",
    "chef", "great", "good", "best", "top", "new", "save", "price",
    "deal", "value", "sale", "rollback", "clearance", "limited", "special",
    "in", "on", "at", "by", "from", "with", "no", "non", "the", "a", "an",
    "1", "2", "3", "4", "5", "6", "8", "10", "12", "16", "20", "24", "30"
  ]);

  function stripTitleLeadingNoise(title) {
    let s = cleanText(title || "");
    // Repeatedly strip common Walmart promo/pack prefixes
    let prev;
    do {
      prev = s;
      s = s
        .replace(/^(?:in\s+[\dk+]+\+?\s+people'?s\s+carts?|best\s*seller|overall\s*pick|popular\s*pick|rollback|reduced\s*price|sponsored|clearance|new\s*arrival)[,:\s-]+/i, "")
        .replace(/^(?:\(\s*\d+\s*[- ]?(?:pack|pk|ct|count)\s*\)|\d+\s*[- ]?(?:pack|pk|ct|count)|pack\s+of\s+\d+)\s+/i, "")
        .trim();
    } while (s !== prev);
    return s;
  }

  function inferBrandFromTitle(title) {
    const cleaned = stripTitleLeadingNoise(title);
    if (!cleaned) return "";

    // 1. Known multi-word brand prefixes
    for (const b of KNOWN_MULTI_WORD_BRANDS) {
      const re = new RegExp(`^${escapeRegex(b)}(?:\\b|[\\s,'’®™!-])`, "i");
      if (re.test(cleaned)) return b;
    }

    // 2. Leading capitalized brand token (handles possessives like "Stouffer's", "Kellogg's", "On-Cor", "Onn.")
    const tokenMatch = cleaned.match(/^([A-Z][A-Za-z0-9&'’.\-!]{1,24})(?=\s|$|,)/);
    if (!tokenMatch) return "";
    const token = tokenMatch[1].replace(/[,:;]+$/, "");
    const lower = token.toLowerCase().replace(/[.’'!]+$/, "");
    if (token.length < 2 || TITLE_NON_BRAND_FIRST_WORDS.has(lower) || TITLE_NON_BRAND_FIRST_WORDS.has(token.toLowerCase())) {
      return "";
    }
    // Reject pure numbers or units
    if (/^\d+(?:oz|lb|ct|pk|g|mg|ml|l|in|ft)?$/i.test(token)) return "";
    return token;
  }

  function enrichMissingBrands(map, brandSet) {
    const sorted = brandSet && brandSet.size > 0
      ? Array.from(brandSet).sort((a, b) => b.length - a.length)
      : [];

    for (const item of map.values()) {
      if (item.brand) continue;
      if (sorted.length > 0) {
        const matched = matchBrandFromTitle(item.title, sorted);
        if (matched) {
          item.brand = matched;
          continue;
        }
      }
      const inferred = inferBrandFromTitle(item.title);
      if (inferred) {
        item.brand = inferred;
      }
    }
  }

  function isWalmartSeller(seller) {
    if (!seller) return false;
    return /\bwalmart\b/i.test(seller);
  }

  function mergeItem(map, incoming) {
    if (!incoming || !incoming.id || !NUMERIC_ID_REGEX.test(String(incoming.id))) return;
    const id = String(incoming.id);
    const url = buildCanonicalUrl(id, incoming.url);
    const incomingBrand = normalizeBrand(incoming.brand);
    const prev = map.get(id);
    if (!prev) {
      map.set(id, {
        id,
        brand: incomingBrand,
        title: cleanText(incoming.title || "").slice(0, 300),
        price: formatPrice(incoming.price),
        seller: cleanText(incoming.seller || "").slice(0, 100),
        availability: normalizeAvailability(incoming.availability),
        url,
        isSponsored: Boolean(incoming.isSponsored),
        isVariant: Boolean(incoming.isVariant),
        source: incoming.source || "dom"
      });
      return;
    }

    const prevPrice = prev.price || "";
    const nextPrice = formatPrice(incoming.price);
    let resolvedPrice = prevPrice || nextPrice;
    if (prevPrice && nextPrice) {
      const prevHasDot = /\.\d{2}\b/.test(prevPrice);
      const nextHasDot = /\.\d{2}\b/.test(nextPrice);
      // Prefer structured __NEXT_DATA__ price or a decimal price over a non-decimal DOM fallback
      if (incoming.source === "next_data" && prev.source !== "next_data") {
        resolvedPrice = nextPrice;
      } else if (!prevHasDot && nextHasDot) {
        resolvedPrice = nextPrice;
      }
    }

    let resolvedBrand = prev.brand || incomingBrand;
    if (prev.brand && incomingBrand && incoming.source === "next_data" && prev.source !== "next_data") {
      resolvedBrand = incomingBrand;
    }

    map.set(id, {
      id,
      brand: resolvedBrand,
      title: prev.title || cleanText(incoming.title || "").slice(0, 300),
      price: resolvedPrice,
      seller: prev.seller || cleanText(incoming.seller || "").slice(0, 100),
      availability: prev.availability || normalizeAvailability(incoming.availability),
      url: prev.url.length > url.length ? prev.url : url,
      isSponsored: prev.isSponsored && Boolean(incoming.isSponsored),
      isVariant: prev.isVariant && Boolean(incoming.isVariant),
      source: prev.source === "next_data" ? prev.source : (incoming.source || prev.source)
    });
  }

  async function copyToClipboard(text) {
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
        ta.style.opacity = "0";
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

  function stopBubble(e) {
    e.stopPropagation();
  }

  // ------------------------------------------------------------
  // Source 1: __NEXT_DATA__ structured JSON
  // ------------------------------------------------------------
  function parseNextData(map) {
    const script = document.getElementById("__NEXT_DATA__");
    if (!script || !script.textContent) return null;

    let data;
    try {
      data = JSON.parse(script.textContent);
    } catch (_) {
      return null;
    }

    let detectedPdpId = null;

    try {
      const product = data?.props?.pageProps?.initialData?.data?.product;
      if (product?.usItemId && NUMERIC_ID_REGEX.test(String(product.usItemId))) {
        detectedPdpId = String(product.usItemId);
        mergeItem(map, {
          id: detectedPdpId,
          brand: product.brandName || product.brand,
          title: product.name,
          price:
            product.priceInfo?.currentPrice?.priceString ||
            product.priceInfo?.currentPrice?.price,
          seller: normalizeSeller(product.sellerDisplayName || product.sellerName, product.sellerType),
          availability: product.availabilityStatus,
          url: product.canonicalUrl,
          isSponsored: false,
          isVariant: false,
          source: "next_data"
        });

        const variantsMap = product.variantsMap;
        if (variantsMap && typeof variantsMap === "object") {
          for (const key of Object.keys(variantsMap)) {
            const v = variantsMap[key];
            if (v?.usItemId && NUMERIC_ID_REGEX.test(String(v.usItemId))) {
              const vid = String(v.usItemId);
              if (vid !== detectedPdpId) {
                mergeItem(map, {
                  id: vid,
                  brand: v.brandName || v.brand || product.brandName || product.brand,
                  title: v.name || product.name,
                  price: v.priceInfo?.currentPrice?.priceString || v.priceInfo?.currentPrice?.price,
                  seller: normalizeSeller(v.sellerName || product.sellerDisplayName, v.sellerType),
                  availability: v.availabilityStatus,
                  url: v.productPageUrl || product.canonicalUrl,
                  isSponsored: false,
                  isVariant: true,
                  source: "next_data"
                });
              }
            }
          }
        }
      }
    } catch (_) {}

    const searchResult = data?.props?.pageProps?.initialData?.searchResult;
    // Recursively harvest official Brand facets anywhere in pageProps
    if (data?.props?.pageProps) {
      collectFacetBrands(data.props.pageProps, knownBrands);
    }

    // Directly extract searchResult.itemStacks first so MAX_NODES never truncates them
    if (searchResult && Array.isArray(searchResult.itemStacks)) {
      for (const stack of searchResult.itemStacks) {
        const items = stack?.items;
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const idVal = item.usItemId || item.itemId || item.id;
          if (!idVal || !NUMERIC_ID_REGEX.test(String(idVal))) continue;
          const itemBrand = extractBrandFromNode(item);
          if (itemBrand) addKnownBrand(knownBrands, itemBrand);
          mergeItem(map, {
            id: String(idVal),
            brand: itemBrand,
            title: item.name || item.title || "",
            price:
              item.priceInfo?.currentPrice?.priceString ||
              item.priceInfo?.currentPrice?.price ||
              item.priceInfo?.linePrice ||
              item.priceInfo?.itemPrice ||
              (typeof item.price === "object" ? item.price?.priceString || item.price?.price : item.price),
            seller: normalizeSeller(
              item.sellerDisplayName || item.sellerName,
              item.sellerType
            ),
            availability: item.availabilityStatusV2?.value || item.availabilityStatus,
            url: item.canonicalUrl || item.productPageUrl || "",
            isSponsored: Boolean(item.isSponsoredFlag || item.sponsoredProduct),
            isVariant: false,
            source: "next_data"
          });
        }
      }
    }

    const visited = new WeakSet();
    const MAX_NODES = 18000;
    let count = 0;

    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 22 || count > MAX_NODES) return;
      if (visited.has(node)) return;
      visited.add(node);
      count++;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
          if (count > MAX_NODES) break;
        }
        return;
      }

      const candidateId = node.usItemId || node.itemId;
      if (
        candidateId &&
        NUMERIC_ID_REGEX.test(String(candidateId)) &&
        (node.name || node.title || node.canonicalUrl || node.priceInfo || node.price !== undefined)
      ) {
        const idStr = String(candidateId);
        const isLikelyVariant = Boolean(
          detectedPdpId && idStr !== detectedPdpId && (node.variants || node.selected === false)
        );
        const nodeBrand = extractBrandFromNode(node);
        if (nodeBrand) addKnownBrand(knownBrands, nodeBrand);
        mergeItem(map, {
          id: idStr,
          brand: nodeBrand,
          title: node.name || node.title || "",
          price:
            node.priceInfo?.currentPrice?.priceString ||
            node.priceInfo?.currentPrice?.price ||
            node.priceInfo?.linePrice ||
            node.priceInfo?.itemPrice ||
            (typeof node.price === "object" ? node.price?.priceString || node.price?.price : node.price),
          seller: normalizeSeller(node.sellerDisplayName || node.sellerName, node.sellerType),
          availability: node.availabilityStatusV2?.value || node.availabilityStatus,
          url: node.canonicalUrl || node.productPageUrl || "",
          isSponsored: Boolean(node.isSponsoredFlag || node.sponsoredProduct),
          isVariant: isLikelyVariant,
          source: "next_data"
        });
      }

      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        if (
          key === "reviews" ||
          key === "customerReviews" ||
          key === "seo" ||
          key === "header" ||
          key === "footer" ||
          key === "ads" ||
          (key === "modules" && depth > 8)
        ) {
          continue;
        }
        const val = node[key];
        if (val && typeof val === "object") {
          walk(val, depth + 1);
        }
      }
    }

    const searchRoot = data?.props?.pageProps?.initialData?.searchResult || data?.props?.pageProps?.initialData;
    if (searchRoot) walk(searchRoot, 0);

    return detectedPdpId;
  }

  // ------------------------------------------------------------
  // Source 2: DOM scanning (listing cards, links, data attributes)
  // ------------------------------------------------------------
  function getCardTitle(card, anchor) {
    const titleEl = card?.querySelector(
      '[data-automation-id="product-title"], h3, h2, [class*="lh-title"]'
    );
    if (titleEl?.textContent) return cleanText(titleEl.textContent).slice(0, 300);
    const rawFallback = cleanText(
      anchor?.getAttribute("aria-label") || anchor?.textContent || ""
    );
    if (rawFallback.length > 3) {
      // Strip trailing ", Price $40.96" from screen-reader link summaries
      const cleaned = rawFallback.replace(/,?\s*\bPrice\s*\$\s*\d{1,5}(?:,\d{3})*(?:\.\d{2})?\b.*$/i, "").trim();
      return (cleaned || rawFallback).slice(0, 300);
    }
    return "";
  }

  function isStrikethroughElement(el, boundary) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const tag = cur.tagName;
      if (tag === "S" || tag === "DEL" || tag === "STRIKE") return true;
      const cls = typeof cur.className === "string" ? cur.className : "";
      if (/\bstrike\b/i.test(cls)) return true;
      try {
        const style = window.getComputedStyle(cur);
        if (style?.textDecorationLine?.includes("line-through")) return true;
      } catch (_) {}
      if (cur === boundary) break;
      cur = cur.parentElement;
    }
    return false;
  }

  function extractPriceTokens(root, boundary, skipStrikethrough = true) {
    const tokens = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (skipStrikethrough && isStrikethroughElement(parent, boundary)) continue;
      const text = cleanText(node.nodeValue || "");
      if (text) tokens.push(text);
    }
    return tokens;
  }

  function reconstructPriceFromParts(parts) {
    if (!Array.isArray(parts) || parts.length === 0) return "";

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      // Ignore strikethrough / "Was" price segments (unless the same token also holds current/now price)
      if (/\bwas\b/i.test(p)) {
        const currentInSame = p.match(
          /(?:current\s+price(?:\s+is)?|now)\s*(?:from\s*)?(\$\s*\d{1,5}(?:,\d{3})*\.\d{2})\b/i
        );
        if (currentInSame) return formatPrice(currentInSame[1].replace(/\s+/g, ""));
        if (/\$\s*\d/.test(p)) continue;
        while (i + 1 < parts.length && /^[\d$.,]+$/.test(parts[i + 1])) i++;
        continue;
      }

      // Token already contains a complete decimal price like "$3.50" or "Now $3.50"
      const fullDec = p.match(/\$\s*(\d{1,5}(?:,\d{3})*\.\d{2})\b/);
      if (fullDec) return `$${fullDec[1]}`;

      // Standalone "$" token followed by split dollars and cents spans
      if (p === "$") {
        const next = parts[i + 1] || "";
        const next2 = parts[i + 2] || "";
        const next3 = parts[i + 3] || "";

        if (/^\d{1,5}(?:,\d{3})*\.\d{2}$/.test(next)) {
          return `$${next}`;
        }
        if (/^\d{1,5}(?:,\d{3})*$/.test(next)) {
          if (next2 === "." && /^\d{2}$/.test(next3)) {
            return `$${next}.${next3}`;
          }
          if (/^\d{2}$/.test(next2)) {
            return `$${next}.${next2}`;
          }
          return `$${next}`;
        }
        continue;
      }

      // Dollar sign attached to dollars (e.g. "$3" or "Now $3"), cents in next token ("50")
      const dollarOnly = p.match(/\$\s*(\d{1,5}(?:,\d{3})*)$/);
      if (dollarOnly) {
        const dollars = dollarOnly[1];
        const next = parts[i + 1] || "";
        const next2 = parts[i + 2] || "";
        if (next === "." && /^\d{2}$/.test(next2)) {
          return `$${dollars}.${next2}`;
        }
        if (/^\d{2}$/.test(next)) {
          return `$${dollars}.${next}`;
        }
        return `$${dollars}`;
      }
    }

    return "";
  }

  function getCardPrice(card, anchor) {
    if (!card && !anchor) return "";
    const priceEl = card?.querySelector('[data-automation-id="product-price"]') || null;
    const itemPropEl =
      priceEl?.querySelector('[itemprop="price"]') ||
      card?.querySelector('[itemprop="price"]') ||
      null;

    // 1. Prefer structured microdata attribute (e.g. content="3.50")
    if (itemPropEl) {
      const contentAttr = cleanText(itemPropEl.getAttribute("content") || "");
      if (contentAttr && /^\$?\s*\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?$/.test(contentAttr)) {
        return formatPrice(contentAttr);
      }
    }

    const containers = [];
    if (priceEl) containers.push(priceEl);
    if (itemPropEl && itemPropEl !== priceEl) containers.push(itemPropEl);

    for (const container of containers) {
      const text = cleanText(container.textContent || "");

      // 2. Match explicit screen-reader / current price WITH decimals (avoids "Now $350" & "Was $4.12")
      const currentMatch = text.match(
        /(?:current\s+price(?:\s+is)?|now)\s*(?:from\s*)?(\$\s*\d{1,5}(?:,\d{3})*\.\d{2})\b/i
      );
      if (currentMatch) return formatPrice(currentMatch[1].replace(/\s+/g, ""));

      // 3. Reconstruct from Walmart's split visual spans (e.g. <span>$</span><span>3</span><span>50</span>)
      const visualBlocks = container.querySelectorAll('[aria-hidden="true"]');
      for (const block of visualBlocks) {
        if (isStrikethroughElement(block, container)) continue;
        const blockText = cleanText(block.textContent || "");
        if (/\bwas\b/i.test(blockText)) continue;
        const directDec = blockText.match(/\$\s*(\d{1,5}(?:,\d{3})*\.\d{2})\b/);
        if (directDec) return formatPrice(directDec[1]);

        const tokens = extractPriceTokens(block, container, true);
        const reconstructed = reconstructPriceFromParts(tokens);
        if (reconstructed) return reconstructed;
      }

      // 4. Reconstruct from non-strikethrough text nodes directly inside the price container
      const allTokens = extractPriceTokens(container, container, true);
      const fromContainer = reconstructPriceFromParts(allTokens);
      if (fromContainer) return fromContainer;

      // 5. Fallback: strip "Was $X.XX" and look for any decimal price
      const withoutWas = text.replace(/\bwas\s*\$\s*\d{1,5}(?:,\d{3})*(?:\.\d{2})?/gi, " ");
      const decMatch = withoutWas.match(/\$\s*(\d{1,5}(?:,\d{3})*\.\d{2})\b/);
      if (decMatch) return formatPrice(decMatch[1]);
    }

    // 6. Check screen-reader link text / aria-label (e.g. "..., Price $40.96")
    const linkText = cleanText(
      `${anchor?.getAttribute("aria-label") || ""} ${anchor?.textContent || ""}`
    );
    if (linkText) {
      const explicitLinkPrice = linkText.match(
        /(?:current\s+price(?:\s+is)?(?:\s+now)?|(?<!was\s)\bprice)\s*:?\s*(\$\s*\d{1,5}(?:,\d{3})*(?:\.\d{2})?)\b/i
      );
      if (explicitLinkPrice) return formatPrice(explicitLinkPrice[1].replace(/\s+/g, ""));
    }

    // 7. Card-wide fallback for screen-reader "current price" / "Price $X.XX" text placed outside priceEl
    if (card) {
      const cardText = cleanText(card.textContent || "");
      const srFallback = cardText.match(
        /(?:current\s+price(?:\s+is)?(?:\s+now)?(?:\s+from)?|(?<!was\s)\bprice)\s*:?\s*(\$\s*\d{1,5}(?:,\d{3})*\.\d{2})\b/i
      );
      if (srFallback) return formatPrice(srFallback[1].replace(/\s+/g, ""));
    }

    return "";
  }

  const NON_BRAND_LABELS = /^(?:best\s*seller|overall\s*pick|popular\s*pick|rollback|reduced\s*price|clearance|new\s*arrival|sponsored|options|save\b|subscribe\b|only\s+\d|in\s+\d|add\b|shop\b|pickup|delivery|shipping|sold\s+by|free\s+|walmart\+|now\b|was\b|from\b|more\s+options|out\s+of\s+stock|in\s+stock|arrives\b|today\b|tomorrow\b|each\b|ea\b|\d+\+?\s*bought)/i;

  function isLikelyBrandLabel(text) {
    const t = cleanText(text || "");
    if (!t || t.length < 2 || t.length > 40) return false;
    if (/[$¢%]/.test(t)) return false;
    if (/\b(?:stars?|reviews?|ratings?|carts?|fl\s*oz|count|pack|lb|oz)\b/i.test(t)) return false;
    if (NON_BRAND_LABELS.test(t)) return false;
    if (/^\d[\d.,\s]*$/.test(t)) return false;
    return true;
  }

  function getCardBrand(card) {
    if (!card) return "";
    const selectors = [
      '[data-automation-id="product-brand"]',
      '[data-testid="product-brand"]',
      '[data-testid="product-tile-brand"]',
      '[data-seo-id="brand-name"]',
      '[itemprop="brand"]',
      'a[href*="/brand/"]'
    ];
    for (const sel of selectors) {
      const el = card.querySelector(sel);
      if (!el || el.closest(".wmid-badge, .wmid-pdp-panel, header, nav, footer")) continue;
      const val = normalizeBrand(
        el.getAttribute("content") || el.textContent || ""
      );
      if (val) return val;
    }

    // Check product-title element and adjacent siblings for a distinct short brand label
    const titleEl = card.querySelector('[data-automation-id="product-title"]');
    if (titleEl) {
      // 1. Short bold child element inside product-title (e.g. <span><b>Tyson</b> Country Fried...</span>)
      const firstChild = titleEl.firstElementChild;
      if (firstChild && firstChild.children.length === 0) {
        const childText = cleanText(firstChild.textContent || "");
        const fullText = cleanText(titleEl.textContent || "");
        if (
          childText &&
          fullText.length > childText.length + 3 &&
          isLikelyBrandLabel(childText)
        ) {
          const tag = firstChild.tagName;
          let isBold = tag === "B" || tag === "STRONG";
          if (!isBold) {
            try {
              const fw = parseInt(window.getComputedStyle(firstChild).fontWeight, 10);
              if (fw >= 600) isBold = true;
            } catch (_) {}
          }
          if (isBold) return normalizeBrand(childText);
        }
      }

      // 2. Immediate previous sibling above product-title (skipping our injected badge)
      let prev = titleEl.previousElementSibling;
      let steps = 0;
      while (prev && steps < 2) {
        if (!prev.classList?.contains("wmid-badge")) {
          const text = cleanText(prev.textContent || "");
          if (isLikelyBrandLabel(text)) return normalizeBrand(text);
        }
        prev = prev.previousElementSibling;
        steps++;
      }

      // 3. When Walmart puts only the short brand name inside titleEl itself
      const selfText = cleanText(titleEl.textContent || "");
      if (isLikelyBrandLabel(selfText) && selfText.split(/\s+/).length <= 3) {
        return normalizeBrand(selfText);
      }
    }

    return "";
  }

  function getPdpBrand() {
    const selectors = [
      '[data-seo-id="brand-name"]',
      '[data-testid="product-brand-link"]',
      'main [itemprop="brand"]',
      '[itemprop="brand"]',
      'main a[href*="/brand/"]'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el || el.closest(".wmid-badge, .wmid-pdp-panel, header, nav, footer")) continue;
      const val = normalizeBrand(
        el.getAttribute("content") || el.textContent || ""
      );
      if (val) return val;
    }
    return "";
  }

  function parseJsonLdBrand() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      if (!script.textContent) continue;
      try {
        const parsed = JSON.parse(script.textContent);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const obj of list) {
          if (obj && (obj["@type"] === "Product" || obj.sku || obj.offers) && obj.brand) {
            const b = normalizeBrand(obj.brand);
            if (b) return b;
          }
        }
      } catch (_) {}
    }
    return "";
  }

  function getCardSeller(card) {
    if (!card) return "";
    const text = card.innerText || "";
    const soldMatch =
      text.match(/Sold and shipped by\s+([^\n|·]+)/i) ||
      text.match(/Sold by\s+([^\n|·]+)/i);
    if (soldMatch) return cleanText(soldMatch[1]).slice(0, 60);
    return "";
  }

  function getCardAvailability(card) {
    if (!card) return "";
    const text = card.innerText || "";
    if (/\bOut of stock\b/i.test(text)) return "Out of stock";
    return "";
  }

  function isBadgeableCard(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.closest(".wmid-pdp-panel")) return false;
    if (el.closest("header, nav, footer")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 110 || rect.height < 90) return false;
    return true;
  }

  function countDistinctItemIds(container) {
    const ids = new Set();
    const els = container.querySelectorAll("[data-item-id]");
    for (const el of els) {
      const id = el.getAttribute("data-item-id");
      if (id && NUMERIC_ID_REGEX.test(id)) ids.add(id);
      if (ids.size > 1) return ids.size;
    }
    const links = container.querySelectorAll('a[href*="/ip/"]');
    for (const a of links) {
      const id = extractIdFromUrl(a.getAttribute("href") || "");
      if (id) ids.add(id);
      if (ids.size > 1) return ids.size;
    }
    return ids.size;
  }

  // Walk upward from an anchor or small [data-item-id] node to the full single-product card
  function resolveCardContainer(startEl) {
    if (!startEl) return null;
    if (
      startEl.tagName !== "A" &&
      (startEl.querySelector?.('[data-automation-id="product-price"]') ||
        startEl.querySelector?.('[data-automation-id="product-title"]'))
    ) {
      return startEl;
    }

    let best = startEl.tagName === "A" ? null : startEl;
    let cur = startEl.parentElement;
    for (let depth = 0; depth < 6 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      if (cur.tagName === "MAIN" || cur.tagName === "HEADER" || cur.tagName === "FOOTER") break;
      const idCount = countDistinctItemIds(cur);
      if (idCount > 1) break;
      if (
        cur.querySelector('[data-automation-id="product-price"]') ||
        cur.querySelector('[data-automation-id="product-title"]')
      ) {
        return cur;
      }
      if (!best) best = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function scanDom(map) {
    const cardTargets = [];
    const seenCards = new Set();

    const dataIdEls = document.querySelectorAll("[data-item-id]");
    for (const el of dataIdEls) {
      if (el.closest(".wmid-badge, .wmid-pdp-panel")) continue;
      const id = el.getAttribute("data-item-id");
      if (!id || !NUMERIC_ID_REGEX.test(id)) continue;
      const card = resolveCardContainer(el) || el;
      const anchor =
        (el.tagName === "A" ? el : null) ||
        card.querySelector('a[href*="/ip/"], a[href*="rd="]') ||
        el.closest('a[href*="/ip/"]');
      const href = anchor?.getAttribute("href") || "";
      const isSponsored = detectCardSponsored(card, href);
      mergeItem(map, {
        id,
        brand: getCardBrand(card),
        title: getCardTitle(card, anchor),
        price: getCardPrice(card, anchor),
        seller: getCardSeller(card),
        availability: getCardAvailability(card),
        url: extractIdFromUrl(href) === id ? href : "",
        isSponsored,
        isVariant: false,
        source: "dom"
      });
      if (!seenCards.has(card)) {
        seenCards.add(card);
        cardTargets.push({ el: card, id, isSponsored });
      }
    }

    const anchors = document.querySelectorAll('a[href*="/ip/"], a[href*="/sp/track"], a[href*="rd="]');
    for (const anchor of anchors) {
      if (anchor.closest(".wmid-badge, .wmid-pdp-panel")) continue;
      const href = anchor.getAttribute("href") || "";
      const id = extractIdFromUrl(href);
      if (!id) continue;

      const rawCard =
        anchor.closest('[data-item-id], [role="group"], [data-testid="list-view"], li, article') ||
        anchor;
      const card = resolveCardContainer(rawCard);
      const isSponsored = detectCardSponsored(card || anchor, href);

      mergeItem(map, {
        id,
        brand: getCardBrand(card),
        title: getCardTitle(card, anchor),
        price: getCardPrice(card, anchor),
        seller: getCardSeller(card),
        availability: getCardAvailability(card),
        url: href,
        isSponsored,
        isVariant: false,
        source: "dom"
      });

      const targetEl = card || anchor.parentElement;
      if (targetEl && !seenCards.has(targetEl) && isBadgeableCard(targetEl)) {
        seenCards.add(targetEl);
        cardTargets.push({ el: targetEl, id, isSponsored });
      }
    }

    return cardTargets;
  }

  // ------------------------------------------------------------
  // On-page UI rendering (DOM APIs only — zero innerHTML)
  // ------------------------------------------------------------
  function createBadgeElement(id, item) {
    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "wmid-badge" + (item?.isSponsored ? " wmid-sponsored" : "");
    badge.dataset.wmidBadge = id;
    badge.title = "Click to copy Walmart Item ID";
    badge.setAttribute("aria-label", `Copy Walmart Item ID ${id}`);

    const dot = document.createElement("span");
    dot.className = "wmid-badge-dot";
    dot.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = "wmid-badge-label";
    label.textContent = "ID";

    const idSpan = document.createElement("span");
    idSpan.className = "wmid-badge-id";
    idSpan.textContent = id;

    badge.append(dot, label, idSpan);

    if (item?.isSponsored) {
      const sp = document.createElement("span");
      sp.className = "wmid-badge-tag";
      sp.textContent = "SP";
      sp.title = "Sponsored listing";
      badge.append(sp);
    } else if (item?.seller && isWalmartSeller(item.seller)) {
      const wm = document.createElement("span");
      wm.className = "wmid-badge-tag";
      wm.textContent = "WM";
      wm.title = "Sold by Walmart";
      badge.append(wm);
    }

    const icon = document.createElement("span");
    icon.className = "wmid-badge-copy-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "⧉";
    badge.append(icon);

    badge.addEventListener("pointerdown", stopBubble);
    badge.addEventListener("mousedown", stopBubble);

    badge.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const ok = await copyToClipboard(id);
      if (ok) {
        badge.classList.add("wmid-copied");
        icon.textContent = "✓";
        idSpan.textContent = "Copied!";
        setTimeout(() => {
          badge.classList.remove("wmid-copied");
          icon.textContent = "⧉";
          idSpan.textContent = id;
        }, 1200);
      } else {
        idSpan.textContent = "Copy failed";
        setTimeout(() => {
          idSpan.textContent = id;
        }, 1200);
      }
    });

    return badge;
  }

  function renderCardBadges(cardTargets, map) {
    const isPdp = Boolean(extractIdFromUrl(location.href));

    for (const { el, id } of cardTargets) {
      if (!el || !el.isConnected) continue;
      if (isPdp && !el.hasAttribute("data-item-id")) continue;
      if (el.closest(".wmid-badge, .wmid-pdp-panel")) continue;

      // Check existing badges inside this card; remove stale ones if React recycled the node
      const existingBadges = el.querySelectorAll(".wmid-badge");
      let alreadyHasCurrent = false;
      for (const b of existingBadges) {
        const ownerCard = b.closest("[data-item-id]") || el;
        if (ownerCard !== el) continue;
        if (b.dataset.wmidBadge === id) {
          alreadyHasCurrent = true;
        } else {
          b.remove();
        }
      }
      if (alreadyHasCurrent) continue;

      const item = map.get(id);
      const badge = createBadgeElement(id, item);

      const titleEl = el.querySelector('[data-automation-id="product-title"]');
      if (titleEl && titleEl.parentElement) {
        titleEl.parentElement.insertBefore(badge, titleEl);
      } else {
        const computedPos = window.getComputedStyle(el).position;
        if (computedPos === "static") {
          el.style.position = "relative";
        }
        badge.classList.add("wmid-badge-overlay");
        el.appendChild(badge);
      }
    }
  }

  function removePdpPanel() {
    const existing = document.querySelector(".wmid-pdp-panel");
    if (existing) existing.remove();
  }

  function renderPdpPanel(pdpId, map) {
    if (!pdpId || pdpDismissedForUrl === location.href) {
      removePdpPanel();
      return;
    }

    let panel = document.querySelector(".wmid-pdp-panel");
    const item = map.get(pdpId);
    const variantIds = Array.from(map.values())
      .filter((x) => x.isVariant && x.id !== pdpId)
      .map((x) => x.id);

    const metaSig = [item?.brand || "", item?.price || "", item?.seller || "", item?.availability || ""].join("|");

    if (
      panel &&
      panel.dataset.pdpId === pdpId &&
      panel.dataset.variantCount === String(variantIds.length) &&
      panel.dataset.metaSig === metaSig
    ) {
      return;
    }

    removePdpPanel();
    panel = document.createElement("div");
    panel.className = "wmid-pdp-panel";
    panel.dataset.pdpId = pdpId;
    panel.dataset.variantCount = String(variantIds.length);
    panel.dataset.metaSig = metaSig;
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Walmart Item ID");

    const header = document.createElement("div");
    header.className = "wmid-pdp-header";

    const brand = document.createElement("span");
    brand.className = "wmid-pdp-brand";
    const brandDot = document.createElement("span");
    brandDot.className = "wmid-badge-dot";
    brandDot.setAttribute("aria-hidden", "true");
    brand.append(brandDot, document.createTextNode("Walmart Item ID"));

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "wmid-pdp-close";
    closeBtn.title = "Hide on this page";
    closeBtn.setAttribute("aria-label", "Hide Walmart Item ID panel");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      pdpDismissedForUrl = location.href;
      removePdpPanel();
    });

    header.append(brand, closeBtn);

    const row = document.createElement("div");
    row.className = "wmid-pdp-row";

    const idText = document.createElement("span");
    idText.className = "wmid-pdp-id";
    idText.textContent = pdpId;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "wmid-pdp-btn";
    copyBtn.textContent = "Copy ID";
    copyBtn.addEventListener("click", async () => {
      const ok = await copyToClipboard(pdpId);
      if (ok) {
        copyBtn.textContent = "Copied!";
        copyBtn.classList.add("wmid-copied");
        setTimeout(() => {
          copyBtn.textContent = "Copy ID";
          copyBtn.classList.remove("wmid-copied");
        }, 1200);
      } else {
        copyBtn.textContent = "Failed";
        setTimeout(() => {
          copyBtn.textContent = "Copy ID";
        }, 1200);
      }
    });

    row.append(idText, copyBtn);
    panel.append(header, row);

    if (item && (item.brand || item.price || item.seller || item.availability)) {
      const meta = document.createElement("div");
      meta.className = "wmid-pdp-meta";
      for (const value of [item.brand, item.price, item.seller, item.availability]) {
        if (!value) continue;
        const chip = document.createElement("span");
        chip.className = "wmid-pdp-chip";
        chip.textContent = value;
        meta.append(chip);
      }
      panel.append(meta);
    }

    if (variantIds.length > 0) {
      const varRow = document.createElement("div");
      varRow.className = "wmid-pdp-variants";

      const varLabel = document.createElement("span");
      varLabel.textContent = `${variantIds.length} variant ID${variantIds.length > 1 ? "s" : ""} found`;

      const copyVarsBtn = document.createElement("button");
      copyVarsBtn.type = "button";
      copyVarsBtn.className = "wmid-pdp-link-btn";
      copyVarsBtn.textContent = "Copy all variants";
      copyVarsBtn.addEventListener("click", async () => {
        const allIds = [pdpId, ...variantIds];
        const ok = await copyToClipboard(allIds.join("\n"));
        if (ok) {
          copyVarsBtn.textContent = "Copied!";
          setTimeout(() => {
            copyVarsBtn.textContent = "Copy all variants";
          }, 1200);
        }
      });

      varRow.append(varLabel, copyVarsBtn);
      panel.append(varRow);
    }

    document.body.appendChild(panel);
  }

  function applyBadgeVisibility() {
    if (document.body) {
      document.body.classList.toggle("wmid-hide-badges", !settings.showBadges);
    }
  }

  // ------------------------------------------------------------
  // Main Scan Orchestrator
  // ------------------------------------------------------------
  function runScan() {
    if (isDestroyed || !isContextValid()) {
      destroy();
      return;
    }
    if (isScanning) return;
    isScanning = true;

    try {
      const map = new Map();
      knownBrands = new Set();

      const urlPdpId = extractIdFromUrl(location.href);
      const onInitialPage = getUrlKey(location.href) === initialUrlKey;
      if (urlPdpId) {
        const h1 = document.querySelector("h1");
        mergeItem(map, {
          id: urlPdpId,
          brand: getPdpBrand() || (onInitialPage ? parseJsonLdBrand() : ""),
          title: h1 ? cleanText(h1.textContent) : "",
          url: location.href,
          isSponsored: false,
          isVariant: false,
          source: "url"
        });
      }

      // Only trust __NEXT_DATA__ while on the initial SSR URL to prevent stale SPA data
      const nextPdpId = onInitialPage ? parseNextData(map) : null;
      mainPdpId = urlPdpId || nextPdpId || null;

      const cardTargets = scanDom(map);

      // Fill missing brands using official Walmart Brand facets & brands seen on this page
      collectDomBrandFilters(knownBrands);
      for (const item of map.values()) {
        if (item.brand) addKnownBrand(knownBrands, item.brand);
      }
      enrichMissingBrands(map, knownBrands);

      extractedMap = map;

      applyBadgeVisibility();
      if (settings.showBadges) {
        renderCardBadges(cardTargets, map);
        renderPdpPanel(mainPdpId, map);
      } else {
        removePdpPanel();
      }

      const badgeCount = urlPdpId
        ? 1
        : Array.from(map.values()).filter((x) => !x.isVariant).length;
      if (badgeCount !== lastBadgeCount) {
        lastBadgeCount = badgeCount;
        safeSendMessage({
          type: "WMID_UPDATE_BADGE",
          count: badgeCount
        });
      }

      if (settings.autoCollect && map.size > 0) {
        const itemsToSave = Array.from(map.values()).filter((item) => {
          if (settings.skipSponsored && item.isSponsored) return false;
          if (!settings.includeVariants && item.isVariant) return false;
          return true;
        });
        if (itemsToSave.length > 0) {
          const sig = itemsToSave.map((x) => x.id).sort().join(",");
          if (sig !== lastAutoCollectSig) {
            lastAutoCollectSig = sig;
            safeSendMessage({
              type: "WMID_MERGE_SESSION",
              items: itemsToSave
            });
          }
        }
      }
    } finally {
      isScanning = false;
    }
  }

  function scheduleScan(delay = 350) {
    if (isDestroyed) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      runScan();
    }, delay);
  }

  // ------------------------------------------------------------
  // Messaging with Popup
  // ------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!isContextValid()) {
      destroy();
      return false;
    }

    if (message?.type === "WMID_GET_ITEMS") {
      runScan();
      sendResponse({
        ok: true,
        url: location.href,
        isPdp: Boolean(mainPdpId),
        mainPdpId,
        items: Array.from(extractedMap.values())
      });
      return false;
    }

    if (message?.type === "WMID_RESCAN") {
      pdpDismissedForUrl = null;
      lastAutoCollectSig = "";
      runScan();
      sendResponse({
        ok: true,
        url: location.href,
        isPdp: Boolean(mainPdpId),
        mainPdpId,
        items: Array.from(extractedMap.values())
      });
      return false;
    }

    if (message?.type === "WMID_UPDATE_SETTINGS") {
      settings = { ...DEFAULT_SETTINGS, ...(message.settings || {}) };
      lastAutoCollectSig = "";
      applyBadgeVisibility();
      if (settings.showBadges) {
        pdpDismissedForUrl = null;
        scheduleScan(50);
      } else {
        removePdpPanel();
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // ------------------------------------------------------------
  // Boot & Observers (SPA navigation + lazy loaded products)
  // ------------------------------------------------------------
  async function init() {
    if (!isContextValid()) return;
    try {
      const stored = await chrome.storage.local.get("settings");
      if (stored.settings) {
        settings = { ...DEFAULT_SETTINGS, ...stored.settings };
      }
    } catch (_) {}

    runScan();

    domObserver = new MutationObserver((mutations) => {
      if (!isContextValid()) {
        destroy();
        return;
      }
      let relevant = false;
      for (const m of mutations) {
        const target = m.target;
        if (target?.nodeType === 1 && target.closest(".wmid-badge, .wmid-pdp-panel")) {
          continue;
        }
        if (m.addedNodes && m.addedNodes.length > 0) {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.classList?.contains("wmid-badge") || node.classList?.contains("wmid-pdp-panel")) {
              continue;
            }
            relevant = true;
            break;
          }
        }
        if (relevant) break;
      }
      if (relevant) scheduleScan(450);
    });

    domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    window.addEventListener("popstate", () => scheduleScan(250));
    urlPollInterval = setInterval(() => {
      if (!isContextValid()) {
        destroy();
        return;
      }
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        pdpDismissedForUrl = null;
        lastAutoCollectSig = "";
        lastBadgeCount = -1;
        knownBrands = new Set();
        scheduleScan(450);
      }
    }, 800);

    chrome.storage.onChanged.addListener((changes, area) => {
      if (!isContextValid()) {
        destroy();
        return;
      }
      if (area === "local" && changes.settings?.newValue) {
        settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
        lastAutoCollectSig = "";
        applyBadgeVisibility();
        if (settings.showBadges) {
          scheduleScan(100);
        } else {
          removePdpPanel();
        }
      }
    });
  }

  init();
})();
