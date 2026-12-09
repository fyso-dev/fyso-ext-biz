// Sign in to the environment's web login with Fyso Business (Biz-managed access only).
// Tinyauth already speaks OAuth; this only gives it a Biz client for this environment's exact
// callback and opens the project's app rules to Biz identities. The extension's policy
// (authorize.caddy, /oauth/framework-access) still decides what each person may open.
//
// Run by the connection hook. Idempotent: it registers a client only when none matches the
// callback, and edits project/auth/tinyauth.yaml only where it has no OAuth rule yet.
const fs = require('node:fs'), path = require('node:path');
const {execFileSync} = require('node:child_process');
const {dataDir, origin, store} = require('./auth.cjs');
const {writePrivate} = require('./atomic-write.cjs');

const PROVIDER = 'fyso-biz';
const SCOPE = 'framework_access';
const SECRETS = {clientId: 'FYSO_AUTH_BIZ_LOGIN_CLIENT_ID', clientSecret: 'FYSO_AUTH_BIZ_LOGIN_SECRET'};
const TINYAUTH = 'project/auth/tinyauth.yaml';
// Any Biz subject passes the login's whitelist; Tinyauth reads `/…/` as a regular expression.
const ANYONE = '/.+/';

/** On only for Biz-managed access without panel publication, which declares its own provider. */
const enabled = env => Boolean(env.FYSO_BIZ_ACCESS_ORGANIZATION) && !env.FYSO_PUBLICATION_SERVICE;

/** The callback Tinyauth uses for this provider: `<appUrl>/api/oauth/callback/<id>`. */
function callback(env) {
  const scheme = env.FYSO_WEB_SCHEME || 'http';
  if (!env.FYSO_WEB_DOMAIN || !['http', 'https'].includes(scheme)) throw Error('project environment required');
  const port = scheme === 'https' ? '' : `:${env.FYSO_HTTP_PORT}`;
  return `${scheme}://auth.${env.FYSO_WEB_DOMAIN}${port}/api/oauth/callback/${PROVIDER}`;
}

