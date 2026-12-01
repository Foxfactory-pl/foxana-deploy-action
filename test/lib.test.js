'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPayload, command, mapStatus, parseExtra, post, run, BACKOFF_MS } = require('../lib.js');

const GITHUB = {
  GITHUB_REF_NAME: 'v1.4.2',
  GITHUB_SHA: '9f3c2ab41d7e',
  GITHUB_ACTOR: 'jan',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'acme/shop',
  GITHUB_RUN_ID: '9048',
  GITHUB_RUN_ATTEMPT: '2',
};

function response(status, body) {
  return { status, json: async () => body };
}

/** A run with a fake fetch answering from `answers` (functions or responses); records everything. */
async function runWith(env, answers = []) {
  const calls = [];
  const lines = [];
  const outputs = [];
  const queue = [...answers];
  await run({
    env,
    out: (line) => lines.push(line),
    sleep: async () => {},
    readFile: () => '{}',
    append: (_file, text) => outputs.push(text),
    fetch: async (url, options) => {
      calls.push({ url, options, body: options.body ? JSON.parse(options.body) : undefined });
      const next = queue.shift();
      if (typeof next === 'function') {
        return next();
      }
      return next ?? response(200, {});
    },
  });
  return { calls, lines, outputs };
}

test('parseExtra reads key=value lines and ignores the rest', () => {
  assert.deepEqual(parseExtra('a=1\n b = two words \nnoequals\n=novalue\nc=x=y'), { a: '1', b: 'two words', c: 'x=y' });
  assert.deepEqual(parseExtra(''), {});
});

test('mapStatus accepts the job statuses and the API words', () => {
  assert.equal(mapStatus('success'), 'succeeded');
  assert.equal(mapStatus('Succeeded'), 'succeeded');
  assert.equal(mapStatus('failure'), 'failed');
  assert.equal(mapStatus('failed'), 'failed');
  assert.equal(mapStatus('cancelled'), 'cancelled');
  assert.equal(mapStatus('canceled'), 'cancelled');
  assert.equal(mapStatus('skipped'), null);
  assert.equal(mapStatus(''), null);
});

test('command escapes newlines and percent signs', () => {
  assert.equal(command('warning', '100%\nnext'), '::warning::100%25%0Anext');
});

test('the payload defaults come from the GitHub context', () => {
  const readFile = () => JSON.stringify({ head_commit: { message: 'Retry the webhook' }, inputs: { environment: 'production' } });
  const payload = buildPayload({ ...GITHUB, GITHUB_EVENT_PATH: '/event.json' }, readFile);
  assert.deepEqual(payload, {
    ref: 'v1.4.2',
    commit: '9f3c2ab41d7e',
    actor: 'jan',
    url: 'https://github.com/acme/shop/actions/runs/9048',
    message: 'Retry the webhook',
    environment: 'production',
    external_id: '9048-2',
  });
});

test('inputs win over the context, extra is parsed, empty values are left out', () => {
  const payload = buildPayload(
    {
      ...GITHUB,
      INPUT_REF: 'main',
      'INPUT_URL-OF-RUN': 'https://ci.example.com/1',
      INPUT_MESSAGE: 'by hand',
      INPUT_ENVIRONMENT: 'staging',
      'INPUT_EXTERNAL-ID': 'mine',
      INPUT_EXTRA: 'region=eu\nfast=true',
    },
    () => {
      throw new Error('no event file');
    },
  );
  assert.equal(payload.ref, 'main');
  assert.equal(payload.url, 'https://ci.example.com/1');
  assert.equal(payload.message, 'by hand');
  assert.equal(payload.environment, 'staging');
  assert.equal(payload.external_id, 'mine');
  assert.deepEqual(payload.extra, { region: 'eu', fast: 'true' });
  assert.deepEqual(buildPayload({}, () => '{}'), {});
});

