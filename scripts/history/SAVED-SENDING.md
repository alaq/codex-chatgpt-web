# Saved-conversation sending (isolated DEV pilot)

The Matrix bridge can continue an existing saved ChatGPT conversation through a
separate authenticated loopback endpoint, `POST /v1/saved/send`. The normal task
adapter still requires Temporary Chats; its contract has not changed.

Start the isolated DEV launcher with these environment variables in addition to
its existing DEV profile configuration:

```sh
CODEX_WEB_GPT_HISTORY_ENABLED=1
CODEX_WEB_GPT_SAVED_SEND_ENABLED=1
CODEX_WEB_GPT_SAVED_SEND_DIR=/absolute/private/path/saved-send
```

The directory is owner-only state outside the repository. Keep it across restarts.
The capability is off unless explicitly enabled, requires automatic browser mode,
and reuses the signed-in DEV session without exporting credentials. It creates a
separate temporary browser window at the exact saved conversation URL and closes
that window after generation. Ordinary requests leave the family untouched. The observed live test used the conversation's existing model.

`scripts/history/send.py --descriptor /absolute/private/launcher-browser.json`
reads one JSON object from stdin. Prompts and credentials must not appear in argv:

```json
{
  "version": 1,
  "accountKey": "<verified 64-character account hash from the collector>",
  "conversationId": "<saved ChatGPT UUID>",
  "transactionId": "<stable 64-character transaction hash>",
  "text": "Plain text prompt"
}
```

Text must be non-empty and no larger than 12,000 UTF-8 bytes. Multiline drafts
use semantic paragraph/line-break readback instead of layout-derived `innerText`,
and plain-text insertion avoids editor Markdown shortcuts. Native editing temporarily
uses `white-space: pre-wrap` on the editor and its existing descendants to preserve
ordinary spaces before line breaks. The empty ChatGPT placeholder paragraph has its
own `nowrap` rule, so changing the outer editor alone is insufficient. Original inline
styles are restored after editing. An exact existing draft
can be reused; a draft differing only by that browser-created substitution is repaired
and checked again before submission. Other draft differences block sending. The response has
`version: 1` and a status of `accepted`, `not_sent`, or `uncertain`. An accepted
response includes `userMessageId`, the saved ChatGPT user-message UUID. Acceptance
does not guarantee a successful assistant response; the collector independently
reads the completed visible conversation.

Before submitting, the sender verifies account, conversation, composer and source
head. It persists and fsyncs a journal before the single Send click. The journal
contains IDs, hashes and status, not prompt text or browser credentials. The sender
then checks for exactly one user child of the original head with matching text.
Lost responses can be reconciled with the same transaction and payload. Reusing
the transaction for different content is rejected. An unresolved prior attempt
blocks later sends to that conversation rather than clicking again. Do not delete
the journal or invent a new transaction to retry an uncertain send.

## Checking an earlier click

The optional boolean `reconcileOnly` checks the exact transaction without opening
a composer. An absent transaction with no matching active entry yields
`saved_send_not_attempted` for that request only. Missing history never clears a
pending click. Accepted and unattempted results echo the request identity.

On the authenticated saved-status route, `identify_prior` pins matching private
journal copies. `verify_prior` requires that transaction and revision plus a
unique direct user child on the current branch and a finished answer. Both
responses include `guardVersion: 2`. A successful check writes a separate
`prior-proof.json` containing IDs and hashes. It leaves both original journal
entries intact and submits nothing.

An ordinary lookup of a pending text transaction also requires this evidence.
A failed earlier check or a restart cannot fall back to matching words alone.
A verified lookup keeps the same proof for the later explicit send. The
collector samples the signed-in owner again after the conversation response,
including during recovery and right before the next submission. An unavailable
or changed owner or a replaced browser session blocks dispatch.

The next explicit send compares that proof with the original journals and fresh
signed-in history before opening the composer and again after preparation. Only
the same account, conversation, branch and native message ID can settle the
earlier transaction. The sender retains the proof alongside the journal when
the next transaction takes over. Keep the whole private directory together.
Only text clicks with a recorded `click_returned` outcome qualify. Older
records without that evidence, attachments and ambiguous results stay blocked
for this check. Inspect the original conversation and avoid repeating the send.

This is a UI-based pilot: source edits and simultaneous activity can make a send
uncertain. The Matrix service separately persists the original Matrix event before
calling this endpoint and restores its source association before mirroring, which
prevents normal and restart-related outbound echoes. Other callers must provide
their own durable association and authorization.