/** A confidential client: Tinyauth always authenticates to the token endpoint with a secret. */
async function register({env, transport, redirectUri}) {
  const meta = await store({env, transport}).metadata();
  let response;
  try {
    response = await transport(meta.registration_endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({client_name: `Fyso ${env.FYSO_PROJECT_NAME || env.FYSO_PROJECT || ''}`.trim(), redirect_uris: [redirectUri],
        grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic'})});
  } catch { throw Error('connection_failed'); }
  let body = null;
  try { body = response.ok ? await response.json() : null; } catch { /* below */ }
  if (typeof body?.client_id !== 'string' || !body.client_id || typeof body.client_secret !== 'string' || !body.client_secret) {
    throw Error('registration_failed');
  }
  return {clientId: body.client_id, clientSecret: body.client_secret};
}

/**
 * Give every app the project declares an OAuth rule for Biz identities of this organization,
 * unless it already has one, and send the login page straight to Fyso Business unless the
 * project chose otherwise. Returns the new text, or null when nothing changes.
 */
function openLogin(text, organization, yaml) {
  const doc = yaml.parseDocument(text);
  let changed = false;
  const apps = doc.get('apps');
  if (yaml.isMap(apps)) {
    for (const pair of apps.items) {
      const app = pair.value;
      if (!yaml.isMap(app) || app.has('oauth')) continue;
      app.set('oauth', doc.createNode({whitelist: ANYONE, groups: organization}));
      changed = true;
    }
  }
  if (!doc.hasIn(['oauth', 'autoRedirect'])) {
    if (!doc.has('oauth')) doc.set('oauth', doc.createNode({}));
    doc.setIn(['oauth', 'autoRedirect'], PROVIDER);
    changed = true;
  }
  return changed ? doc.toString() : null;
}

/**
 * Native Windows has no Bash and no supervisor socket: restart the login through the project's
 * process-compose on its authenticated loopback (the address and token the framework keeps in
 * `.data/windows-supervisor`). Nothing to do when the stack is not running.
 */
async function restartOnWindows(env, request = fetch) {
  const state = path.join(env.FYSO_DATA || '.data', 'windows-supervisor');
  let port, token;
  try {
    port = Number(fs.readFileSync(path.join(state, 'port'), 'utf8').trim());
    token = fs.readFileSync(path.join(state, 'token'), 'utf8').trim();
  } catch { return false; }
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !token) return false;
  const response = await request(`http://127.0.0.1:${port}/process/restart/web-auth`,
    {method: 'POST', headers: {'X-PC-Token-Key': token}, redirect: 'error', signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw Error(`login restart answered ${response.status}`);
  return true;
}

function webLogin({env = process.env, root = process.cwd(), transport = fetch, run = execFileSync, yaml, log = console.log,
  platform = process.platform, restartWindows = () => restartOnWindows(env)} = {}) {
  // The administrator's age key, where the framework keeps it (lib.sh `admin_age_key`).
  const ageKey = env.SOPS_AGE_KEY_FILE || env.MISE_SOPS_AGE_KEY_FILE || (env.HOME ? path.join(env.HOME, '.config/mise/age.txt') : undefined);
  const sh = (command, args, options = {}) => run(command, args, {cwd: root, env: {...env, ...(ageKey ? {SOPS_AGE_KEY_FILE: ageKey} : {})},
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000, ...options});
  const recordFile = () => path.join(dataDir(env), 'web-login-client.json');
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  const storedSecrets = () => {
    try { return Object.keys(JSON.parse(sh('sops', ['decrypt', '--output-type', 'json', 'secrets.enc.yaml']))); } catch { return []; }
  };
  const dirty = file => sh('git', ['status', '--porcelain', '--', file]).trim() !== '';
  const commit = (file, message) => {
    sh('git', ['add', '--', file]);
    try { sh('git', ['diff', '--cached', '--quiet', '--', file]); return false; } catch { /* staged changes */ }
    sh('git', ['commit', '-q', '-m', message, '--', file]);
    return true;
  };

  /** Register this environment's client with Biz and keep its id and secret encrypted. */
  async function ensureClient() {
    const redirectUri = callback(env), bizOrigin = origin(env.FYSO_BIZ_URL || '');
    const record = read(recordFile());
    const present = storedSecrets();
    if (record?.origin === bizOrigin && record.redirectUri === redirectUri &&
        Object.values(SECRETS).every(name => present.includes(name))) return false;
    const client = await register({env, transport, redirectUri});
    // The framework's first start leaves the file re-encrypted for the project key and asks the person to
    // commit it: the values are added to the same pending change then, not committed on their behalf.
    const pending = dirty('secrets.enc.yaml');
    // One writer of secrets.enc.yaml at a time: the framework's own lock for panel-saved secrets.
    const lock = path.join(env.FYSO_DATA, 'connector-settings.lock');
    try { fs.mkdirSync(lock); } catch { throw Error('busy'); }
    try {
      for (const [key, name] of Object.entries(SECRETS)) {
        sh('sops', ['set', '--value-stdin', 'secrets.enc.yaml', JSON.stringify([name])], {input: JSON.stringify(client[key])});
      }
      if (pending) log('Fyso Biz: the sign-in client is in secrets.enc.yaml; commit that file with its other pending change');
      else commit('secrets.enc.yaml', 'biz: sign in to this environment with Fyso Business');
    } finally { fs.rmSync(lock, {recursive: true, force: true}); }
    writePrivate(recordFile(), {origin: bizOrigin, redirectUri, clientId: client.clientId});
    return true;
  }

  function ensureRules() {
    const file = path.join(root, TINYAUTH);
    if (!fs.existsSync(file)) return false;
    const next = openLogin(fs.readFileSync(file, 'utf8'), env.FYSO_BIZ_ACCESS_ORGANIZATION, yaml ?? require('./team.cjs').yamlModule());
    if (next === null) return false;
    if (dirty(TINYAUTH)) throw Error('pending_login_rules');
    fs.writeFileSync(file, next);
    return commit(TINYAUTH, 'biz: let people of the organization sign in with Fyso Business');
  }

  /** The login reads its configuration only when it starts; sessions survive the restart. */
  async function reloadLogin() {
    if (platform === 'win32') return void await restartWindows();
    sh('bash', ['-c', 'source framework/scripts/lib.sh && if stack_running; then pc process restart web-auth >/dev/null; fi']);
  }

  return async function ensure() {
    if (!enabled(env)) return {enabled: false};
    const registered = await ensureClient();
    const opened = ensureRules();
    if (registered || opened) await reloadLogin();
    return {enabled: true, registered, opened};
  };
}

module.exports = {webLogin, openLogin, callback, enabled, restartOnWindows, PROVIDER, SECRETS};

if (require.main === module) {
  webLogin()().then(result => {
    if (result.registered || result.opened) console.log('Fyso Biz: the web login now signs people in with Fyso Business');
  }, error => {
    console.error(`Fyso Biz: sign-in with Fyso Business not set up (${error.message}); until it is, nobody can sign in to this Biz-managed environment`);
  });
}