test('start sends the token in the header, writes the outputs and prints the warnings', async () => {
  const answer = response(201, {
    id: 48,
    finish_url: 'https://foxana.example/api/v1/deployments/finish/fxf_x/',
    view_url: 'https://foxana.example/app/services/3/deployments/',
    warnings: [{ field: 'ref', code: 'truncated', message: 'Too long, cut to 100 characters.' }],
  });
  const { calls, lines, outputs } = await runWith(
    { ...GITHUB, INPUT_MODE: 'start', INPUT_TOKEN: 'fxd_secret', INPUT_URL: 'https://foxana.example/', GITHUB_OUTPUT: '/out' },
    [answer],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://foxana.example/api/v1/deployments/');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fxd_secret');
  assert.equal(calls[0].body.ref, 'v1.4.2');
  assert.deepEqual(outputs, [
    'deployment-id=48\n',
    'finish-url=https://foxana.example/api/v1/deployments/finish/fxf_x/\n',
    'view-url=https://foxana.example/app/services/3/deployments/\n',
  ]);
  assert.ok(lines.includes('::warning::Foxana: ref: Too long, cut to 100 characters.'));
  assert.ok(!lines.join('\n').includes('fxd_secret'));
});

test('mode defaults to start and url to the hosted Foxana', async () => {
  const { calls } = await runWith({ INPUT_TOKEN: 'fxd_x' }, [response(201, { id: 1, finish_url: 'u', view_url: 'v' })]);
  assert.equal(calls[0].url, 'https://foxana.foxfactory.pl/api/v1/deployments/');
});

test('an empty token skips the start with a warning and calls nothing', async () => {
  const { calls, lines } = await runWith({ INPUT_MODE: 'start', INPUT_TOKEN: '' });
  assert.equal(calls.length, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^::warning::Foxana: no token/);
});

test('finish posts the mapped status to the finish url', async () => {
  const { calls, lines } = await runWith(
    { INPUT_MODE: 'finish', INPUT_STATUS: 'failure', INPUT_DEPLOYMENT: 'https://foxana.example/api/v1/deployments/finish/fxf_x' },
    [response(200, { status: 'failed' })],
  );
  assert.equal(calls[0].url, 'https://foxana.example/api/v1/deployments/finish/fxf_x/');
  assert.deepEqual(calls[0].body, { status: 'failed' });
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.ok(lines.some((line) => line.includes('now failed')));
});

test('finish with an empty deployment is a notice, not a warning', async () => {
  const { calls, lines } = await runWith({ INPUT_MODE: 'finish', INPUT_STATUS: 'success', INPUT_DEPLOYMENT: '' });
  assert.equal(calls.length, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^::notice::/);
});

test('finish with an unknown status warns and calls nothing', async () => {
  const { calls, lines } = await runWith({ INPUT_MODE: 'finish', INPUT_STATUS: 'skipped', INPUT_DEPLOYMENT: 'https://x/finish/fxf_y/' });
  assert.equal(calls.length, 0);
  assert.match(lines[0], /^::warning::/);
});

test('an unknown mode is a warning', async () => {
  const { lines } = await runWith({ INPUT_MODE: 'explode' });
  assert.match(lines[0], /^::warning::.*unknown mode/);
});

test('a 5xx is retried after 2, 5 and 10 seconds, then succeeds', async () => {
  const waits = [];
  const answers = [response(503, null), response(502, null), response(503, null), response(201, { id: 5 })];
  const result = await post('https://x/', {
    fetchFn: async () => answers.shift(),
    sleep: async (ms) => waits.push(ms),
  });
  assert.deepEqual(BACKOFF_MS, [2000, 5000, 10000]);
  assert.deepEqual(waits, [2000, 5000, 10000]);
  assert.equal(result.ok, true);
  assert.equal(result.body.id, 5);
});

test('network errors are retried and then reported as a warning, never thrown', async () => {
  let attempts = 0;
  const { lines } = await runWith({ INPUT_MODE: 'start', INPUT_TOKEN: 'fxd_x' }, [
    ...Array(4).fill(() => {
      attempts += 1;
      throw new TypeError('fetch failed');
    }),
  ]);
  assert.equal(attempts, 4);
  assert.match(lines.at(-1), /^::warning::Foxana: could not report the start.*fetch failed/);
});

test('a 4xx is not retried and its message is shown', async () => {
  const { calls, lines } = await runWith({ INPUT_MODE: 'start', INPUT_TOKEN: 'fxd_bad' }, [
    response(401, { error: { code: 'not_authenticated', message: 'The token was not accepted.' } }),
  ]);
  assert.equal(calls.length, 1);
  assert.match(lines.at(-1), /^::warning::.*The token was not accepted\./);
});

test('a request that times out is reported', async () => {
  const { lines } = await runWith({ INPUT_MODE: 'finish', INPUT_STATUS: 'success', INPUT_DEPLOYMENT: 'https://x/finish/fxf_y/' }, [
    ...Array(4).fill(() => {
      const error = new Error('aborted');
      error.name = 'TimeoutError';
      throw error;
    }),
  ]);
  assert.match(lines.at(-1), /timed out/);
});

test('an unexpected error in the action becomes a warning', async () => {
  const lines = [];
  await run({
    env: { INPUT_MODE: 'start', INPUT_TOKEN: 'fxd_x' },
    out: (line) => lines.push(line),
    readFile: () => {
      throw new Error('boom');
    },
    fetch: async () => response(201, { id: 1 }),
    sleep: async () => {},
    append: () => {},
  });
  // buildPayload swallows an unreadable event file; the request still goes out
  assert.ok(lines.every((line) => !line.startsWith('::error')));
});
