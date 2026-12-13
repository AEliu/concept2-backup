const logbook = 'https://log.concept2.com';
const scope = 'user:read,results:read';
const cookie = '__Host-c2-state';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff'
};

function stateCookie(value, seconds) {
  return `${cookie}=${value}; Max-Age=${seconds}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

function finish(message, status) {
  return new Response(message, {
    status,
    headers: { ...headers, 'Set-Cookie': stateCookie('', 0) }
  });
}

async function requestJson(stage, path, options) {
  try {
    const response = await fetch(logbook + path, {
      ...options,
      redirect: 'manual',
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return finish(`${stage} failed (HTTP ${response.status}).`, 502);
    return await response.json();
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'invalid JSON' : 'request failed';
    return finish(`${stage}: ${reason}.`, 502);
  }
}

async function verifyAccess(env, code, redirectUri) {
  const tokens = await requestJson('Token exchange', '/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: env.C2_CLIENT_ID,
      client_secret: env.C2_CLIENT_SECRET,
      redirect_uri: redirectUri,
      scope,
      code
    }).toString()
  });
  if (tokens instanceof Response) return tokens;
  if (!tokens?.access_token || !tokens.refresh_token) return finish('Incomplete token response.', 502);

  // Only prove access. Neither token is persisted, logged or returned to the browser.
  const options = {
    headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' }
  };
  const profile = await requestJson('Profile check', '/api/users/me', options);
  if (profile instanceof Response) return profile;
  if (String(profile?.data?.id) !== env.C2_USER_ID) return finish('Unexpected Logbook account.', 403);
  const results = await requestJson('Results check', '/api/users/me/results?number=1', options);
  if (results instanceof Response) return results;
  if (!Array.isArray(results?.data)) return finish('Invalid results response.', 502);
  return finish('OAuth verified. Access and refresh tokens received. Account and workout reads succeeded.', 200);
}

export async function handleOAuth(request, env, url) {
  if (!env.C2_OAUTH_ORIGIN || url.origin !== env.C2_OAUTH_ORIGIN) return new Response(null, { status: 404 });
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  if (!env.C2_CLIENT_ID || !env.C2_CLIENT_SECRET || !env.C2_USER_ID) {
    return finish('OAuth unavailable.', 503);
  }
  const redirectUri = `${url.origin}/oauth/callback`;
  if (url.pathname === '/oauth/start') {
    const state = crypto.randomUUID();
    const params = new URLSearchParams({
      client_id: env.C2_CLIENT_ID, response_type: 'code', redirect_uri: redirectUri, scope, state
    });
    return new Response(null, {
      status: 302,
      headers: {
        ...headers,
        Location: `${logbook}/oauth/authorize?${params}`,
        'Set-Cookie': stateCookie(state, 600)
      }
    });
  }
  const state = request.headers.get('Cookie')?.split(/;\s*/).find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
  const params = url.searchParams;
  if (!state || params.getAll('state').length !== 1 || params.get('state') !== state) {
    return finish('Invalid or expired authorization state.', 400);
  }
  if (params.has('error') || params.getAll('code').length !== 1 || !params.get('code')) {
    return finish('Authorization declined or incomplete.', 400);
  }
  return verifyAccess(env, params.get('code'), redirectUri);
}