Validation: sender tests plus the unchanged launcher ownership/control tests;
`cd launcher && npm run test:saved-editor` exercises native Chromium insertion and
draft repair in an isolated, offline profile, including ChatGPT's nested `nowrap`
placeholder and spaces before newlines. The placeholder regression fails against
the earlier outer-editor-only implementation. Fresh insertion of the original
multiline request was also verified in the live ChatGPT composer.
live source acceptance, idempotent replay, and a Matrix-originated continuation of
the same saved conversation were verified on September 11, 2026.

## Model menu evidence and limits

The following read-only
observation came from a fresh, unsent web composer. It establishes only
how that menu displays a choice. See the [synthetic fixture](../../tests/composer-family-menu.test.ts).

* The visible form button named `Select ChatGPT model` opened a menu
  linked by `aria-controls`. The first panel showed a summary and a
  `Power` control. Its `Select model` row opened the family panel.
* In the first panel, radio rows in the other panel already had nonzero
  layout boxes and a checked state. Only after opening the family panel
  did the radio rows receive hit tests at their centers. The original
  summary and power controls then stopped receiving those hit tests.
* The summary showed a specific family and level while the sole checked
  `menuitemradio` was `Default`. The summary alone cannot establish
  an explicit family selection. An older-models submenu is a separate
  control. No availability, entitlement or reply model follows from a label.

Run `bun test tests/composer-family-menu.test.ts tests/chatgpt-session.test.ts`
with the repository dependencies installed. The fixture has no click,
keyboard, history, account or send path. It is outside the runtime.

## Bound family contract for an existing saved text conversation

**Disabled on the stock launcher.** The signed-in account hash identifies a user across workspaces. The launcher lacks independent, exact proof of the selected workspace. Only an authorized host can supply the synchronous `savedFamilyBinding({accountKey, conversationId}, contents)` check. It must revalidate the current user, active workspace, exact saved chat and grant every time, without opening a picker or mutating the browser. Return the verified account and conversation, `authorized: true`, and separate 64-character lowercase hex `workspaceKey` and `grantKey` values. Rotate the latter on revocation or replacement. With a window, require the same isolated, ordinary saved composer in the current session, return its exact WebContents as `document` and attest `dedicatedSaved: true`. A name, a URL or echoing request fields cannot establish this. Only the synthetic fixture supplies this evidence here.

The authenticated `POST /v1/saved/families` route takes exactly `accountKey` and `conversationId`. The new `families.py` client uses the same descriptor and stdin convention. The route checks the idle conversation before and after inspection and returns version 1, `proofVersion: 1`, both IDs, an opaque grant scope, enabled `choices` and one `checked` family. Opening the menu never selects a family. Summary, power, older submenus, inferred entitlements and the serving model are outside the contract.

For an explicit next text send, include `family: {scope, id, proofVersion: 1}` on the existing saved send request. The ID is the SHA-256 hex digest of the UTF-8 bytes of `JSON.stringify(["family-radio-v1", label])`. The launcher rechecks the destination after navigation, selects the enabled radio when needed, checks it again after reopening and repeats the exact readback alongside the draft and Send button before clicking once. There is no settings or global-default action. The checked family can reset on reload. No persistence or actual reply-model guarantee follows.

Keep all three fields on receipt checks. Journal version 3 requires matching active and transaction records with evidence that the click returned. Reject older family records and missing proof versions. Both immediate and restarted checks require supported history, the exact account and conversation and one visible successful text child of the original parent on the current branch. Its native ID, body, timestamp within 30 seconds of journaling and absence of attachments must agree. Insufficient evidence leaves the operation unresolved. Never retry a click to find its receipt.

The user message can be accepted before the assistant finishes. Releasing the next send separately requires a completed answer on the verified branch. A deliberate repeat of identical words after that answer needs a distinct user ID under the answer. The preceding identical message is exempt from ambiguity checks only when its exact verified branch still matches.

The existing identify/verify path checks the original grant without any menu interaction. A change before the journal can give a definite refusal. A failure after journaling without evidence that the click returned remains uncertain and blocks another submission. Keep that journal intact. Do not downgrade with outstanding work.

Run `node --test --test-concurrency=1 launcher/tests/{saved-family,saved-send,prior-receipt,saved-create,control-server}.test.cjs` with launcher dependencies present. These tests use a simulated window. Real Electron menu behavior, grant evidence and scope across accounts still need independent verification before activation.
