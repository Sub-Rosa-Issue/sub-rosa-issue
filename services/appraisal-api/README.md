<!-- SPDX-License-Identifier: MIT -->
# `@sub-rosa/appraisal-api`

## Offline sensitivity report

The local model report reuses the normal request parser and valuation function:

```bash
pnpm --filter @sub-rosa/appraisal-api sensitivity -- \
  --baseline ./request.json --attribute quality --values '[0,50,100]'
```

It emits JSON rows in input order (or an indexed error) and does not call x402
or change the paid API/model coefficients.

x402-gated appraisal API. Agents pay per call in **USDC (SEP-41)** over Soroban;
the server self-facilitates — verifies the signed payment and settles on-chain
via RPC (no relayer, no mock) — then returns a **deterministic** valuation used
to size a sealed bid.

This package is an **integration boundary**. The HTTP shape, validation rules,
and error strings are part of the public contract. Anything documented here is
covered by fixtures in `src/fixtures/`.

## Request / response

### `POST /appraise` (x402-protected)

```json
{
  "itemRef": "sub-rosa://grant/42",
  "basePrice": 100,
  "category": "grant",
  "attributes": {
    "quality": 80,
    "demand": 60,
    "scarcity": 40,
    "risk": 20
  }
}
```

A successful response (200) returns:

```json
{
  "model": "subrosa-appraisal/v1",
  "itemRef": "sub-rosa://grant/42",
  "inputsHash": "ebbf2b155420d547f8630be982a1f87a11ab0bc3b183cbf57a1c1281779b3c14",
  "fairValue": 121.42,
  "low": 121.42,
  "high": 121.42,
  "confidence": 1,
  "suggestedMaxBid": 115.35,
  "rationale": [
    "base 100 USDC scaled by quality×1.3, demand×1.08, scarcity×0.94, risk×0.92",
    "category 'grant' multiplier ×1",
    "4/4 attributes supplied → confidence 1",
    "suggested max bid is fair value × 0.95 to preserve margin"
  ],
  "payment": {
    "transaction": "…",
    "network": "stellar:testnet",
    "payer": "G…"
  }
}
```

`POST /appraise` is **payment-protected**. Without an `X-PAYMENT` header the
server replies **HTTP 402** with the payment requirements (token, amount,
payTo, network). After the agent signs the Soroban auth entry and retries with
the header, the server settles on-chain and returns the appraisal body plus a
`payment` block carrying the on-chain transaction hash.

The other endpoints are free (used for healthchecks / discovery):

| Method | Path       | Purpose                          |
| ------ | ---------- | -------------------------------- |
| GET    | `/`        | Discovery: price, asset, network |
| GET    | `/healthz` | Health check                     |

A `POST /appraise` body larger than 8192 bytes is rejected with **HTTP 413**
`{ "error": "payload_too_large", "limitBytes": 8192 }` before the bytes are
parsed as JSON, so the request never receives a 402 payment quote.

`POST /appraise` requires `Content-Type: application/json`. A `charset`
parameter is allowed only when it is UTF-8 (`application/json; charset=utf-8`).
Any other media type, a non-UTF-8 charset, or a missing header is rejected with
**HTTP 415** `{ "error": "unsupported_media_type", "expected": "application/json" }`
and an `Accept-Post: application/json` header, before the body is read and
before any payment quote is built. Clients using `createPaidFetch` must set the
header themselves, as in the examples.

All appraisal quote challenges (`402`), paid appraisal responses (`200`), and
error responses include `Cache-Control: no-store`, `Pragma: no-cache`,
`Expires: 0`, and `X-Content-Type-Options: nosniff` so intermediary caches
never store or replay time-bound payment quotes or paid valuations.

## Schema fixtures

The canonical request/response shapes and the per-failure-mode payloads live as
JSON next to the source so integrators can copy-paste them.

