# 0002. API errors carry stable codes

Status: accepted (2026-10)

## Context

Error responses used to be `{ success: false, error: "Some English sentence" }`.
Clients that wanted to react to a specific failure (`429`, or "this URL is
blocked") had to string-match prose that we were free to reword, and
internationalise poorly.

## Decision

Every error response has a top-level `code` from a closed set, next to the
human-readable `error` string. Per-URL entries carry the same `code` field, using
the SSRF guard's rejection reason (`private-address`, `blocked-host`,
`unsupported-protocol`, ...) or `capture_failed`.

Codes: `invalid_request`, `body_too_large`, `rate_limited`, `no_valid_urls`,
`too_many_urls`, `url_not_allowed`, `capture_failed`, `not_found`,
`service_unavailable`, `internal_error`.

## Consequences

- The message stays free to change; `code` is the contract.
- Adding a code is easy; renaming or removing one is a breaking change.
- The route handlers build errors through one helper (`errorResponse`), so the
  shape cannot drift between endpoints.
