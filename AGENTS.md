# Source layout

Place source files and their `.test.ts` files together under `src/<feature>/`. Use short names within each folder, such as `quota/monitor.ts`. Keep native desktop package files in `rune/` and their build inputs in `src/rune/`.

# Refresh and caching

Refresh only on a concrete trigger: first use, an explicit refresh, or a relevant event such as an account switch or a completed run. Never poll, including through recurring timeouts. Cache expiry marks data stale; reload on the next trigger.

Key cached results by account and all inputs that affect the result. Reuse fresh entries and share one in-flight request per key. Invalidate only affected entries when their source changes. Explicit refresh bypasses cached values. Discard late responses for invalidated entries and keep failed requests retryable.

When changing refresh behavior, test that idle time causes no reads, repeated triggers share work, and invalidation fetches fresh data without leaking results across accounts.

# Token usage

Use `formatTokens` from `src/usage/month.ts` for every user-facing token count, including chart labels, hover details, and tooltips. Start at millions (M), use fractional millions for smaller counts, and scale up to billions (B), trillions (T), and larger units. Keep full counts for storage, calculations, and API responses.
