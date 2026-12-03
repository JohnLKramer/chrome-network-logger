# Network Logger

You know a workflow only through its web UI. This Chrome extension records the traffic behind it, so you can hand an agent a log of the real API calls (URLs, parameters, ordering and response shapes) and let it call those APIs directly instead of driving the UI.

It is a **local, personal tool**. Nothing leaves your machine: the log is written to your Downloads folder. **PII is intentionally kept in the log**, because an agent needs realistic data to understand the shapes. **Auth data is redacted**: cookies, authorization headers, tokens, passwords and similar fields never reach the file.

## Contents

- [Setup](#setup)
- [Usage](#usage)
- [What is logged and redacted](#what-is-logged-and-redacted)
- [Development](#development)

## Setup

You need Node.js and npm.

```bash
npm install
npm run build
```

Then load the extension:

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `dist/` folder.
4. Pin the **Network Logger** icon to the toolbar (puzzle-piece menu, then the pin).

**Close DevTools on the tab you want to record.** Chrome allows one debugger client per tab; if DevTools is open, starting a recording fails with an `ERR` badge and a notification.

## Usage

1. Open the page you want to record.
2. Click the toolbar icon. The badge shows a red `●` and Chrome shows its "debugging this browser" banner. That banner is expected: the extension uses the debugger API to see request and response bodies.
3. Walk through the workflow in the UI.
4. Click the icon again to stop. A notification names the file that was written, or says "No requests captured".

Only one tab is recorded at a time. If something fails (DevTools is open, the tab is a `chrome://` page, the download is interrupted), the badge shows `ERR` in orange and a notification carries the error text. Closing the tab or dismissing the debugger banner also stops the recording and writes what was captured.

### Where the log goes

```
Downloads/network-logs/<session-name>/<timestamp>-session-<site>.jsonl
```

- `<session-name>` is the page title in kebab-case (at most 60 characters). Recording the same title again gives `<session-name>-2`, then `-3`, and so on.
- `<timestamp>` is the local start time, e.g. `2026-12-03T10-42`, and `<site>` is the page's hostname with dots turned into dashes.
- Logs over 1,400,000 bytes are split across files: `<name>.jsonl`, `<name>-part2.jsonl`, `<name>-part3.jsonl`, ...

### Log format

One JSON object per line, in request order. `t` is the time since recording started. Optional fields (`reqBody`, `status`, `resHeaders`, `resBody`, `durationMs`) are absent when there was nothing to record, and `incomplete: true` marks a request that had no final response when the recording ended.

```json
{"seq":4,"t":"+3.2s","method":"POST","url":"https://example.com/api/orders?token=[REDACTED]","resourceType":"Fetch","initiator":{"type":"script","url":"https://example.com/app.js","lineNumber":120},"reqHeaders":{"content-type":"application/json","authorization":"[REDACTED:bearer]"},"reqBody":{"sku":"abc","qty":2},"status":201,"resHeaders":{"content-type":"application/json"},"resBody":{"id":"o_123","status":"created"},"durationMs":184}
```

### Pointing an agent at it

Give the agent the path to the file (or folder, for split logs) and say what you want. For example:

> Read `~/Downloads/network-logs/my-site/2026-12-03T10-42-session-example-com.jsonl`. It is a recording of me placing an order in the web UI. Work out which API calls do the work and write a script that makes them directly.

## What is logged and redacted

**Captured:** XHR, fetch and document navigation requests, including iframes and other targets attached to the tab. Images, scripts, stylesheets and the like are skipped. Response bodies larger than 500,000 bytes are truncated with a marker, and binary bodies are replaced by `[binary, N bytes]`.

**Redacted** (values become `[REDACTED]`; an `Authorization` header keeps its scheme, e.g. `[REDACTED:bearer]`):

- Headers named `authorization`, `cookie`, `set-cookie` or `proxy-authorization`, and headers matching `x-csrf-*`, `x-xsrf-*`, `api-key`, `token` or `secret`.
- Query-string and URL-fragment parameters, and JSON, form and other body fields, whose names look sensitive: names containing `password`, `passwd`, `token`, `secret`, `apikey` or `jwt`, or equal to names like `session`, `sessionid`, `refresh` or `otp`. Names are compared lowercased with `-` and `_` removed.
- JWTs (`eyJ...`) and `Bearer ...` strings anywhere in redacted text.
- URL-valued headers (`referer`, `location`, `origin`, `content-location`), as URLs.

### Adding a redaction name

Edit `src/config.ts`: add to `sensitiveHeaderNames` or `sensitiveHeaderPatterns` for headers, or to `sensitiveFieldNames` (exact match) or `sensitiveFieldSubstrings` (contains) for query and body fields. Field entries must be in the normalized form: lowercase, no `-` or `_`. Then `npm run build` and click the reload icon for the extension on `chrome://extensions`.

### Known gaps

Redaction works on names and token shapes, so it can miss:

- Opaque tokens inside free-text bodies (a session ID in a plain-text or HTML response, say).
- Headers or fields whose names match none of the rules above.

Skim the log before sharing it anywhere beyond your own agent. Remember that PII is deliberately left in.

## Development

```bash
npm test          # vitest
npm run typecheck # tsc --noEmit
npm run format    # prettier
npm run build     # bundles src/background.ts to dist/ and copies manifest.json and icons/
```

Layout of `src/`:

| File | Role |
| --- | --- |
| `background.ts` | Service worker: toolbar click toggle, badge and notifications |
| `messages.ts` | Notification text |
| `recorder.ts` | Start/stop, debugger attach, resume after the worker restarts |
| `network-log.ts` | Turns debugger events into log entries |
| `redact.ts`, `config.ts` | Redaction logic and its rules |
| `store.ts` | IndexedDB buffer so a recording survives worker restarts |
| `writer.ts` | Downloads the log, splitting it into parts |
| `naming.ts` | Folder and file names |

`icons/` holds the toolbar icons; `node scripts/make-icons.mjs` regenerates them.
