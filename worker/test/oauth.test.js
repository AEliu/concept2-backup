import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/index.js';

const origin = 'https://example.test';
const env = {
  C2_OAUTH_ORIGIN: origin, C2_CLIENT_ID: 'test-id', C2_CLIENT_SECRET: 'private-value', C2_USER_ID: '42'
};

async function begin() {
  const response = await worker.fetch(new Request(origin + '/oauth/start'), env);
  const url = new URL(response.headers.get('Location'));
  assert.equal(url.origin, 'https://log.concept2.com');
  assert.equal(url.searchParams.get('scope'), 'user:read,results:read');
  assert.equal(url.searchParams.get('redirect_uri'), origin + '/oauth/callback');
  assert.match(response.headers.get('Set-Cookie'), /Secure; HttpOnly; SameSite=Lax/);
  return {
    state: url.searchParams.get('state'),
    cookie: response.headers.get('Set-Cookie').split(';')[0]
  };
}

test('rejects mismatched OAuth state and alternate hosts before exchanging codes', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  const { cookie } = await begin();
  const invalid = new Request(origin + '/oauth/callback?state=wrong&code=123', { headers: { cookie } });
  assert.equal((await worker.fetch(invalid, env)).status, 400);
  assert.equal((await worker.fetch(new Request('https://other.test/oauth/start'), env)).status, 404);
  assert.equal(fetch.mock.callCount(), 0);
});

test('exchanges the code and checks the intended account and its results without exposing tokens', async t => {
  const { state, cookie } = await begin();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/oauth/access_token')) {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('code'), 'sample-code');
      assert.equal(form.get('redirect_uri'), origin + '/oauth/callback');
      assert.equal(form.get('scope'), 'user:read,results:read');
      return Response.json({ access_token: 'private-access', refresh_token: 'private-refresh' });
    }
    assert.equal(options.headers.Authorization, 'Bearer private-access');
    return Response.json({ data: url.endsWith('/users/me') ? { id: 42 } : [{ id: 3 }] });
  });
  const callback = new Request(origin + '/oauth/callback?code=sample-code&state=' + state, { headers: { cookie } });
  const result = await worker.fetch(callback, env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.match(result.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.doesNotMatch(await result.text(), /private-|sample-code/);
  assert.equal((await worker.fetch(callback, { ...env, C2_USER_ID: '99' })).status, 403);
});
