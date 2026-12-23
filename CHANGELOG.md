# Changelog

## 0.3.0 — 2026-12-22

- Add `@absolutejs/procore/health`: a `procore_api` check for `@absolutejs/health`, recorded per client operation with no wiring. A refused token or permission, or an answer over the client's limits, fails at once; the caller's own input mistakes and aborts are not counted.
- A request timeout now aborts with a `TimeoutError`, and `UNAVAILABLE` / `UPLOAD_UNAVAILABLE` carry the underlying failure as `cause`, so a timeout is told apart from an unreachable host. Codes and outcomes are unchanged.
- Every client operation now returns a promise that rejects on invalid input; `companies`, `projects` and the other list operations used to throw synchronously. Code that awaits them sees no difference.

## 0.2.0 — 2026-10-07

- Require `timeHour` and `timeMinute` when creating delivery logs, matching Procore requirements. Callers upgrading from 0.1 must supply the reviewed local delivery time.
- Add upload IDs to delivery payloads, attachment receipt identities without signed URLs, and bounded direct file uploads without forwarding OAuth credentials.
- Add caller cancellation for API and storage requests.

## 0.1.0 — 2026-10-07

- Add typed Procore catalogs and delivery-log reads/creation.
- Bound transport and pagination, preserve company/project scoping, and report uncertain writes without automatic retries.
