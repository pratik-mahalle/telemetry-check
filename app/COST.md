# Estimate changes in production ingestion

Enable this only when everyone who can read the check or PR comment may see the named streams' production volumes, dates, price per GB and estimated cost changes. A PR can influence its own point counts and trigger this disclosure. Keep the refresh script and its credentials on an operator-controlled machine, outside the repository, image, workflow and App environment. The App only needs the aggregate file and its existing metrics usage access.

## Prepare a private baseline

1. Confirm [usage reporting](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/config/src/config/mod.rs#L2701-L2708) has covered at least seven complete UTC days. Check that reporting was healthy and retention covers the period. For `local` or `both` mode, OpenObserve [writes usage](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/core/src/self_reporting/ingestion.rs#L393-L416) to the `usage` log stream in `_meta`. Prefer the organization's own copy when enabled and available. For that copy, replace `_meta` in the URL below with the organization ID. For remote-only reporting, use the destination holding those same usage rows.
2. Set up a separate read-only operator account for that stream. If OSS permissions cannot provide a restricted reader, use an operator-managed read-only gateway that only serves this fixed aggregate for the approved streams. The gateway must reject arbitrary SQL, other organizations and all other routes. Leave projections disabled if neither option is available. Store the matching HTTPS host, login and password in a [curl netrc file](https://curl.se/docs/manpage.html#--netrc-file) at `~/.openobserve.netrc` with mode `600`. Never grant the App access to organization-wide billing logs.
3. Prepare a private directory on the App host. The example assumes the refresh runs under the service user's numeric UID, the directory has mode `700` and the App sees it through a [read-only directory mount](README.md#run-one-instance). Keep the netrc file outside the mount.

Run this with Bash and Node 24 from `app` daily after yesterday's usage has arrived. Replace the HTTPS host, organization, directory and explicit stream list. Choose one to 500 unique normalized names approved in the repository's `openobserve.streams`. Use a separate file per repository.

```bash
set -euo pipefail
umask 077
dir=/secure/telemetry/baselines
org=default
streams=(checkout_requests)
query=$(node cost.mjs --org "$org" "${streams[@]}")
tmp=$(mktemp "$dir/.checkout.XXXXXX")
trap 'rm -f "$tmp"' EXIT
printf '%s\n' "$query" | curl --disable --proto '=https' --fail --silent --show-error \
  --netrc-file "$HOME/.openobserve.netrc" --max-time 120 --max-filesize 4194304 \
  --header 'Content-Type: application/json' --data-binary @- --output "$tmp" \
  'https://observe.example.com/api/_meta/_search?type=logs'
node --input-type=module - "$tmp" "$org" "${streams[@]}" <<'JS'
import { readBaseline } from "./cost.mjs";
const [path, org, ...names] = process.argv.slice(2);
const week = readBaseline(path, org, Date.now());
if (!week || week.gb.size !== names.length || !names.every(name => week.gb.has(name))) {
  console.error("Incomplete usage export. Keeping the previous baseline.");
  process.exit(1);
}
JS
mv -f "$tmp" "$dir/checkout.json"
```

The generator writes a search request to stdout and makes no network calls. It filters the exact `org_id`, `stream_type = 'metrics'`, `event = 'Ingestion'`, `unit = 'MB'` and listed streams. It requests one [usage aggregate](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/usage_reporting/src/lib.rs#L734-L767) with a sum of `size` per stream, year, month and day from seven days ago at midnight UTC up to today's midnight UTC. The saved file is the untouched search response with daily aggregates. Keep the file private. Refresh by atomic replacement so a failed export leaves the prior file in place.

**Dedicated single-organization OSS only.** The OSS reporter [clears the organization ID](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/core/src/self_reporting/ingestion.rs#L153-L157) before grouping usage. If all historical rows in this deployment and reporting destination belong to this one organization, replace the query assignment with `query=$(node cost.mjs --org "$org" --single-org-oss "${streams[@]}")`. This filters exclusively for `org_id = ''` and labels the result with your declared organization. The App cannot verify that attribution independently. Never use this flag for shared usage, multiple tenants or an uncertain history. Leave cost disabled when attribution is unavailable.

## Configure and interpret

After upgrading the App and [trusted capture scripts](../CAPTURE.md#adopt-in-a-repository), add this object as `openobserve.cost` in the [repository settings](README.md#live-counts-and-optional-publication). Use your own positive USD price per decimal GB. Remove `policy.pricing` first.

```json
{
  "baselineFile": "/run/telemetry/baselines/checkout.json",
  "usdPerGB": 0.5
}
```

For each eligible stream, the projection is

```text
USD change per 30 days = sum(usage_mb) × 1,048,576 / 1,000,000,000
                         × 30 / 7 × (head_points - base_points) / base_points × usdPerGB
```

OpenObserve [reports ingestion by stream](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/core/src/metrics/ingest.rs#L589-L605) and [measures size](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/core/src/ingestion/mod.rs#L722-L736) in [binary MB](https://github.com/openobserve/openobserve/blob/243ffd43abc2fdfb092496d9d05aee3c77b1f44c/src/config/src/config/mod.rs#L242). At the illustrative rate above, 1,024 MB per day for seven days and a change from 10 to 15 captured points project **+$8.05 per 30 days**. Fewer points yield a negative estimate.

- Use identical workloads, export intervals and run durations. The projection assumes a representative production week, comparable traffic and constant bytes per point. Label width, processing, dropped usage reports, discounts, storage and query costs can change the actual bill. Daily totals cannot prove every hour was reported.
- Both captures must have point counts and the same single sum or gauge with changed volume. An exact allowlisted stream must map uniquely on both sides. New or removed metrics, kind changes and collisions with generated histogram or summary streams have no reliable ratio. Changes in distinct sets or compact JSON bytes alone produce no projection.
- If redaction or truncation makes two captured names look identical, the report withholds their estimates even when only one stream has a baseline.
- The App rereads a regular UTF-8 file up to 4 MiB for each eligible analysis. It rejects symlinks, partial or failed searches, mixed organizations, invalid dates, duplicate days and unsafe amounts. Each estimated stream needs seven positive daily totals ending yesterday or the day before in UTC. Missing or stale data leaves a visible gap. The report shows up to five estimates and notes omissions. Estimates never change enforcement.
