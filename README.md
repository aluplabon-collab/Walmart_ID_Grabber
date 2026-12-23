# Walmart ID Grabber

A lightweight, privacy-first **Manifest V3 Chrome extension** to extract, overlay, filter, copy, and export Walmart Item IDs (`usItemId`) from Walmart search, category, browse, and product pages.

> **Privacy:** All extraction and storage happen 100% locally in your browser. Zero tracking, zero analytics, and zero external requests. See [PRIVACY.md](PRIVACY.md).

## Features

- **On-Page ID Badges:** Displays clickable `ID <number>` badges on product cards across search and category pages (with `SP` for sponsored and `WM` for Walmart-sold items). Click any badge to copy its ID instantly.
- **Product Page Floating Card:** On `/ip/...` product pages, shows the main `usItemId`, quick metadata (brand, price, seller, availability when detected), one-click **Copy ID**, and **Copy all variants** when variant IDs are present.
- **Bulk Extractor Popup:**
  - Switch between **Current Page** and **Session Saved** (collect deduplicated IDs across multiple pages; remove individual items or clear all).
  - Search by ID, brand, title, or seller, and filter with **No sponsored**, **Walmart sold**, **In stock**, and **Variants**.
  - One-click **Copy All IDs**, **Copy Prices**, and **Copy Brands** separated by lines, commas, or spaces (with row alignment preserved for line-separated spreadsheet pastes).
  - **Export CSV** (includes Brand column; UTF-8 BOM for Excel, formula-injection safe) or **Export TXT** (one ID per line).
  - Toggle **On-page badges** and **Auto-collect pages** right from the popup footer.
- **Resilient & Lightweight:** Reads `__NEXT_DATA__` (only on the initial SSR URL to avoid stale SPA data), `data-item-id` attributes, `/ip/` links, and decoded sponsored redirect links. Automatically cleans up if the extension is updated while a tab stays open.

## Installing From the ZIP (Sharing With Others)

1. Download and **unzip** `walmart-id-grabber-v1.2.1.zip` to a permanent folder on your computer.
2. Open Chrome (v110+) and navigate to `chrome://extensions`.
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the extracted folder (the one containing `manifest.json`).
5. Click the puzzle icon in Chrome's toolbar and pin **Walmart ID Grabber**.

## Usage Tips

- Visit any `https://www.walmart.com` search, category, or product page — the extension icon badge shows the number of unique IDs detected.
- Enable **Auto-collect pages** in the popup footer before paging through results to build a single deduplicated master list (up to 10,000 items), then export it from the **Session Saved** tab.
- Click the refresh button (`↻`) in the popup header after scrolling down to capture newly lazy-loaded items.

## Chrome Web Store Publishing Notes

The archive `dist/walmart-id-grabber-v1.2.1.zip` contains only the runtime files required for upload to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).

Suggested permission justifications for store review:
- **`storage`**: Persists user filter preferences and the optional local session ID list.
- **`activeTab`**: Detects whether the active tab is a Walmart page when the popup opens.
- **`scripting`**: Injects the content script/styles into Walmart tabs that were already open prior to installation or update.
- **Host permission (`https://www.walmart.com/*`, `https://walmart.com/*`)**: Required to scan product IDs and render optional copy badges exclusively on Walmart pages.

## Project Structure

- `manifest.json` — Extension manifest (Manifest V3, Chrome 110+)
- `background.js` — Service worker for toolbar badge counts and session merging
- `content.js` / `content.css` — Walmart page scanner, card badges, and product-page panel
- `popup.html` / `popup.css` / `popup.js` — Bulk extractor, filters, copy, and CSV/TXT export UI
- `icons/` — Extension icons (`16px`, `48px`, `128px`)
- `PRIVACY.md` — Local-only privacy policy
- `LICENSE` — MIT license