| Fixture file                             | Shape                              | Expected server behavior |
| ---------------------------------------- | ---------------------------------- | ------------------------ |
| `src/fixtures/valid-request.json`        | Well-formed POST body              | `200 OK`, body matches `valid-response.json` |
| `src/fixtures/valid-response.json`       | Canonical 200 body                 | Stable shape, every field documented above |
| `src/fixtures/missing-fields.json`       | `itemRef` and `basePrice` omitted  | **400** — `itemRef must be a non-empty string` |
| `src/fixtures/wrong-types.json`          | Arrays / strings where scalars expected | **400** — `itemRef must be a non-empty string` (first field checked) |
| `src/fixtures/oversized-text.json`       | `itemRef` / `category` past the documented length caps | **400** — `itemRef must be at most 256 characters` (and `category` cap of 64) |
| `src/fixtures/invalid-score-values.json` | Attribute scores of wrong JSON type | **400** — `attributes.<field> must be a number` |
| `src/fixtures/unknown-fields.json`       | Extra top-level key (e.g. mistyped payment field) | **400** — `request contains unknown fields` |

These are the **exact** payloads exercised by `src/appraisal-fixtures.test.ts`.
The fixture names are exported from `src/fixtures/index.ts` for use in other
packages should they want to assert against the same payloads.

## Generated local examples

`fixtures/appraisal-cases.v1.json` is the versioned catalog for the model
examples. It includes every supported category, the default attribute scores,
single-attribute comparisons, and the inclusive 0/100 score boundaries. The
generator parses every request with `parseAppraisalRequest`, then calls the
local deterministic model; it does not call the payment or HTTP service.

```bash
pnpm --filter @sub-rosa/appraisal-api examples
pnpm --filter @sub-rosa/appraisal-api examples -- --check
```

The generated [Markdown table](docs/generated/appraisal-examples.md) and
[structured JSON](docs/generated/appraisal-examples.json) share those exact
model results. Check mode reports changed case IDs and never rewrites either
file. Supported category multipliers are `grant`, `rfp`, `bounty`, `spectrum`,
`procurement`, and `collectible`; an unknown category continues to use the
neutral multiplier.

## Validation rules (stable)

The validator returns **human-displayable** error strings. Treat them as part
of the public contract; if you change one, update the matching fixture and the
matching test.

| Rule | Error message |
| ---- | ------------- |
| `itemRef` missing / not a string / empty | `itemRef must be a non-empty string` |
| `itemRef` longer than 256 characters      | `itemRef must be at most 256 characters` |
| `basePrice` not a finite number > 0       | `basePrice must be a finite number > 0` |
| `category` present but not a string       | `category must be a string` |
| `category` longer than 64 characters      | `category must be at most 64 characters` |
| `attributes` present but not an object    | `attributes must be an object` |
| Any score not a finite number (string, boolean, array, object, null, NaN, Infinity) | `attributes.<field> must be a number` |
| Unknown top-level or attribute key        | `request contains unknown fields` |
| Body is not a JSON object                 | `body must be a JSON object` |

The request schema is **closed**: only the documented top-level keys
(`itemRef`, `basePrice`, `category`, `attributes`) and attribute keys
(`quality`, `demand`, `scarcity`, `risk`) are accepted. Unknown keys produce
the stable `request contains unknown fields` message and never echo submitted
values. Over HTTP, `AppraisalInputError` maps to **400**
`{ "error": "Invalid appraisal request" }`.

Numeric scores outside `0..100` are **clamped** rather than rejected: integrators
may submit raw 0–100 survey data without coercing it first. NaN/Infinity *are*
rejected because they would otherwise propagate invalidly into the math.

## Quick start

```bash
pnpm appraisal:start   # boots the server on :4021
pnpm appraisal:test    # unit + fixture tests (no external calls)
pnpm appraisal:typecheck
```

For a paid end-to-end against testnet:
```bash
pnpm appraisal:e2e     # x402 handshake + on-chain settlement
```

## Quote rate limit

`POST /appraise` checks a quote-creation limiter after payment is verified and before `buildAppraisalQuote`. When the limiter refuses, the response is HTTP 429 `{ "error": "appraisal quote rate limit exceeded" }` with `Retry-After` set to the remaining window rounded up to whole seconds (minimum 1). No quote is returned and the authorized payment is not settled.

`X-Forwarded-For` is ignored by default. Set `TRUSTED_PROXY_IPS` to the comma-separated socket addresses of trusted gateways, or pass `trustedProxyIps` to `buildAppraisalServer`. The gateway must replace the header or append the real client address, which is the only forwarded value the service uses.

