import webhook from './webhook.js';
import { handleOAuth } from './oauth.js';
import { handleStravaWebhook } from './strava.js';

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/strava/')) {
      return handleStravaWebhook(request, env, ctx);
    }
    if (url.pathname === '/oauth/start' || url.pathname === '/oauth/callback') {
      return handleOAuth(request, env, url);
    }
    return webhook.fetch(request, env);
  }
};
