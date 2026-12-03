---
name: automating-web-workflows-from-network-logs
description: Use when a user wants to automate or script a process they do in a website's UI and the site has no public API or its API is undocumented, or when a user shares a network-logs .jsonl recording, HAR-style traffic log, or session log of a web workflow and wants a script or integration built from it.
---

# Automating Web Workflows From Network Logs

## Overview

A web UI is a client for HTTP calls the site already makes. If the user performs the process once while the calls are recorded, you can read the real endpoints, parameters and ordering from the recording. Two ways to automate from there: **replay the calls** directly, or **drive the UI** with browser automation (Playwright and similar). Which is better depends mostly on auth, so the recording is a cheap first look that commits to neither: it shows what the calls are and what auth they need.

The recorder is the Chrome extension in this repo (see `README.md` for setup). It writes one JSON object per line to `~/Downloads/network-logs/<session-name>/<timestamp>-session-<site>.jsonl`.

## Offering a recording

If the user describes a process they do in a web UI and no usable API is documented, your first reply offers to learn it from a recording. Browser automation stays on the table throughout; the recording does not rule it out.

The reply contains, in this order:

1. One sentence: if they record themselves doing it once, you can read the calls the page makes and then pick the better way to automate it (calling them directly, or driving the browser).
2. The steps: load the extension (README "Setup"), close DevTools on the tab, click the toolbar icon, do the process once, click again to stop.
3. A note that cookies, tokens and passwords are redacted from the log but names, emails and other data are kept, so they should skim it first.
4. A request for the path of the file when it is saved.

Hold other questions (login method, schedule, output location) until you have read the log. Most of them are answered by it.

## Reading the log

Fields per line: `seq`, `t`, `method`, `url`, `resourceType`, `initiator`, `reqHeaders`, `reqBody`, `status`, `resHeaders`, `resBody`, `durationMs`. A log over 1,400,000 bytes is split into `-part2.jsonl`, `-part3.jsonl`; read the folder, not one file. `incomplete: true` entries are missing something; the body says why.

1. **List first.** Print `seq method status url` for every line (`jq -r '[.seq,.method,.status,.url]|@tsv'`) before reading any body.
2. **Separate the workflow from noise.** Third-party hosts (analytics, ads, chat widgets), heartbeat calls, and repeated identical GETs are noise. The workflow is the first-party `Fetch`/`XHR` calls and the final `Document` download or navigation.
3. **Trace data flow.** For each request after the first, find where each value came from: an earlier response (ids, `downloadUrl`, cursors), a value the user typed (dates, account, quantity), or a constant. Earlier-response values are chained in the script; typed values become parameters.
4. **Collapse polling.** Repeated GETs of one URL until a field changes are a loop with a terminal state. The log only shows the states it saw; treat any other state as an error and stop.
5. **Write down what the log doesn't show** (below) before writing any code.

## Replay or drive the browser

Choose after reading the log, and say which and why. Auth is usually the deciding factor.

| What the log shows                                                                                                       | Choose                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| First-party JSON calls; auth is a session cookie or token the user can supply, and it lasts long enough for the schedule | Replay the calls                                                                                 |
| Login uses SSO, MFA, CAPTCHA or device checks, or session tokens are minted by page JavaScript and expire in minutes     | Browser automation with a persistent logged-in profile (the user logs in by hand when it lapses) |
| Requests carry signatures or per-request values computed in the page, or the data arrives as server-rendered HTML        | Browser automation                                                                               |
| Calls replay cleanly but the user needs it unattended and the session can't be refreshed                                 | Say so; either approach needs a manual re-login or a service account from the vendor             |

Replaying is faster and less sensitive to layout changes. Browser automation survives auth and signing the script can't reproduce, but breaks when the page layout changes. If you drive the browser, the log is still the map: it names the pages, the buttons' effects and the order of steps. If the user already says auth is the hard part (SSO, MFA), lay out both options and this table's tradeoff instead of assuming replay will work.

## Auth

The recorder redacts cookies, `Authorization`, CSRF and similar headers, and token-named fields, as `[REDACTED]`. These are placeholders, not values. The script reads credentials at run time from environment variables or a file outside the repo, and finds per-session tokens (such as a CSRF token) the way the page did: look for an earlier response or a page `<meta>` tag that carries it. Never ask the user to paste secrets into chat.

## What the log can't tell you: ask for a second recording

Ask for another recording, naming exactly what to do, instead of guessing, when the script depends on any of these:

| Missing from the log                                                                        | Ask them to record                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Pagination (only one page seen, `next` or cursor present)                                   | Scrolling or paging to the second page                  |
| A different branch (only one option chosen)                                                 | The same process with the other option                  |
| Failure or validation behavior                                                              | Submitting something invalid on purpose                 |
| How a step before the first logged call happened (cart already filled, already on the page) | Starting from a clean state                             |
| Token refresh or expiry                                                                     | Leaving the page idle until it needs to re-authenticate |

## Quick reference

| Situation                                           | Action                                                      |
| --------------------------------------------------- | ----------------------------------------------------------- |
| User describes a UI process with no API             | Offer the recording first                                   |
| User shares a `.jsonl` log                          | List, filter noise, trace data flow                         |
| Values show `[REDACTED]`                            | Supply at run time; never hard-code                         |
| Log is split into parts                             | Read the whole folder                                       |
| Dependency not in the log                           | Ask for a targeted second recording                         |
| Auth is SSO/MFA/short-lived, or requests are signed | Weigh browser automation; see "Replay or drive the browser" |
| Replay is rejected and the cause isn't visible      | Switch to browser automation; say why                       |

## Common mistakes

- Committing to Playwright, or to replay, before reading a recording that would show which one the auth allows.
- Insisting on replay when the log shows SSO, MFA or per-request signing.
- Asking six setup questions before looking at any traffic.
- Treating `[REDACTED]` as a literal value, or as proof the call can't be replayed.
- Guessing pagination, enum values or end states the log never showed.
- Reading the first 50 lines of one part of a split log and stopping.
