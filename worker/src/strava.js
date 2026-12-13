const SECRET_PATTERN = /^[a-f0-9]{64}$/;
const MAX_BODY_BYTES = 64 * 1024;
const GITHUB_API_URL = 'https://api.github.com/repos/AEliu/concept2-backup/dispatches';
const DISPATCH_EVENT = 'strava_activity_created';
const encoder = new TextEncoder();

function emptyResponse(status, headers) {
  return new Response(null, { status, headers });
}

function equalSecret(actual, expected) {
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

function configuredId(value) {
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function verifySubscription(params, token) {
  if (typeof token !== 'string' || token.length === 0) return emptyResponse(503);
  const modes = params.getAll('hub.mode');
  const challenges = params.getAll('hub.challenge');
  const tokens = params.getAll('hub.verify_token');
  if (modes.length !== 1 || modes[0] !== 'subscribe' || challenges.length !== 1 || !challenges[0]) {
    return emptyResponse(400);
  }
  if (tokens.length !== 1 || !equalSecret(tokens[0], token)) return emptyResponse(403);
  return Response.json({ 'hub.challenge': challenges[0] }, { headers: { 'Cache-Control': 'no-store' } });
}

async function readBoundedBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_BODY_BYTES - length) {
        await reader.cancel();
        return null;
      }
      body.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, length));
}

async function digestActivity(event, secret) {
  // A keyed digest prevents the workflow payload from exposing enumerable Strava IDs.
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const identity = JSON.stringify([DISPATCH_EVENT, event.subscription_id, event.owner_id, event.object_id, event.event_time]);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(identity));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function dispatchActivity(eventTime, digest, token) {
  const body = JSON.stringify({
    event_type: DISPATCH_EVENT,
    client_payload: { event_time: eventTime, event_digest: digest }
  });
  // Reuse the digest on a transient failure so downstream preflight can deduplicate.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(GITHUB_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'Concept2-Webhook-Handler/2.0'
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000)
      });
      if (response.ok) return;
      if (response.status < 500) break;
    } catch {
      // Retry a network failure within the background task's time budget.
    }
  }
  console.error('Strava webhook dispatch failed');
}

export async function handleStravaWebhook(request, env, ctx) {
  const url = new URL(request.url);
  const secret = env.STRAVA_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret)) return emptyResponse(503);
  if (!equalSecret(url.pathname, `/strava/${secret}`)) return emptyResponse(401);
  if (request.method === 'GET') return verifySubscription(url.searchParams, env.STRAVA_VERIFY_TOKEN);
  if (request.method !== 'POST') return emptyResponse(405, { Allow: 'GET, POST' });

  const ownerId = configuredId(env.STRAVA_OWNER_ID);
  const subscriptionId = configuredId(env.STRAVA_SUBSCRIPTION_ID);
  if (ownerId === null || subscriptionId === null || !env.GITHUB_PAT ||
      typeof env.WEBHOOK_RATE_LIMIT?.limit !== 'function' ||
      typeof env.WEBHOOK_EVENT_LIMIT?.limit !== 'function' || typeof ctx?.waitUntil !== 'function') {
    return emptyResponse(503);
  }

  let event;
  try {
    const body = await readBoundedBody(request);
    if (body === null) return emptyResponse(413);
    event = JSON.parse(body);
  } catch {
    return emptyResponse(400);
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return emptyResponse(400);
  if (event.owner_id !== ownerId || event.subscription_id !== subscriptionId) return emptyResponse(403);
  if (event.object_type !== 'activity' || event.aspect_type !== 'create') return emptyResponse(200);
  // The reconciliation workflow consumes a ten-digit Unix timestamp in seconds.
  if (!Number.isSafeInteger(event.object_id) || event.object_id <= 0 || !Number.isSafeInteger(event.event_time) ||
      event.event_time < 1_000_000_000 || event.event_time > 9_999_999_999) {
    return emptyResponse(400);
  }

  try {
    const rate = await env.WEBHOOK_RATE_LIMIT.limit({ key: 'strava-activities' });
    if (!rate.success) return emptyResponse(429, { 'Retry-After': '60' });
    const digest = await digestActivity(event, secret);
    const unique = await env.WEBHOOK_EVENT_LIMIT.limit({ key: `strava:${digest}` });
    if (unique.success) ctx.waitUntil(dispatchActivity(event.event_time, digest, env.GITHUB_PAT));
  } catch {
    return emptyResponse(503);
  }
  return emptyResponse(200);
}
