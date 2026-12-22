# OpenObserve telemetry check

See which metric names and label keys change, where observed label sets grow and which saved queries need a closer look. The CLI and JavaScript action use Node 24 with no installs, network access or credentials.

For automatic PR checks across repositories, use the [self-hosted GitHub App](app/README.md). It runs the [same workload on both commits](CAPTURE.md) and posts a check and one updated PR comment. The [review](app/README.md#read-the-review) suggests fixes and points to likely changed lines when the diff supports them. Live counts are optional. Publishing dashboard and alert names or [projecting ingestion cost](app/COST.md) requires separate operator settings.

## Try it offline

From this repository's root, run

```sh
node index.mjs examples/base.json examples/head.json examples/usage.json
node --test index.test.mjs
```

The same 12 checkout requests go from one `region` to two `customer_id` values. The report flags the removed key, shows 1 → 2 distinct sets and lists two visible dashboards and one alert. Check whether those queries group by region. Consider a bounded customer tier if per-customer detail is unnecessary.

Run `node index.mjs BASE HEAD [USAGE]` with file paths to print Markdown. The action takes `base`, `head` and optional `usage` file paths and appends Markdown to the [job summary](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#adding-a-job-summary). Valid comparisons exit successfully, including removals and growth. Invalid inputs and I/O errors fail the step. A failed write can leave a partial summary.

## Capture comparable metrics

1. On a trusted test machine, run the same deterministic workload before and after your instrumentation change. Fix the duration, request mix, export interval and resource metadata.
2. Send the test app's OTLP metrics to a local Collector with the [file exporter](https://opentelemetry.io/docs/specs/otel/protocol/file-exporter/) in JSON mode. Start each run with an empty file and flush before collecting it. Use one metrics request or one complete request per line.
3. Use synthetic data. Strip sensitive attributes, descriptions and exemplars. Replace identifying values with stable stand-ins that preserve the distinctions you want to measure. Review metric names, label keys and counts for publication. Anyone who can read a fixture can see its contents.

Both inputs use camelCase `ExportMetricsServiceRequest` JSON. Follow `resourceMetrics[] → scopeMetrics[] → metrics[]` as in [the example](examples/base.json). Each named metric needs exactly one of `gauge`, `sum`, `histogram`, `exponentialHistogram` or `summary` with a non-empty `dataPoints` array of objects. Resource and point `attributes` are key/value arrays with one scalar field per value (`stringValue`, `boolValue`, `intValue`, `doubleValue` or `bytesValue`). Quote large integers. Arrays and nested maps as attribute values are unsupported.

- Metric names follow OpenObserve defaults. Lowercase ASCII letters, digits, `_` and `:` survive, uppercase letters become lowercase and each run of other characters becomes `_`. Label keys retain Unicode numbers and lowercase characters, convert uppercase letters to lowercase and replace each remaining character with `_`. Names that normalize together merge. Later attributes override earlier ones, with point labels taking precedence over resource and instrumentation scope name/version.
- The checker decodes `bytesValue` from base64 and compares the resulting UTF-8 text. Invalid UTF-8 bytes count as the empty string, matching OpenObserve ingestion.
- A set is one combination of normalized keys and scalar text values per metric. Timestamps and measurements do not distinguish sets. The report compares keys and counts, so replacing one value with another can leave it unchanged. Compact bytes sum the UTF-8 sizes of the reserialized JSON requests, excluding whitespace between records.
- This is a capture estimate. The checker counts point objects without validating measurement fields, timestamps or the full protocol. It does not simulate ingestion, histogram buckets, deployment-specific transformations, stored series or billing.
- Use nonempty regular UTF-8 files up to 4 MiB each. Expanded label identities are limited to 16 MiB per capture. The report marks truncation after 50 changed metrics, 10 keys per list or 80 Unicode code points per identifier. Names containing `::` are redacted. Generated stream suffixes remain visible. Attribute values and query details stay out of the report.

## Optional private usage snapshot

On a trusted workstation, set up a private [curl netrc file](https://curl.se/docs/manpage.html#--netrc-file) at `~/.openobserve.netrc` with mode `600` and a `machine` entry matching your HTTPS host. Use the `login` and `password` of a read-only account with the intended visibility. Keep credentials outside the repository and command line. Replace the host and org below. This makes one GET and saves the response in a private temporary directory.

```sh
umask 077
private=$(mktemp -d) &&
curl --disable --proto '=https' --fail --silent --show-error \
  --netrc-file "$HOME/.openobserve.netrc" \
  --output "$private/usage.json" \
  'https://observe.example.com/api/default/metrics/usage' &&
node index.mjs examples/base.json examples/head.json "$private/usage.json"
```

`GET /api/{org_id}/metrics/usage` returns [a map under `metrics`](examples/usage.json) keyed by stored stream name. All four counts must be unsigned JSON integers within the JavaScript safe integer range. They cover dashboards, alerts, SLOs and scheduled pipelines visible to that caller. A missing snapshot or missing stream means **unknown**. A match shows a possible metric dependency. Privately review `GET /api/{org_id}/metrics/{metric_name}/usage` for the specific objects and inspect their queries for affected labels before migrating.

Histograms and exponential histograms check `_bucket`, `_count` and `_sum`. Summaries check the base name, `_count` and `_sum`. Each matching stream is shown separately because a single object can reference multiple streams.

Keep raw snapshots private and delete them when done. For CI, use synthetic counts or a reviewed allowlist of publishable names and counts. Omit `usage` if in doubt. Never expose a private snapshot to a PR job.

## Adopt in a pull request

First land this folder and a sanitized `telemetry/metrics.json` on the trusted base branch. Then copy [the workflow template](example-workflow.yml) into `.github/workflows/` in the adopting repository. Update the tracked fixture alongside instrumentation changes. The template compares the same path in the base and proposed merge using Git blobs, so a proposed symlink cannot redirect the read. It runs only the base action with read-only contents access, no persisted checkout credentials and no repository secrets. To use public counts, add `usage: trusted/telemetry/usage.json` under the last step's `with`.

To distribute the action separately, copy this folder to the root of its own repository, retaining [action.yml](action.yml) alongside `index.mjs`. Replace the local `uses` with `owner/repo@FULL_REVIEWED_COMMIT_SHA`. Pin updates to reviewed full commit hashes as the example does for [checkout v6.0.2](https://github.com/actions/checkout/commit/de0fac2e4500dabe0009e67214ff5f5447ce83dd).