The default adapter is `createMemoryQuoteRateLimiter`: a fixed window of 30 quotes per 60 seconds per client address, retaining at most 1,000 keys. It is for a single development process. Production should pass `quoteRateLimiter` on `buildAppraisalServer` with an implementation of `QuoteRateLimiter` backed by a shared store. The interface is `take(key, nowMs) -> { allowed, retryAfterMs }`.

## Offline calibration report

`buildCalibrationReport` compares the current `appraise()` function against a
labeled local dataset. It is pure and offline: no HTTP, RPC, payment quote, or
paid request is made. Every report states `paidRequests: 0` and
`networkRequests: 0`, in text and JSON output.

### Dataset shape

```json
{
  "rows": [
    {
      "id": "grant-42",
      "group": "grant",
      "expected": 121.42,
      "request": {
        "itemRef": "sub-rosa://grant/42",
        "basePrice": 100,
        "category": "grant",
        "attributes": { "quality": 80, "demand": 60, "scarcity": 40, "risk": 20 }
      }
    }
  ]
}
```

- `id`: required non-empty string, at most 256 characters.
- `group`: optional non-empty string, at most 64 characters. If omitted, the
  request `category` is used, then `uncategorized`.
- `expected`: labeled expected fair value in USDC. Must be finite, `>= 0`
  (zero is valid), and `<= 1000000000`. Values are rounded half up to cents.
- `request`: validated by `parseAppraisalRequest` (closed schema, length caps,
  attribute clamping) and priced by `appraise()`.
- Unknown row or top-level keys are rejected. At most 1000 rows are evaluated;
  extra rows are excluded with `row_limit_exceeded`.

Malformed rows do not fail the report. They are listed in `excluded` with the
row index, optional valid `id`, a stable `reason`, and a message that never
echoes submitted values. Evaluated rows and exclusions always add up to
`totalRows`.

### Units, errors, and rounding

All monetary values are USDC at 0.01 precision. Row errors are computed in
exact integer cents:

- `signedErrorUsdc = predicted - expected` (positive means the model
  overestimates).
- `absoluteErrorUsdc = |signedError|`.
- Summary means (`meanSignedErrorUsdc`, `meanAbsoluteErrorUsdc`) are rounded
  half away from zero to the nearest cent. `maxAbsoluteErrorUsdc` is exact.

Each group summary also counts `overestimates`, `underestimates`, and
`exactMatches`. Group keys are sorted by code-point order, so output is
independent of locale and input group order. The overall summary covers all
evaluated rows, and its means are `null` (text: `n/a`) when no rows were
evaluated.

### Reproducible example

The sample dataset is `src/fixtures/calibration-sample.json` (3 valid rows and
1 malformed row):

```bash
pnpm --filter @sub-rosa/appraisal-api calibration src/fixtures/calibration-sample.json --format text
```

Expected output:

```text
Appraisal pricing calibration report
model: subrosa-appraisal/v1
rounding: amounts in USDC at 0.01 precision; expected values rounded half up to cents; row errors in exact cents; summary means rounded half away from zero to cents
paid requests: 0
network requests: 0
rows: total=4 evaluated=3 excluded=1

Evaluated rows:
  #0 grant-42 [grant] expected_usdc=121.42 predicted_usdc=121.42 signed_error_usdc=0.00 absolute_error_usdc=0.00
  #1 spectrum-7 [spectrum] expected_usdc=180.00 predicted_usdc=200.00 signed_error_usdc=20.00 absolute_error_usdc=20.00
  #2 zero-baseline [grant] expected_usdc=0.00 predicted_usdc=80.00 signed_error_usdc=80.00 absolute_error_usdc=80.00

Group summaries:
  grant: count=2 mean_signed_error_usdc=40.00 mean_absolute_error_usdc=40.00 max_absolute_error_usdc=80.00 overestimates=1 underestimates=0 exact_matches=1
  spectrum: count=1 mean_signed_error_usdc=20.00 mean_absolute_error_usdc=20.00 max_absolute_error_usdc=20.00 overestimates=1 underestimates=0 exact_matches=0

Overall:
  count=3 mean_signed_error_usdc=33.33 mean_absolute_error_usdc=33.33 max_absolute_error_usdc=80.00 overestimates=2 underestimates=0 exact_matches=1

Excluded rows:
  #3 bad-base-price invalid_request: request: basePrice must be a finite number > 0
```

