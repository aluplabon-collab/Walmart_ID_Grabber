# Privacy Policy — Walmart ID Grabber

**Last updated:** December 21, 2026

Walmart ID Grabber does **not** collect, transmit, sell, or share any personal data or browsing history.

## What Data Is Processed
- When you visit `https://www.walmart.com` or `https://walmart.com`, the extension reads publicly visible product data (item ID, brand, title, price, seller name, availability status, sponsored flag, and product URL) directly from the open page in your browser.

## How Data Is Stored
- Extracted session items and extension preferences are stored **locally on your device only** using `chrome.storage.local`.
- No data is ever sent to any external server, analytics tool, or third party.
- You can delete all saved session data at any time from the **Session Saved** tab inside the extension popup by clicking **Clear**, or by removing the extension from Chrome.

## Permissions Used
- **`storage`**: Saves your filter/UI preferences and optional multi-page session list locally on your device.
- **`activeTab`** & **`scripting`**: Reads the active Walmart tab and injects the scanner when opened on a tab that was already open prior to installing or updating the extension.
- **Host permission (`https://www.walmart.com/*`, `https://walmart.com/*`)**: Limits extension operation exclusively to Walmart pages.
