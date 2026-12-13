# Concept2 webhook receiver

## Optional Strava trigger

Strava activity creations can wake the same backup workflow. The notification does not identify the sport or the Concept2 result. Any activity created for the configured athlete can therefore trigger a check. GitHub Actions uses the event time in Shanghai to reconcile that day and the preceding day from Concept2. Existing valid TCX files are skipped. The hourly and overnight schedules continue independently.

1. Authorize a Strava application for the intended athlete. Check [existing subscriptions](https://developers.strava.com/docs/webhooks/) first. Strava allows one subscription per application. Leave unrelated subscriptions intact.
2. Configure independent Worker secrets `STRAVA_WEBHOOK_SECRET` and `STRAVA_VERIFY_TOKEN` (32 random bytes each, lowercase hex). Set `STRAVA_OWNER_ID` to the athlete's numeric ID. Keep callback paths and challenge query strings out of logs.
3. Register `https://<your-worker-host>/strava/<STRAVA_WEBHOOK_SECRET>` with the matching verification token. Store the returned numeric ID as `STRAVA_SUBSCRIPTION_ID`. The application secret stays with the registration client.
4. Check for a new `strava_activity_created` repository dispatch after a real upload. A successful GET challenge verifies the callback only. Ignore update and delete notices to avoid changing Concept2 records based on Strava edits.

## Concept2 delivery

Concept2 documents an endpoint URL and JSON `data` envelope for its webhooks, but a [production-tested historical fix](https://github.com/AEliu/concept2-backup/commit/6e85ed23ef956715014f1663a445b928e4361929) found top-level event fields in actual delivery. Concept2 does not document delivery signatures or configurable request headers. This Worker authenticates the endpoint with a secret URL path. Configure the webhook in the Concept2 developer portal as:

```text
https://<your-worker-host>/webhook/<WEBHOOK_SECRET>
```

Generate `WEBHOOK_SECRET` as at least 32 cryptographically random bytes encoded with base64url (43 characters); the Worker accepts 43–128 base64url characters. Keep it out of source control, logs, screenshots, and issue reports. Set it and the GitHub token as Cloudflare Worker secrets using `wrangler secret put WEBHOOK_SECRET` and `wrangler secret put GITHUB_PAT`. Use the same secret in the Concept2 URL above. For the fixed GitHub repository in `src/webhook.js`, a fine-grained `GITHUB_PAT` needs repository **Contents: write**; a classic PAT needs the `repo` scope. `C2_ACCESS_TOKEN` belongs in GitHub Actions Secrets for the Concept2 download steps, not in the Worker. A missing or malformed secret, missing GitHub token, or missing rate limiting binding causes webhook POST requests to fail closed with 503. Rotate a leaked secret by changing the Worker secret and the Concept2 endpoint URL together.

The Logbook account must authorize the **same Concept2 OAuth client** whose developer portal entry holds this URL. Confirm it under **Edit Profile → Applications → Clients**; use that client's OAuth Link if authorization is missing. A valid personal API token used by GitHub Actions does not authorize the webhook client. Concept2 sends events only for users who have authorized that client. The Worker accepts both the documented `data` envelope and the historically observed top-level event object: added/updated events carry `result.id`, deleted events carry `result_id`, and `type` identifies the event in either shape. It rejects extra top-level fields and malformed or ambiguous wrappers; equivalent event objects share the same digest.

`wrangler.toml` declares two [Cloudflare Rate Limiting API](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) bindings. One limits authenticated, valid requests to approximately ten per 60 seconds. The other limits each canonical event payload digest to approximately one per 60 seconds. These counters are local to each Cloudflare location and eventually consistent. Requests can exceed the thresholds; this is not global, strict, or permanent deduplication. Concept2 does not document a signed delivery ID or timestamp.

A request blocked by the event limiter gets HTTP 503 with `Retry-After: 60`, because the Worker cannot know whether an earlier GitHub dispatch succeeded. A failed dispatch also gets HTTP 503 with `Retry-After: 60` and can be retried after the limiter window. This may produce extra retry attempts. No Durable Object migration or new Cloudflare storage resource is required.

The Worker sends the canonical SHA-256 `event_digest` in the GitHub repository dispatch. The backup workflow serializes runs for the branch and checks GitHub Actions artifacts for a completed, unexpired `c2-webhook-<digest>` marker before doing any backup or deployment work. It uploads that marker only after the backup and Pages deployment jobs succeed. The marker has one-day retention, covering repeated attempts during that window; after expiry the same payload can run again. Existing download and statistics logic must remain idempotent as a fallback. Manual and scheduled runs do not consult this marker. An artifact lookup failure fails the preflight job, so it cannot silently treat an unknown delivery as new.

To diagnose a real delivery, compare a fresh Concept2 add/update event with a Worker POST and then a GitHub Actions `repository_dispatch` run. A direct GitHub dispatch tests only GitHub and the workflow. A scheduled reconciliation may fill a missing activity without proving Webhook delivery. `wrangler tail` can include the full secret-bearing request URL: never share its raw output; use only the time, HTTP status, `X-Request-Id`, and generic error phrase. A POST 401 points to path/secret mismatch; 400 to an invalid body; 503 `Dispatch unavailable` to Worker-to-GitHub delivery. If no POST reaches the Worker, check the client URL and authorization first.

Before any future deployment, configure the secrets and Concept2 endpoint URL, and review the rate limiter namespace IDs for uniqueness in the Cloudflare account.

Run `npm ci` and `npm test` inside `worker/` for isolated regression tests. The suite mocks GitHub; it never uses a real token or dispatches a workflow.

Reference: [Concept2 webhook documentation](https://log.concept2.com/developers/documentation/).
