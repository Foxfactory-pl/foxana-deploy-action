'use strict';
/*
 * Foxana deployment action. Zero dependencies: inputs come from INPUT_* environment variables,
 * outputs go to $GITHUB_OUTPUT, requests use the global fetch.
 *
 * It never fails the job: every problem becomes a ::warning:: and the exit code stays 0.
 */
const fs = require('node:fs');

const REQUEST_TIMEOUT_MS = 10_000;
// Waits before the 1st, 2nd and 3rd retry of a network error or a 5xx (the app may be restarting).
const BACKOFF_MS = [2000, 5000, 10000];
const MESSAGE_MAX = 280;

const STATUSES = {
  success: 'succeeded',
  succeeded: 'succeeded',
  failure: 'failed',
  failed: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
};

/** A workflow command line; newlines and % are escaped as GitHub expects. */
function command(name, message) {
  const text = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${name}::${text}`;
}

/** One input of the step (INPUT_NAME, upper case, spaces as underscores; hyphens stay). */
function input(env, name) {
  return (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

/** "a=1\nb=two" -> {a: '1', b: 'two'}; lines without "=" are ignored. */
function parseExtra(text) {
  const extra = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) {
      const key = line.slice(0, at).trim();
      if (key) {
        extra[key] = line.slice(at + 1).trim();
      }
    }
  }
  return extra;
}

/** success | failure | cancelled (also succeeded | failed) -> the API's word, or null. */
function mapStatus(value) {
  return STATUSES[String(value ?? '').trim().toLowerCase()] ?? null;
}

function readEvent(env, readFile) {
  try {
    return env.GITHUB_EVENT_PATH ? JSON.parse(readFile(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  } catch {
    return {};
  }
}

/** The body of the start call: inputs, then what the GitHub context knows. Empty values are left out. */
function buildPayload(env, readFile = fs.readFileSync) {
  const event = readEvent(env, readFile);
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : '';
  const headMessage = event.head_commit?.message ?? event.workflow_run?.head_commit?.message ?? '';
  const externalId = env.GITHUB_RUN_ID
    ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || '1'}`
    : '';
  const payload = {
    ref: input(env, 'ref') || env.GITHUB_REF_NAME,
    commit: input(env, 'commit') || env.GITHUB_SHA,
    actor: input(env, 'actor') || env.GITHUB_ACTOR,
    url: input(env, 'url-of-run') || runUrl,
    message: (input(env, 'message') || headMessage).trim().slice(0, MESSAGE_MAX),
    environment: input(env, 'environment') || event.inputs?.environment || env.GITHUB_ENVIRONMENT,
    external_id: input(env, 'external-id') || externalId,
    extra: parseExtra(input(env, 'extra')),
  };
  for (const key of Object.keys(payload)) {
    const value = payload[key];
    if (!value || (typeof value === 'object' && Object.keys(value).length === 0)) {
      delete payload[key];
    }
  }
  return payload;
}

/**
 * POST JSON. Returns {ok, status, body} for any answer; network errors and 5xx are retried
 * after each wait of BACKOFF_MS, then the last result is returned ({ok: false, error} for a
 * network error). Never throws.
 */
async function post(url, { headers = {}, body, fetchFn = fetch, sleep = defaultSleep, log = () => {} }) {
  let last = { ok: false, status: 0, error: 'no attempt' };
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt > 0) {
      log(`Retrying in ${BACKOFF_MS[attempt - 1] / 1000} s (${last.error ?? `HTTP ${last.status}`})`);
      await sleep(BACKOFF_MS[attempt - 1]);
    }
    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let json = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      last = { ok: response.status >= 200 && response.status < 300, status: response.status, body: json };
      if (response.status < 500) {
        return last;
      }
    } catch (error) {
      last = { ok: false, status: 0, error: error?.name === 'TimeoutError' ? 'timed out' : String(error?.message ?? error) };
    }
  }
  return last;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function apiMessage(result) {
  return result.body?.error?.message ?? result.error ?? `HTTP ${result.status}`;
}

function setOutput(env, name, value, append = fs.appendFileSync) {
  if (env.GITHUB_OUTPUT && value !== undefined && value !== null) {
    append(env.GITHUB_OUTPUT, `${name}=${String(value).replace(/[\r\n]/g, '')}\n`);
  }
}

async function start(ctx) {
  const { env, out } = ctx;
  const token = input(env, 'token');
  if (!token) {
    out(command('warning', 'Foxana: no token given, so this deployment is not reported. Add the secret FOXANA_DEPLOY_TOKEN and pass it as `token`.'));
    return;
  }
  const base = (input(env, 'url') || 'https://foxana.foxfactory.pl').replace(/\/+$/, '');
  const result = await post(`${base}/api/v1/deployments/`, {
    headers: { Authorization: `Bearer ${token}` },
    body: buildPayload(env, ctx.readFile),
    fetchFn: ctx.fetch,
    sleep: ctx.sleep,
    log: (line) => out(line),
  });
  if (!result.ok) {
    out(command('warning', `Foxana: could not report the start of the deployment (${apiMessage(result)}). The deploy goes on.`));
    return;
  }
  for (const warning of result.body.warnings ?? []) {
    out(command('warning', `Foxana: ${warning.field}: ${warning.message}`));
  }
  setOutput(env, 'deployment-id', result.body.id, ctx.append);
  setOutput(env, 'finish-url', result.body.finish_url, ctx.append);
  setOutput(env, 'view-url', result.body.view_url, ctx.append);
  out(`Foxana: deployment ${result.body.id} started. ${result.body.view_url}`);
}

async function finish(ctx) {
  const { env, out } = ctx;
  const deployment = input(env, 'deployment');
  if (!deployment) {
    out(command('notice', 'Foxana: no deployment to finish (the start step was skipped, for instance for a missing token).'));
    return;
  }
  const status = mapStatus(input(env, 'status'));
  if (!status) {
    out(command('warning', `Foxana: unknown status "${input(env, 'status')}": use success, failure or cancelled.`));
    return;
  }
  const message = input(env, 'message');
  const result = await post(deployment.endsWith('/') ? deployment : `${deployment}/`, {
    body: message ? { status, message } : { status },
    fetchFn: ctx.fetch,
    sleep: ctx.sleep,
    log: (line) => out(line),
  });
  if (!result.ok) {
    out(command('warning', `Foxana: could not report the result of the deployment (${apiMessage(result)}).`));
    return;
  }
  out(`Foxana: the deployment is now ${result.body?.status ?? status}.`);
}

/** The action. Resolves always; a thrown error is reported as a warning. */
async function run(overrides = {}) {
  const ctx = {
    env: process.env,
    fetch: globalThis.fetch,
    sleep: defaultSleep,
    readFile: fs.readFileSync,
    append: fs.appendFileSync,
    out: (line) => process.stdout.write(`${line}\n`),
    ...overrides,
  };
  try {
    const mode = (input(ctx.env, 'mode') || 'start').toLowerCase();
    if (mode === 'start') {
      await start(ctx);
    } else if (mode === 'finish') {
      await finish(ctx);
    } else {
      ctx.out(command('warning', `Foxana: unknown mode "${mode}": use start or finish.`));
    }
  } catch (error) {
    ctx.out(command('warning', `Foxana: ${error?.message ?? error}`));
  }
}

module.exports = { BACKOFF_MS, buildPayload, command, input, mapStatus, parseExtra, post, run };
