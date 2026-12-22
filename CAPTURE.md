# Capture a pull request's metrics

The [GitHub App](app/README.md) asks the protected branch to run the same test twice. Each dispatch gets a fresh GitHub-hosted runner and measures one commit. The App compares the two summaries using the repository policy on the App server. The [offline action](README.md) remains available for reviewed files.

## Try the capture locally

Use Node 24 on Linux or macOS. The direct CLI executes the command you give it on your machine. Run only a trusted workload here. From this repository's root, run

```sh
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
node capture.mjs "$sha" -- node examples/workload.mjs
```

The [synthetic example](examples/workload.mjs) exports 12 checkouts across three samples. Each sample adds one point. Two samples share a region, so the summary contains three points and two distinct sets. The SHA in this demo is a placeholder.

```json
{"version":2,"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":494,"metrics":[{"name":"checkout_requests","keys":["region"],"kinds":["sum"],"sets":2,"points":3}]}
```

For a repeatable comparison, run the same command on each trusted checkout with its actual `git rev-parse HEAD` as the first argument. Redirect stdout to a separate file for each successful run. Keep both summaries private until you have reviewed their contents. From this folder you can compare the files without the App.

```sh
node --input-type=module - base.json head.json <<'JS'
import { readFileSync } from "node:fs";
import { evaluate, parseSummary } from "./policy.mjs";
const [base, head] = process.argv.slice(2).map(path => parseSummary(readFileSync(path, "utf8")));
console.log(evaluate(base, head, undefined, { maxAddedSets: 0 }).markdown);
JS
```

## Adopt in a repository

**Upgrade the App first.** It accepts version 1 and 2 artifacts, including comparisons across versions. Then update all three trusted scripts together. Version 2 adds a positive point count per normalized metric across all batches. The App checks that each set count fits within its point count and the run fits the point budget. [Production projections](app/COST.md) require version 2 on both commits.

1. On the protected base branch, put `index.mjs`, `capture.mjs` and `policy.mjs` together under `scripts/telemetry-check/`. Copy [capture-workflow.yml](capture-workflow.yml) to `.github/workflows/telemetry-capture.yml`. Include that workflow on the default branch for [workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event). Protect the workflow and receiver files with review requirements.
2. Put the synthetic example at `telemetry/workload.mjs` to test the wiring. Land it on the base branch before opening a test PR. Change `region` to `zone` in the PR and check for a removed key in the comment and check run.
3. Replace the example with a deterministic test that imports your instrumented application, runs a fixed request mix against local dependencies, then waits for the metrics exporter to flush and shut down. Set synthetic resource attributes and fix the run duration, random seed and export frequency. Fail the process on a partial workload or export error. No production traffic, credentials or identifying data should enter this test.
4. Configure the App for this repository and protected branch. Start in advisory mode. When the baseline is stable, choose enforcement thresholds and decide whether to require the check.

The command runs from the proposed or base checkout. It receives `PATH` and two [OTLP exporter settings](https://opentelemetry.io/docs/specs/otel/protocol/exporter/).

| Variable | Value |
| --- | --- |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | `http://127.0.0.1:<ephemeral port>/v1/metrics` |
| `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL` | `http/json` |

Use an exporter supporting uncompressed [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/). Send one complete UTF-8 metrics request per POST with `Content-Type: application/json`. Await the HTTP 200 response and flush before exit. If your SDK only sends protobuf, use an adapter in the workload to emit the same JSON structure as [the example](examples/base.json). Each run needs at least one metric. The [offline normalization and measurement limits](README.md#capture-comparable-metrics) also describe what the receiver counts. The byte and volume limits below apply to the streaming receiver.

The pinned Node image has no application dependencies. For other runtimes or libraries, prepare a reviewed image with dependencies and Node 24 installed, pin its digest in the trusted workflow and adjust the fixed command after `--`. Keep the validation container on the original trusted image. The source mount is read-only. Use `/tmp` for scratch data. Never install packages from a PR on the runner.

## Limits and trust

| Per run | Limit |
| --- | --- |
| Receiver | 120 seconds, 8 connections, 4,096 requests |
| JSON bodies | 4 MiB per request, 64 MiB total, 64 MiB compact JSON |
| In-memory label identities | 64 MiB expanded across all points, including repeated resource labels |
| Observations | 1,000,000 points, 10,000 metric names, 256 distinct keys per metric |
| Names and keys | 512 Unicode characters each |
| Summary | 4 MiB for one `telemetry.json` in artifact `telemetry`, one day retention |

The workflow gives the workload one CPU, 768 MiB memory, 64 processes and 64 MiB of scratch space. Docker disables external networking, drops capabilities and runs as an unprivileged user. The container gets read-only code, no persisted checkout credentials, no secrets and no Docker socket. Keep the workflow on fresh GitHub-hosted runners. The direct CLI has no container isolation.

Invalid or excessive exports, missing data, timeouts and unsuccessful exits fail the run. The receiver discards workload output. A second container with only trusted code verifies the summary and requested SHA before upload. The artifact contains the SHA, compact byte count, normalized metric names, label keys, kinds, set counts and point counts. Label values remain in receiver memory. The workload controls what it emits and can omit or fabricate measurements. Review changes to the workload itself, and treat names, keys and counts as public. The checker cannot detect a secret deliberately encoded in those fields.

## Choose a policy

Set `policy` in each repository's server configuration. All fields are optional. This example reports violations without blocking a PR. Replace the illustrative rates with your own assumptions, or omit `pricing` to skip estimates.

```json
{
  "mode": "advisory",
  "maxAddedSets": 10,
  "maxByteGrowthPercent": 5,
  "blockReferencedRemovals": true,
  "pricing": { "monthlyCaptures": 30000, "usdPerGB": 0.5 }
}
```

- `mode` defaults to `advisory`. In `enforce` mode any violation fails the check. Integration or capture failures cannot produce a passing analysis.
- `maxAddedSets` caps the increase in distinct label sets for **each** metric. New metrics start at zero. A new ID-like key such as `customer_id` warrants a check for unbounded growth. For a small set of reasons, check whether the extra combinations are expected. Both use the same threshold. `maxByteGrowthPercent` caps the percentage increase in total compact JSON bytes. Equality passes both limits.
- `blockRemovals` flags a removed metric, a removed key or any change to the set of metric kinds. `blockReferencedRemovals` narrows this test to baseline streams with a positive visible usage count and requires configured OpenObserve access. Enabling both applies the broader rule. A metric counts once for breaking changes. Check dependent queries before migrating. Missing counts mean unknown usage. A positive count alone cannot establish that a query needs a particular key.
- `pricing` multiplies compact bytes divided by 1,000,000,000 by `monthlyCaptures` and `usdPerGB`. This compact JSON scenario assumes repeating the exact workload, with no adjustment for compression, storage or deployment-specific pricing. Omit it when using `openobserve.cost`.

Policy evaluates every metric. The report shows up to 20 violations, 50 changed metrics and 10 keys per list, marks omissions and stays within 48 KiB. To investigate a failed run, reproduce it with trusted code locally, verify the exporter protocol and flush, and check the limits before increasing workload size.
