# Privacy Policy — ChatGPT Sidebar Bulk Delete

**ChatGPT Sidebar Bulk Delete does not collect, store, share or sell any personal data.**

## What the extension does

- **No network requests.** The extension never contacts any server. It only automates
  the delete flow in the ChatGPT tab that is already open and signed in — the same
  clicks you would make by hand.
- **Nothing leaves your browser.** Conversation titles and IDs shown in the ChatGPT
  sidebar are read only to render the extension's own selection list in that same page.
  They are never sent anywhere, cached on disk or logged.
- **No analytics, no tracking, no ads, no affiliate links, no third-party code.**
  The extension ships as plain, readable JavaScript with no bundled dependencies.

## Data stored on your device

Two preferences are saved locally with `browser.storage.local` so they survive a browser
restart:

- the delay between deletions,
- whether the "also delete attached files" option should be set in the confirm dialog.

This storage is local to your Firefox profile and is removed when you uninstall the add-on.

## Permissions

- `storage` — for the two preferences above.
- Content script on `https://chatgpt.com/*` only — the extension does not run on, or can
  read, any other website.

## Changes

Any future change to this policy will be described in the add-on's release notes and in
this file. The source code is public: <https://github.com/Avantle/chatgpt-bulk-delete>.

## Contact

Questions about privacy: open an issue at
<https://github.com/Avantle/chatgpt-bulk-delete/issues>.