Use `--format json` for the same report as stable, 2-space indented JSON:

```bash
pnpm --filter @sub-rosa/appraisal-api calibration src/fixtures/calibration-sample.json --format json
```

The module exports `buildCalibrationReport`, `formatCalibrationReportText`, and
`formatCalibrationReportJson` from `@sub-rosa/appraisal-api` for programmatic
use.

## Offline regression (`pnpm --filter @sub-rosa/appraisal-api regression`)

`src/regression-cli.ts` runs an **offline** fixture-regression comparison: it re-appraises a bounded request set with the local `appraise()` model (no network, no payment, no x402 endpoints) and diffs each record against a previously recorded baseline fixture revision.

```
node --import tsx src/regression-cli.ts \
  --requests requests.json --baseline baseline.json \
  [--max-records 1000] [--fair-value-threshold 0.01] [--suggested-max-bid-threshold 0.01] \
  [--output regression-summary.json]
```

- `--requests`: JSON `{ "requests": [...] }` or a bare array of appraisal requests.
- `--baseline`: A JSON array of recorded outputs or a fixture with a `records` array (`{ itemRef, inputsHash, fairValue, suggestedMaxBid }`, see `src/fixtures/baseline-rev-1.json`).
- `--max-records` (default 1000): hard cap on the request set; oversized sets fail with a clear error before any appraisal.
- Thresholds are relative differences; default 1% for both `fairValue` and `suggestedMaxBid`. A difference at or below the threshold matches; above it is an output-only change.

Each record is classified as exact match, output-only change, input-changed (inputs drift), duplicate (reported, never silently dropped), or missing in either direction. The JSON summary contains counts, per-item diffs, threshold metadata, duplicate/missing diagnostics, and `status`/`exitCode` (0 = pass, 1 = fail) for CI regression checks. See `src/regression.ts` for the API.

## Determinism

The valuation is a pure function of `(itemRef, basePrice, category, attributes)`.
`inputsHash` is `sha256` of the canonical-JSON form (sorted keys, sorted
attribute keys) so an auditor can bind a paid appraisal to the exact request
that produced it. Two structurally identical requests with differently ordered
keys hash to the same value.

## Local workload benchmark

`pnpm appraisal:benchmark` runs the checked-in fixture workload through the
in-process `parseAppraisalRequest` + `appraise` functions. It never creates a
payment quote, starts an HTTP server, or contacts the x402 facilitator, so the
benchmark cannot move funds or reach a live service.

The workload lives in `src/fixtures/benchmark-workload.json` and is bounded:
at most 32 groups, 1,000 requests per group, 100 warm-up runs, and 1,000
measured runs. Warm-up passes execute the same requests but contribute nothing
to counts, timing samples, or the output digest.

```bash
pnpm --silent appraisal:benchmark --warmup 1 --runs 2
```

Example output (timings vary by machine; the structure and counts do not):

```json
{
  "version": "subrosa-appraisal-benchmark/v1",
  "model": "subrosa-appraisal/v1",
  "config": { "warmupRuns": 1, "measuredRuns": 2, "groupCount": 3 },
  "groups": [
    {
      "name": "grant",
      "requestCount": 2,
      "warmupRuns": 1,
      "measuredRuns": 2,
      "counts": { "attempts": 4, "successes": 4, "failures": 0 },
      "timing": {
        "samples": 4,
        "minMs": 0.02,
        "meanMs": 0.04,
        "p50Ms": 0.03,
        "p90Ms": 0.07,
        "p95Ms": 0.07,
        "p99Ms": 0.07,
        "maxMs": 0.07,
        "totalMs": 0.16
      },
      "failures": [],
      "outputDigest": "…"
    }
  ],
  "totals": { "attempts": 10, "successes": 10, "failures": 0, "samples": 10, "totalMs": 1.376 }
}
```

Invalid request bodies are counted as failures with their stable validator
message and a 1-based measured-run index. They do not abort the run, and the
raw input is never echoed into the report. An empty group reports zero counts
and `null` percentiles.

## License

MIT — see the root `LICENSE`.
