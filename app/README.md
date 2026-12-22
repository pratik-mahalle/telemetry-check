# Self-hosted OpenObserve GitHub App

Run one Node 24 service with a persistent SQLite volume for several GitHub.com repositories and installations. Each eligible PR gets an **OpenObserve telemetry** check and one updated comment. The App compares metrics from the base and head commits, applies the operator's [policy](../CAPTURE.md#choose-a-policy) and suggests fixes. Start in advisory mode.

For a local demonstration without GitHub, credentials or a service, use the [offline example](../README.md#try-it-offline) or [capture a synthetic workload](../CAPTURE.md#try-the-capture-locally).

## Read the review

The check and comment show the policy outcome first, then guidance for changes that deserve attention, followed by the inventory. In a [local test](worker.test.mjs), a change to `checkout_requests` replaces `region` with `customer_id` and increases the observed label sets from one to two. A reviewer can inspect the suggested line in `src/checkout.js`, check whether the *Checkout health* dashboard groups by region and consider moving per-customer IDs to traces.

In that test the captured point count also doubles. With a production baseline of 1,024 MiB per day and a fictional $0.50 per GB, the projected increase is **$16.11 over 30 days**. If only the label sets double, the App cannot infer an ingestion cost change.

For relevant changes the App [reads changed files](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10#list-pull-requests-files) with its existing Pull requests permission. A literal match is a lead. Right-side lines refer to the head commit. Left-side lines refer to the PR diff, whose merge base can differ from the captured base. The App skips uncertain locations. It processes patches in memory and publishes no patch text. Review repository paths for publication as well as metric and key names.

Gaps in source, detailed usage or cost data leave the policy decision intact. Invalid captures or a failed configured aggregate usage request still fail the analysis.

Each analysis has a 30-minute deadline. A file listing needs more than three minutes left to allow for three pages and possible token renewals. Each detail request needs more than 105 seconds left. Both thresholds include 90 seconds for the current PR's freshness checks, comment and check publication.

The worker waits one second after the entire batch settles before polling again. The earliest unexpired deadline of any other pending analysis must leave an additional 241 seconds beyond those thresholds. This covers the one-second pause and 16 requests at 15 seconds each for a ready poll and publication, including both artifacts and live counts. Completed jobs and jobs in the `stopping` state are excluded. Skipped lookups appear as unavailable alongside local recommendations. Multiple queued batches, unfinished captures, extra comment pages or retries can still exhaust the deadline.

| Review component | Limit |
| --- | --- |
| GitHub file list | Three pages of 100 files, 4 MiB per response. Three full pages leave the list unconfirmed, so the App omits source locations |
| Relevant patches | 1 MiB and 20,000 lines. At most one likely location per metric |
| Guidance | Eight priority metrics, three keys per group, 10 KiB including dependency details |
| Cost projections | Five estimates |
| Entire report | 48 KiB |

## Register and stage

1. Pick a test repository. Follow [capture setup](../CAPTURE.md#adopt-in-a-repository) to land the receiver, pinned workflow and deterministic workload on the protected base branch. The workflow must also exist on the default branch. Review changes to those files. Use fresh GitHub-hosted runners.
2. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app). Set a webhook URL such as `https://checks.example.com/webhooks/github`, content type `application/json`, TLS verification and a strong random [webhook secret](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries). Subscribe to **Pull request** events.
3. Grant repository read/write for [Actions](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event), [Checks](https://docs.github.com/en/rest/checks/runs) and [Pull requests](https://docs.github.com/en/rest/issues/comments). Keep [metadata read access](https://docs.github.com/en/rest/repos/repos#get-a-repository). The workflow has its own read-only contents permission.
4. Generate a private RSA key. Record the numeric App ID and separately the [bot user ID](https://github.com/actions/create-github-app-token/blob/main/README.md) from `GET https://api.github.com/users/APP-SLUG%5Bbot%5D`. The service uses the bot ID to identify its own comment. Install only on selected repositories. Record each installation ID and the repository's numeric ID and full name from the installation or a trusted webhook delivery.
5. Configure and start the service below. Open a same-repository, non-draft PR that changes the synthetic example's `region` key to `zone`. Expect two workflow runs, one check and one comment. Push another commit to verify the comment updates. Validate thresholds before choosing `mode: "enforce"` and requiring this App's check in branch protection.

Confirm the delivery format on the staging PR. This service targets [GitHub.com API version 2026-03-10](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event) and requires each dispatch to return a workflow run ID. For a download, the only supported redirect is HTTPS to an [Azure Blob host](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) under `*.blob.core.windows.net` with a single nonempty [SAS signature](https://learn.microsoft.com/en-us/rest/api/storageservices/create-service-sas). The App sends no GitHub credentials to the storage host and rejects other delivery formats. Check both run IDs in history and verify both summaries reach the report. Keep signed URLs out of logs.

**Upgrading an installation?** Deploy the App first. It accepts version 1 and 2 summaries. Then update `index.mjs`, `policy.mjs` and `capture.mjs` together on the protected branch of each repository using the [trusted workflow](../capture-workflow.yml). Version 2 adds observed point counts for cost projections. Verify a staging PR before enabling optional publication. To roll back to a version 1 App, revert the capture files first and drain jobs using version 2.

## Configure

Copy [config.example.json](config.example.json) **outside the checkout**. Replace the example identifiers and branch names. Each repository has one installation, one protected base branch and its own policy. Remove the second example to run without live access. Settings and credentials come only from the service operator. Restart after changes.

| Variable | Value |
| --- | --- |
| `GITHUB_APP_ID`, `GITHUB_BOT_ID` | Positive decimal IDs |
| `GITHUB_PRIVATE_KEY_FILE` | Path to the App's unencrypted RSA PEM, at least 2048 bits |
| `GITHUB_WEBHOOK_SECRET` | Same secret as the registered webhook |
| `TELEMETRY_CONFIG` | Path to the operator JSON |
| `TELEMETRY_DB` | Absolute path to a writable persistent SQLite file. The image defaults to `/data/telemetry.sqlite` |
| `HOST`, `PORT` | Optional IP address and port, default `127.0.0.1` and `8080` |
| `CHECKOUT_O2_AUTH` | Only for the second example. A complete HTTP Authorization header value from a read-only account |

Keep secrets in a private service environment or secret store. Allow only the service account to read the key, settings and volume. Never pass secret values on a command line or to the PR workflow. The service exchanges an [App JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) for a [repository-scoped installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

### Live counts and optional publication

For live counts, set `openobserve.url` to an HTTPS origin without a path, query, fragment or credentials. Set `org` to letters, digits, underscores or hyphens. Put the **name** of a dedicated environment variable in `authorizationEnv`. List exact normalized stream names in `streams`, including any histogram suffixes. The App requests `GET /api/{org}/metrics/usage` once after both captures succeed. Only allowlisted counts may appear on GitHub. Review the [visibility limits](../README.md#optional-private-usage-snapshot) with the repository owners. A missing match means unknown usage.

Never give the App root or administrator credentials. Some OSS installations lack a suitable read-only role. In that case, keep live access off or point `openobserve.url` at a gateway with a dedicated App credential. Restrict that credential to `GET /api/{org}/metrics/usage` for the configured organization. Only when details are enabled, also permit `GET /api/{org}/metrics/{stream}/usage` for the exact allowlisted streams.

Leave `openobserve.details` absent or `false` for counts only. Setting it to `true` authorizes publication of dashboard and alert titles and IDs to everyone who can read the PR or check. These may identify internal services or customers. Verify that every object visible to the service account for the listed streams is suitable for that audience. Restrict the account and stream list accordingly. A PR can trigger these lookups by changing its instrumentation.

For removals, lost labels and kind changes, the App can then request `GET /api/{org}/metrics/{stream}/usage` for up to five distinct allowlisted streams from the base capture, one at a time. It stops at the first error and shows up to three dashboard or alert references per stream. A parsed reference suggests possible impact. Text-only matches need manual confirmation. Inspect the actual query to see whether it uses a removed label. The App continues to use aggregate counts for `blockReferencedRemovals`.

To publish a [30-day cost projection](COST.md), add a `cost` object under `openobserve` in the chosen repository. This example uses a fictional price.

```json
{
  "baselineFile": "/run/telemetry/baselines/checkout.json",
  "usdPerGB": 0.5
}
```

Use an absolute path to a private aggregate file and a finite positive price per decimal GB. Confirm permission to publish production volumes, dates and pricing on GitHub. Refresh the file separately using the [operator instructions](COST.md). The App reads it for each eligible analysis and needs no access to organization-wide billing logs. Remove `policy.pricing` first. That compact JSON scenario and `openobserve.cost` are mutually exclusive.

## Run one instance

From this directory, with Node 24 and the environment above, run

```sh
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

For Docker, put the environment file at `/secure/telemetry/app.env`. Set the key and config paths inside the container to `/run/telemetry/app.pem` and `/run/telemetry/config.json`. Make both readable by the image's unprivileged `node` user. Build from the repository root and bind the published port to loopback.

```sh
docker build -t telemetry-app .
docker run -d --name telemetry-app --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --env-file /secure/telemetry/app.env \
  --mount type=bind,src=/secure/telemetry/app.pem,dst=/run/telemetry/app.pem,readonly \
  --mount type=bind,src=/secure/telemetry/config.json,dst=/run/telemetry/config.json,readonly \
  --mount type=volume,src=telemetry-db,dst=/data \
  -e HOST=0.0.0.0 -p 127.0.0.1:8080:8080 telemetry-app
curl --fail --silent http://127.0.0.1:8080/healthz
```

For cost projections, add `--mount type=bind,src=/secure/telemetry/baselines,dst=/run/telemetry/baselines,readonly` to `docker run` before the image name. Mount a dedicated directory so the service sees atomic file replacements. Make files readable by the container's `node` user. Keep baselines outside the build context and the PR workflow.

Terminate TLS at a reverse proxy. Forward only `POST /webhooks/github`, preserving raw bytes, content type, `X-Hub-Signature-256`, `X-GitHub-Event` and `X-GitHub-Delivery`. Disable request body logging. Restrict outbound access to the GitHub API, signed artifact download hosts and configured OpenObserve origins. Keep `GET /healthz` private. A 200 checks the process and database read path only.

## Operation and recovery

- Signed `opened`, `synchronize`, `reopened` and `ready_for_review` events qualify. The service checks the repository ID and name, installation, branch and both SHAs. Forks, drafts and unconfigured targets are ignored. The body limit is 1 MiB. A 202 means durable acceptance, 200 a duplicate and 204 an ignored event. A 401 usually means a bad secret or altered body.
- A single service runs up to four PRs at once, one analysis at a time per PR. It rechecks both commits and PR state before dispatch and publication. GitHub mutations can race a new push. Check the SHA in the comment. Superseded work cannot publish a successful result after a failed freshness check. Already dispatched runs can still consume Actions minutes.
- Polls start five seconds apart, slow to 15 seconds after 30 seconds and to 30 seconds after 150 seconds. The worker downloads [artifacts](https://docs.github.com/en/rest/actions/artifacts) only after both [runs](https://docs.github.com/en/rest/actions/workflow-runs) succeed. Requests time out after 15 seconds. Analysis expires 30 minutes after acceptance. Transient failures get two retries with 10 and 20 second delays, honoring longer rate limits up to five minutes. A final failure or cancellation update has its own two retries.
- SQLite records check creation attempts, check and run IDs, the pending report and comment progress. After a lost response, the worker looks for the App's active check for those commits, even if the PR now requires cancellation. On shutdown the HTTP listener gives unfinished requests one second to drain before closing their connections. Normal restarts resume from the recorded progress. If the worker stops between starting the aggregate request and saving the report, the analysis fails to prevent duplicate requests. Publication retries use the saved report. A lost dispatch response can leave an extra workflow run. A lost publication response can repeat an update. Disabling or changing a repository's settings invalidates its pending work and may leave a check waiting. Drain before changing settings.
- The queue holds 100 outstanding jobs. Delivery IDs expire after seven days, with a limit of 50,000 retained IDs. A 503 means capacity or storage is unavailable. Monitor free disk space, proxy errors and failed deliveries in GitHub. GitHub [does not automatically redeliver failed webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks). Correct the cause, then manually redeliver rejected events, including any missed during downtime. An accepted event keeps its delivery ID. To retry a terminal error after correcting it, push a new revision or reopen the PR.
- Run `node server.mjs history` from this directory with `TELEMETRY_DB` set, or `docker exec telemetry-app node app/server.mjs history`. Each JSON line lists one analysis, newest first. Use `name`, `number`, check/run IDs and the failure stage to investigate. Compare base and head bytes, set totals and violation counts over time. Timestamps are Unix microseconds. Terminal rows expire after 30 days. Publication reports are cleared on completion. Protect the database and backups as private operational data.
- A `failure` means enforced policy violations. An `error` means the analysis or publication failed. Check permissions, credentials, the capture workflow and its one-day artifact retention. A `check-update` reason means GitHub may still show a pending check. A `stale` job no longer matches the PR or configuration.
- Use a local volume that supports SQLite write-ahead logging. For backup or rollback, stop the service and snapshot its entire data volume. Keep an access-controlled copy of the matching settings and image version. Restore a compatible snapshot with only one service using it. A restore can replay remote work. Verify active checks before resuming. Remove any required-check rule before disabling the service or uninstalling the App.
