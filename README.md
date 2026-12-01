# Foxana deployment action

Tells [Foxana](https://foxana.foxfactory.pl) (uptime monitoring) when a deployment starts and how
it ended. Foxana then marks the deployment on your charts, holds the down emails while your app
restarts, and emails you when a deployment fails or never reports a result.

It **never fails your job**: if Foxana cannot be reached or the token is wrong it prints a warning
and goes on. It has no dependencies and needs no build.

## Use

1. In Foxana open the service, *Deployments* and switch deployment tracking on. Copy the token it
   shows once.
2. In GitHub add it as the secret `FOXANA_DEPLOY_TOKEN` (repository or environment secret).
3. Add two steps to your deploy job: one before your deploy steps, so the restart falls inside the
   deployment, and one last, with `if: always()`, so a failed deploy is reported too.

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - id: foxana
        uses: Foxfactory-pl/foxana-deploy-action@v1
        with:
          mode: start
          token: ${{ secrets.FOXANA_DEPLOY_TOKEN }}
          url: https://foxana.foxfactory.pl   # your Foxana (this is the default)

      # ... your own deploy steps ...

      - uses: Foxfactory-pl/foxana-deploy-action@v1
        if: always()
        with:
          mode: finish
          status: ${{ job.status }}
          deployment: ${{ steps.foxana.outputs.finish-url }}
```

An empty `token` skips the start with a warning, and a finish step with an empty `deployment`
(the start was skipped) skips with a notice, so the workflow keeps working until the secret exists.

## Inputs

| Input | Mode | Default | |
| --- | --- | --- | --- |
| `mode` | | `start` | `start` or `finish` |
| `token` | start | | the service's deployment token |
| `url` | start | `https://foxana.foxfactory.pl` | address of your Foxana |
| `status` | finish | | `success`, `failure` or `cancelled` (`succeeded` and `failed` work too); use `${{ job.status }}` |
| `deployment` | finish | | the `finish-url` output of the start step |
| `ref` | start | the ref name of the run | branch or tag |
| `commit` | start | the commit of the run | SHA |
| `actor` | start | the actor of the run | who started it |
| `url-of-run` | start | this workflow run | link to the CI run |
| `message` | both | the head commit message, if the event has one | a short note |
| `environment` | start | `inputs.environment` of a manual run, else `$GITHUB_ENVIRONMENT` | environment name |
| `external-id` | start | `<run id>-<run attempt>` | makes a retried start safe |
| `extra` | start | | extra facts, one `key=value` per line (at most 20) |

## Outputs

| Output | |
| --- | --- |
| `deployment-id` | Foxana's id of the deployment |
| `finish-url` | the address that reports the result: pass it to the finish step |
| `view-url` | link to the service's deployments in Foxana |

Warnings Foxana returns about your data (a value that was too long, an unknown field) are printed
as `::warning::` annotations.

## Reliability

Every request has a 10 second timeout. A network error or a 5xx answer is retried up to three
times, after 2, 5 and 10 seconds (the finish call may reach your app while it restarts). Any other
error is a `::warning::`. The exit code is always 0.

## Without the action (curl)

```bash
START=$(curl -fsS -X POST "$FOXANA_URL/api/v1/deployments/" \
  -H "Authorization: Bearer $FOXANA_DEPLOY_TOKEN" -H "Content-Type: application/json" \
  -d "{\"ref\": \"$GITHUB_REF_NAME\", \"commit\": \"$GITHUB_SHA\"}")
OK=$(echo "$START" | jq -r .success_url)
FAILED=$(echo "$START" | jq -r .failure_url)

./deploy.sh && curl -fsS -X POST "$OK" || { curl -fsS -X POST "$FAILED"; exit 1; }
```

The success and failure addresses belong to this one deployment and need no token.

## Development

```bash
npm test      # node --test, no dependencies
```

The action runs on `node24`.

## License

MIT
