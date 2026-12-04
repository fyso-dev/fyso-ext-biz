// Validate only names and local origins; credential values never enter the report.
const {loadConfig} = require('../../tests/contract/real-biz.cjs');
const [url, file] = process.argv.slice(2);
const config = loadConfig({BIZ_CONTRACT_URL: url, BIZ_CONTRACT_CREDENTIALS: file});
for (const origin of [config.url, config.fakeFysoUrl]) {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) throw Error('the teams sweep requires loopback services');
}
if (!config.fakeFysoToken) throw Error('missing fake-fyso admin credential');
for (const key of ['propietario', 'miembro', 'miembro2', 'sinacceso', 'congelable', 'inactiva']) config.persona(key);
