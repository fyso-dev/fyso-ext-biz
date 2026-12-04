const {test} = require('node:test');
const assert = require('node:assert/strict');
const {approve} = require('./contract/real-biz.cjs');

const config = {url: 'http://localhost:8787'};
const pending = {state: 'expected', redirectUri: 'http://panel.project.localhost/callback'};
const query = '?state=expected&redirect_uri=' + encodeURIComponent(pending.redirectUri);
const authorize = config.url + '/oauth/authorize' + query;
const local = '/api/oauth/authorize/local' + query;
const callback = pending.redirectUri + '?state=expected&code=approved';

for (const interactive of [false, true]) {
  test(`real Biz helper captures the ${interactive ? 'interactive' : 'screenless'} callback without visiting it`, async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(options.redirect, 'manual');
      requests.push([String(url), options.method ?? 'GET']);
      if (requests.length === 1) return interactive ? new Response() : new Response(null, {status: 307, headers: {location: local}});
      if (!interactive) return Response.redirect(callback, 302);
      assert.deepEqual(JSON.parse(options.body), {accion: 'aprobar', peticion: query});
      return Response.json({redirectTo: callback});
    });
    assert.equal(await approve(config, '', authorize, pending), 'approved');
    assert.deepEqual(requests, [[authorize, 'GET'], interactive
      ? [config.url + '/api/oauth/authorize', 'POST'] : [config.url + local, 'GET']]);
  });
}

test('real Biz helper rejects an unexpected approval origin before following it', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.redirect('http://other.localhost' + local, 307));
  await assert.rejects(approve(config, '', authorize, pending), /unexpected local approval endpoint/);
  assert.equal(request.mock.callCount(), 1);
});
