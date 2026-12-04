'use strict';
// Dependency-free access to a real local Biz (the stack of fyso-business infra/local): configuration from the
// environment, the sign-in a person does (login, consent) and the fake-fyso admin endpoints. Nothing here
// prints a password, a cookie or a token.
const fs = require('node:fs');

const parseEnvFile = text => Object.fromEntries(text.split(/\r?\n/).map(line => /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())).filter(Boolean).map(m => [m[1], m[2]]));

/** null when BIZ_CONTRACT_URL is not set (the suite then skips). */
function loadConfig(env = process.env) {
  if (!env.BIZ_CONTRACT_URL) return null;
  const file = env.BIZ_CONTRACT_CREDENTIALS;
  if (!file) throw Error('BIZ_CONTRACT_CREDENTIALS must point to the stack\'s credentials.env');
  const credentials = parseEnvFile(fs.readFileSync(file, 'utf8'));
  return {
    url: new URL(env.BIZ_CONTRACT_URL).origin,
    organization: env.BIZ_CONTRACT_ORGANIZATION || credentials.BIZ_ORGANIZATION || 'local-org',
    fakeFysoUrl: env.BIZ_CONTRACT_FAKE_FYSO_URL || credentials.FAKE_FYSO_URL || null,
    fakeFysoToken: env.BIZ_CONTRACT_FAKE_FYSO_ADMIN_TOKEN || credentials.FAKE_FYSO_ADMIN_TOKEN || null,
    persona: key => {
      const email = credentials[`${key.toUpperCase()}_EMAIL`], password = credentials[`${key.toUpperCase()}_PASSWORD`];
      if (!email || !password) throw Error(`credentials.env has no ${key.toUpperCase()}_EMAIL / _PASSWORD`);
      return {email, password};
    },
  };
}

/** The Cookie header of a signed-in person (POST /api/auth/login). */
async function login(config, key) {
  const response = await fetch(`${config.url}/api/auth/login`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(config.persona(key))});
  const cookies = response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  if (response.status !== 200 || !cookies.includes('session=')) throw Error(`login of ${key} failed (HTTP ${response.status})`);
  return cookies;
}

/**
 * Follow Biz's local authorization redirect or approve the interactive consent.
 * Capture the code without visiting the project's callback or forwarding its Biz cookie.
 */
async function approve(config, cookies, authorizeUrl, pending) {
  const url = new URL(authorizeUrl);
  if (url.origin !== config.url || url.pathname !== '/oauth/authorize') throw Error('unexpected authorization endpoint');
  const options = {headers: {cookie: cookies}, redirect: 'manual'};
  const page = await fetch(url, options);
  let redirectTo;
  if (page.status === 307) {
    const local = new URL(page.headers.get('location') || '', url);
    if (local.origin !== url.origin || local.pathname !== '/api/oauth/authorize/local') throw Error('unexpected local approval endpoint');
    const approval = await fetch(local, options);
    if (approval.status !== 302) throw Error(`local approval: HTTP ${approval.status}`);
    redirectTo = approval.headers.get('location');
  } else {
    if (page.status !== 200) throw Error(`consent page: HTTP ${page.status}`);
    const response = await fetch(`${config.url}/api/oauth/authorize`, {method: 'POST', redirect: 'manual',
      headers: {'content-type': 'application/json', cookie: cookies, origin: config.url},
      body: JSON.stringify({accion: 'aprobar', peticion: url.search})});
    if (!response.ok) throw Error(`consent: HTTP ${response.status}`);
    redirectTo = (await response.json()).redirectTo;
  }
  if (!redirectTo) throw Error('consent: missing callback');
  const back = new URL(redirectTo);
  const callback = new URL(pending.redirectUri);
  if (back.origin !== callback.origin || back.pathname !== callback.pathname) throw Error('unexpected consent callback');
  if (back.searchParams.get('state') !== pending.state) throw Error('consent: state mismatch');
  const code = back.searchParams.get('code');
  if (!code) throw Error('consent: missing code');
  return code;
}

/** The fake Fyso that stands in for the backend: deactivate / reactivate / remove-membership / restore-membership. */
async function fakeFyso(config, action, email) {
  if (!config.fakeFysoUrl || !config.fakeFysoToken) throw Error('no fake-fyso configured');
  const response = await fetch(`${config.fakeFysoUrl}/__admin/users/${action}`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${config.fakeFysoToken}`}, body: JSON.stringify({email})});
  if (!response.ok) throw Error(`fake-fyso ${action}: HTTP ${response.status}`);
}

module.exports = {loadConfig, parseEnvFile, login, approve, fakeFyso};
