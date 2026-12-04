# ChatGPT Sidebar Bulk Delete

Firefox extension (Manifest V2) that adds checkboxes to every conversation row in the
[ChatGPT](https://chatgpt.com) sidebar and deletes the selected conversations in bulk —
automating the real UI flow: open the **…** menu → **Delete** → confirm dialog, with a
configurable delay (plus jitter) between deletions so requests look natural and do not
hammer the app.

> **Disclaimer:** unofficial, community tool. It is not affiliated with OpenAI. It automates
> the normal delete flow in your own account; deletions are **permanent**. ChatGPT's DOM
> classes are obfuscated and change over time — selectors here rely on stable
> `data-*`/ARIA attributes, but an app update can break the extension at any moment.
> Use at your own risk.

## Features

- Checkbox injected into every sidebar row — click rows directly in the sidebar to select.
- Panel (bottom-right 🧹 button) mirrors the same selection; selection is shared between both.
- Clear checked state: custom-drawn checkbox (red + tick) and highlighted selected rows.
- Bulk actions: Load all (scrolls the sidebar to load the full history, refreshing the panel
  list progressively), Refresh list, Select all / Deselect, Select older than 7 / 30 days
  (age is derived from the conversation ID — the first 8 hex chars are Unix creation seconds).
- The panel list auto-refreshes (debounced) when sidebar rows appear or disappear.
- Configurable delay between deletions (default 2000 ms, ±15 % jitter, minimum 300 ms).
- Optional "also delete files" checkbox in the confirm dialog is set to the configured state.
- Per-conversation result log: deleted / skipped / needs manual check.
- Stop button interrupts the queue at any time.

## Install (temporary, per Firefox session)

1. Download or clone this repository.
2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** →
   pick `chatgpt-bulk-delete/manifest.json`.
3. Reload your `chatgpt.com` tab. A 🧹 button appears in the bottom-right corner.

Temporary add-ons disappear when Firefox restarts. For a permanent install, sign the
XPI via [AMO](https://addons.mozilla.org/) or use Firefox Developer Edition with
`xpinstall.signatures.required = false`.

## Usage

1. Open the 🧹 panel; checkboxes are already injected into the sidebar rows.
2. Select conversations (in the sidebar or in the panel), or use the bulk buttons.
3. Set the delay; optionally toggle "also delete files".
4. **Delete selected** → confirm the native prompt → the queue runs; **Stop** aborts.

## Development

- `content.js` is the whole extension: DOM automation only, no network calls.
- Localization-safe matching: the Delete menu entry is found via a stable semantic style
  hook (`[class*="menu-danger"]`) and the confirm dialog via `button[type="submit"]` plus a
  dialog that names the exact conversation title — neither needs language-specific strings.
  Localized text patterns remain only as a fallback when the title match is unavailable.
- Headless smoke test (Node, minimal DOM shim):

  ```bash
  node test/smoke.js
  ```

## Author

Avantle — <https://github.com/Avantle>

## License

MIT — see [LICENSE](LICENSE).
## Privacy

The extension performs no network requests of its own. It reads and modifies the
ChatGPT page only while you use it and stores its two settings locally via
`browser.storage.local`. No conversation content, identifiers or analytics ever
leave your browser. See [PRIVACY.md](PRIVACY.md) for the full policy.
