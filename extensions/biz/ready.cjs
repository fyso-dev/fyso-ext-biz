// Readiness of ext-biz-login (process.yaml): its login port answers, and so does the panel API when
// the framework gives one (D79): the private socket, or authenticated loopback on native Windows.
// Node rather than `curl` in a shell, so every system runs the same check.
const http = require('node:http');

function targets(env = process.env) {
  const login = {host: '127.0.0.1', port: Number(env.FYSO_EXT_BIZ_PORT), path: '/health'};
  const loopback = /^127\.0\.0\.1:(\d+)$/.exec(env.FYSO_EXT_LISTEN || '');
  if (loopback) return [login, {host: '127.0.0.1', port: Number(loopback[1]), path: '/health'}];
  return env.FYSO_EXT_SOCKET ? [login, {socketPath: env.FYSO_EXT_SOCKET, path: '/health'}] : [login];
}

const answers = options => new Promise(resolve => {
  const req = http.get({...options, timeout: 8000}, res => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(false));
});

async function ready(env = process.env, ask = answers) {
  for (const target of targets(env)) if (!await ask(target)) return false;
  return true;
}

module.exports = {targets, ready};
if (require.main === module) ready().then(ok => { process.exitCode = ok ? 0 : 1; });
