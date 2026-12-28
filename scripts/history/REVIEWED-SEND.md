# Private review of one separate message

This is dormant collector code for the Workspace Core study. The production
launcher supplies no review host. There is no HTTP method, descriptor command,
environment option, or client flag to request it. Never treat a failed check,
a later answer, an idle browser, or elapsed time as evidence that A was not sent.

## Required trusted integration

* Use the serialized SavedSender and the same manual-operation gate as an
  ordinary saved conversation. All writers must run the corrected collector
  against one private local journal. Never share it with older writers.
* Only the authenticated host can supply reviewHost. Its synchronous scope()
  must throw unless the current owner, pairing, host, browser session, account,
  unique writable thread and archive revision remain verified. It must check
  current plain text and draft revision independently. Exclude queued, shared,
  conflicting or uncertain drafts, media, family choices, quotes and automation.
  See scopeFor in saved-separate.cjs for the exact keys. The session and owner
  fields are opaque digests. Use the guard-2 transaction and revision for A.
  The original text must be available privately and transiently to verify the
  original hash and compare normalized drafts. A hash alone is insufficient.
  Never retrieve the text by guessing or persist it in the review ledger.
* Bind revisionFor(raw) to send_status.reviewed_revision on the private host.
  It computes the collector archive revision over the observed graph. Never
  accept a caller-provided revision or forward raw history to a device.
  observeSeparate(text) returns a guard-3 Snapshot and a separate binding.
  Store that binding, the Snapshot digest and the original issue/expiry times
  with the Core review token. Include the full binding in revalidation.
* Only the explicit owner action **Send new message only** can call
  send.confirm_separate. Its host.review_for must load the original private
  review by token and thread. host.confirm_new_only must atomically consume the
  review and reserve B in Core. Only the invocation returning claimed can
  call dispatch_separate. It must privately supply the reviewed request to
  sendSeparate and install a synchronous claim() reader that rechecks this
  exact invocation, owner scope and still-current reservation through submission.
  Fail closed on loss of that authority. Never turn a stored claim into another
  invocation. Times are Unix milliseconds with at most 120 seconds of validity.
* These callbacks and their authenticated transport still need Workspace
  integration and independent review. Do not enable an action before testing
  Mac and iPhone cancellation, preserved drafts, independent status cards,
  relaunch and owner rotation. Never send private keys or evidence to clients.

## Recovery

Before returning a successful observation, the collector exclusively reserves
`decision-<A>.json` with the original click identity and digests, without draft
text. Repeating that observation requires identical evidence. Neither original
journal is rewritten. A direct sender must win this same slot to accept a
click. After review, a verified guard-2 proof and a separate claim compete for
one exclusive `review-result-<A>.json`. A changed pair cannot replace the
reviewed parent. Never delete either commitment or reuse an old review from
a version without the first commitment.

For a verified plain returned click the private accepted result includes
`clickEvidence` version 1. Core must match `accountKey`, `conversationId` and
`transactionId` against the enclosing receipt and effective provider operation.
Match `textHash`, `revision` and `pairDigest` to the original click's
`text_digest`, `revision` and `pair_digest`. The latter two are SHA-256 of
the collector's JSON.stringify of the submitting record and of the matching
pair in order. Bind the verified native `userMessageId` to this result.
Recheck the first reviewed evidence under the final Core settlement lock,
including responses started before review. Missing, legacy or conflicting
evidence for a reviewed transaction must leave it unresolved. B needs its
own identity. Keep this proof private. No local file can protect against
replacement of the entire journal directory.

Explicitly partial or paginated history cannot establish acceptance or
admit a follow-up. Repeat only the status check with complete evidence. The
separate decision stores A's complete original record, B's pre-click identity
and digests. The original transaction stays unchanged. B's own file and active
pointer must both be durable before the single click. Even a returned click
leaves delivery unconfirmed until a verified receipt lookup succeeds.

Use reconcileOnly with the exact original transaction and text for each side.
A must pass its own guard-2 native message and branch checks. It cannot change
B's active proof. A verified completed B can permit an ordinary later input.
There is no automatic fallback, retry, chaining of separate claims, or expiry
of the hold. A torn fence, lost click result, missing original draft, incomplete
graph, unsupported message shape or changed session can leave status unknown.
Never remove a record to recover. The collector checks the last observable
source and renderer state. It cannot transact atomically with the remote service.

## Synthetic verification

From the repository root with the launcher dependencies available, run
`node --test --test-concurrency=1 launcher/tests/{saved-separate,saved-send,saved-family,prior-receipt}.test.cjs`.
From scripts/history run `python3 -m unittest test_reviewed_send`. The tests
use private disposable journals, simulated browser controls and synthetic
history. They do not exercise a signed-in browser.
