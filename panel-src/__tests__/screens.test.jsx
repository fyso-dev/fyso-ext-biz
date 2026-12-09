import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { fakeFetch, route } from './fake-fetch.mjs';
import { translate as t } from './panel-sdk';

const quiet = () => {};
const accessUrl = '/api/panel-access';
const teamsUrl = '/api/ext/biz/teams';
const contextUrl = '/api/ext/biz/context?department=';
const mailUrl = '/api/ext/biz/mail/addresses';
const workUrl = '/api/ext/biz/work';
const teamWorkflow = '/test/dagu/ext-biz-team';
const daguResult = result => ({ outputs: { result: JSON.stringify(result) } });
const team = {
  id: 'team', slug: 'team', name: 'Support agents', description: 'Responds to support tickets',
  version: 2, agents: 1, skills: 0, localVersion: null, department: null,
};
const department = { id: 'support', name: 'Customer Support' };
const context = {
  collectedAt: '2026-05-01T12:00:00.000Z', toolCount: 3, organization: 'Example',
  departments: [department], department: department.id,
  capabilities: {}, warnings: [], truncated: false, objectives: [], requests: [],
  kpis: [{
    id: 'wait', name: 'Response time', status: 'saludable', value: 4, target: 5,
    unit: 'min', operator: 'menor', window: null, measuredAt: '2026-05-01T12:00:00.000Z',
  }],
};
const sync = {
  publishSupported: true, proposalsSupported: true,
  departments: [{
    department: 'Platform', localName: null, equipoId: 'team', version: 2, remoteVersion: 2,
    state: 'synced', proposal: null,
  }],
};
const alert = text => expect(screen.getByRole('alert').textContent).toContain(text);
const flush = () => act(async () => {});

// read.ts remembers whether the gateway is available for the lifetime of a page.
beforeEach(() => vi.resetModules());

test('Access loads departments and shows the reauthorization warning', async () => {
  const { Access, useBizAccess } = await import('../screens/Access');

  function Profile() {
    const access = useBizAccess();
    return access && <Access access={access} />;
  }

  const access = {
    admin: false, departments: [{ ...department, role: { id: 'miembro', name: 'Member' }, teams: [] }],
    policy: null, capabilities: [],
  };
  route('GET', accessUrl, access);
  render(<Profile />);
  expect(screen.queryByText(department.name)).toBeNull();
  await flush();
  expect(screen.getByText(department.name)).toBeTruthy();

  cleanup();
  route('GET', accessUrl, { ...access, departments: [], reauthorizeRequired: true });
  render(<Profile />);
  await flush();
  alert(t('access.reauthorize'));
  expect(screen.getByRole('button', { name: t('access.reconnect') })).toBeTruthy();
});

test('Biz loads the overview and shows the connection error when it is unavailable', async () => {
  const { Biz } = await import('../screens/Biz');
  route('GET', accessUrl, undefined, 204);
  route('GET', '/api/ext/biz/profile/status', undefined, 404);
  route('GET', teamsUrl, { connection: { connected: true, method: 'token', url: 'https://biz.example.test' }, teams: [team] });
  route('POST', teamWorkflow, daguResult(sync));
  render(<Biz />);
  expect(screen.getByText(t('biz.connecting'))).toBeTruthy();
  await flush();
  expect(screen.getByRole('heading', { name: team.name })).toBeTruthy();
  expect(screen.getByRole('link', { name: t('biz.open') }).getAttribute('href')).toBe('https://biz.example.test');

  cleanup();
  sessionStorage.clear();
  route('GET', teamsUrl, { error: 'connection_failed' }, 503);
  route('POST', teamWorkflow, daguResult({ error: 'connection_failed' }));
  render(<Biz />);
  await flush();
  alert(t('biz.connectionError'));
});

test('only an administrator sees Connect and Disconnect for the agent', async () => {
  const { Biz } = await import('../screens/Biz');
  const connected = { connection: { connected: true, method: 'oauth', url: 'https://biz.example.test' }, teams: [team] };
  route('GET', '/api/ext/biz/profile/status', undefined, 404);
  route('GET', teamsUrl, connected);
  route('GET', mailUrl, [{ bot: 'agent', address: 'agent@example.test' }]);
  route('POST', teamWorkflow, daguResult(sync));

  route('GET', accessUrl, { capabilities: ['app:panel', 'page:extension:biz'], departments: [] });
  render(<Biz />);
  await flush();
  expect(screen.getByRole('link', { name: t('biz.open') })).toBeTruthy();
  expect(screen.queryByRole('button', { name: t('biz.disconnect') })).toBeNull();

  cleanup();
  sessionStorage.clear();
  route('GET', accessUrl, { capabilities: ['app:panel', 'page:extension:biz', 'action:biz:disconnect-agent', 'action:biz:connect-agent'], departments: [], admin: true });
  render(<Biz />);
  await flush();
  expect(screen.getByRole('button', { name: t('biz.disconnect') })).toBeTruthy();

  cleanup();
  sessionStorage.clear();
  route('GET', accessUrl, { capabilities: ['app:panel', 'page:extension:biz'], departments: [] });
  route('GET', teamsUrl, { connection: { connected: false, login: '/agent/login' } });
  render(<Biz />);
  await flush();
  expect(screen.queryByRole('link', { name: t('biz.connect') })).toBeNull();
  expect(screen.getByText(t('biz.connectAdminOnly'))).toBeTruthy();
});

test('Biz ignores a cached disconnected state while checking the current connection', async () => {
  const { Biz } = await import('../screens/Biz');
  route('GET', accessUrl, undefined, 204);
  route('GET', '/api/ext/biz/profile/status', undefined, 404);
  route('POST', teamWorkflow, daguResult(sync));
  sessionStorage.setItem('biz.cache.overview', JSON.stringify({connection: {connected: false, login: '/agent/login'}}));
  let resolveOverview;
  const overview = new Promise(resolve => { resolveOverview = resolve; });
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => url === teamsUrl ? overview : fetch(url, init));
  render(<Biz />);
  expect(screen.getByText(t('biz.connecting'))).toBeTruthy();
  expect(screen.queryByRole('heading', {name: t('biz.connectTitle')})).toBeNull();
  resolveOverview(Response.json({connection: {connected: true}, teams: [team]}));
  await flush();
  expect(screen.getByRole('heading', {name: team.name})).toBeTruthy();
});

test('Biz Setup shows a skeleton while access validation is still pending', async () => {
  const { Biz } = await import('../screens/Biz');
  route('GET', '/api/ext/biz/profile/status', {connected: true});
  route('GET', '/api/ext/biz/profile/setup/status', {connected: true, notices: []});
  route('GET', teamsUrl, {connection: {connected: false, login: '/agent/login'}});
  let resolveAccess;
  const accessCheck = new Promise(resolve => { resolveAccess = resolve; });
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => url === accessUrl ? accessCheck : fetch(url, init));
  render(<Biz />);
  await flush();
  expect(screen.getByText(t('setup.loading')).closest('[aria-busy="true"]')).toBeTruthy();
  expect(screen.queryByRole('button', {name: t('access.connectButton')})).toBeNull();
  resolveAccess(Response.json({departments: []}));
  await flush();
  expect(screen.queryByText(t('setup.loading'))).toBeNull();
  expect(screen.getByRole('heading', {name: t('setup.title')})).toBeTruthy();
});

test('Biz waits for the connection before opening Setup automatically', async () => {
  const { Biz } = await import('../screens/Biz');
  const setupUrl = '/api/ext/biz/profile/setup/status';
  route('GET', accessUrl, { departments: [] });
  route('GET', '/api/ext/biz/profile/status', { connected: true });
  route('GET', setupUrl, { connected: true, notices: [] });
  route('POST', teamWorkflow, daguResult(sync));
  let resolveOverview;
  const overview = new Promise(resolve => { resolveOverview = resolve; });
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => url === teamsUrl ? overview : fetch(url, init));

  render(<Biz />);
  await flush();
  expect(fakeFetch.mock.calls.some(([url]) => url === setupUrl)).toBe(false);
  resolveOverview(Response.json({ connection: { connected: true }, teams: [team] }));
  await flush();
  expect(screen.getByRole('tab', { name: t('biz.tabTeams') }).getAttribute('aria-selected')).toBe('true');
  expect(fakeFetch.mock.calls.some(([url]) => url === setupUrl)).toBe(false);
});

test.each([
  ['before profile sign-in', false, false, 'access.connectButton'],
  ['after profile sign-in', true, false, 'setup.connect'],
  ['when the profile needs reauthorization', true, true, 'access.reconnect'],
])('Biz shows Setup without an agent grant %s', async (_scenario, connected, reauthorizeRequired, action) => {
  const { Biz } = await import('../screens/Biz');
  route('GET', accessUrl, { departments: [], reauthorizeRequired }, connected ? 200 : 204);
  route('GET', '/api/ext/biz/profile/status', { connected });
  route('GET', '/api/ext/biz/profile/setup/status', { connected: false, notices: [] });
  route('GET', teamsUrl, { connection: { connected: false, login: '/agent/login' } });

  render(<Biz />);
  await flush();
  const tabs = screen.getAllByRole('tab');
  expect(tabs.map(tab => tab.textContent)).toEqual([t('biz.tabSetup')]);
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  const button = screen.getByRole('button', { name: t(action) });
  if (action !== 'setup.connect') expect(button.form.getAttribute('action')).toBe('/api/ext/biz/profile/login');
});

test('Business loads a KPI and shows an error when the gateway and workflow fail', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  route('GET', contextUrl, context);
  route('GET', '/api/ext/biz/department?department=support', { department: 'support', leversSupported: true, levers: [], people: { supported: false, list: [] }, bots: [], warnings: [], truncated: false });
  render(<Business onContext={onContext} />);
  expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
  await flush();
  expect(screen.getByText('Response time')).toBeTruthy();
  expect(onContext).toHaveBeenLastCalledWith(context);

  cleanup();
  sessionStorage.clear();
  route('GET', contextUrl, undefined, 503);
  route('POST', '/test/dagu/ext-biz-context', undefined, 503);
  render(<Business onContext={onContext} />);
  await flush();
  alert(t('biz.teamErrors.workflow_not_started'));
});

test.each([403, 500])('Business never starts the unscoped workflow when the route answered %s', async status => {
  const { Business } = await import('../screens/Business');
  route('GET', contextUrl, undefined, status);
  render(<Business onContext={vi.fn()} />);
  await flush();
  expect(fakeFetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)).toEqual([`GET ${contextUrl}`]);
  expect(screen.getByRole('alert')).toBeTruthy();
});

test('Departments loads sync results and reports a failed workflow', async () => {
  const { Departments } = await import('../screens/Departments');
  const props = { version: 0, onPull: quiet, onPublished: async () => {}, onRestoreName: quiet };
  route('GET', accessUrl, undefined, 204);
  route('POST', teamWorkflow, daguResult(sync));
  const view = render(<Departments {...props} />);
  expect(screen.getByText(t('biz.syncLoading'))).toBeTruthy();
  await flush();
  expect(screen.getByText('Platform')).toBeTruthy();
  expect(screen.getByText(t('biz.syncStates.synced'))).toBeTruthy();
  const request = fakeFetch.mock.calls.find(([url]) => url === teamWorkflow);
  expect(JSON.parse(request[1].body)).toEqual({ FYSO_BIZ_OP: 'team-sync' });

  route('POST', teamWorkflow, daguResult({ error: 'connection_failed' }));
  view.rerender(<Departments {...props} version={1} />);
  await flush();
  alert(t('biz.teamErrors.connection_failed'));
});

test('Departments does not run the check for a read-only member and does not claim Biz is unreachable', async () => {
  const { Departments } = await import('../screens/Departments');
  const props = { version: 0, onPull: quiet, onPublished: async () => {}, onRestoreName: quiet };
  // A member of the Cuidado policy: no `workflow:*:run`; the gateway would answer 403 to the run.
  route('GET', accessUrl, { capabilities: ['app:panel', 'framework:machine:read', 'workflow:ext-biz-team:read'] });
  route('POST', teamWorkflow, daguResult(sync));
  const view = render(<Departments {...props} />);
  await flush();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain(t('biz.syncReadOnly'));
  expect(fakeFetch.mock.calls.some(([url]) => url === teamWorkflow)).toBe(false);
  expect(screen.getByRole('button', { name: t('biz.syncRefresh') }).disabled).toBe(true);

  // Someone who may run it gets the check, once the capabilities are known.
  cleanup();
  route('GET', accessUrl, { capabilities: ['workflow:ext-biz-team:run'] });
  render(<Departments {...props} />);
  await flush();
  expect(screen.getByText('Platform')).toBeTruthy();
  expect(screen.queryByText(t('biz.syncReadOnly'))).toBeNull();
  void view;
});

test('Mail loads the agent address and reports a failed address fetch', async () => {
  const { Mail } = await import('../screens/Mail');
  route('GET', mailUrl, [{ bot: 'agent', address: 'agent@example.test' }]);
  render(<Mail />);
  const toggle = screen.getByRole('switch');
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await flush();
  expect(screen.getByText('agent@example.test')).toBeTruthy();
  expect(toggle.getAttribute('aria-checked')).toBe('true');

  cleanup();
  route('GET', mailUrl, { error: 'unavailable' }, 503);
  render(<Mail />);
  await flush();
  alert(t('biz.mailError'));
});

test('Teams renders loading, a populated card and the list error', async () => {
  const { Teams } = await import('../screens/Teams');
  const reload = async () => {};
  route('GET', accessUrl, undefined, 204);
  route('POST', teamWorkflow, sync);
  const view = render(<Teams loading reload={reload} />);
  expect(screen.getByText(t('biz.teamsLoading'))).toBeTruthy();

  view.rerender(<Teams teams={[team]} loading={false} reload={reload} />);
  await flush();
  expect(screen.getByRole('heading', { name: team.name })).toBeTruthy();
  expect(screen.getByText(team.description)).toBeTruthy();

  view.rerender(<Teams error="connection_failed" loading={false} reload={reload} />);
  alert(t('biz.teamErrors.connection_failed'));
});

test('Teams disables download, update and review for a read-only member', async () => {
  const { Teams } = await import('../screens/Teams');
  route('GET', accessUrl, { capabilities: ['workflow:ext-biz-team:read'] });
  render(<Teams teams={[team, {...team, id: 'update', localVersion: 1}, {...team, id: 'current', localVersion: 2}]} loading={false} reload={quiet} />);
  await flush();
  expect(screen.getByText(t('biz.syncReadOnly'))).toBeTruthy();
  for (const key of ['teamDownload', 'teamUpdateAction', 'teamReview']) {
    const button = screen.getByRole('button', { name: t('biz.' + key) });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(fakeFetch.mock.calls.map(([url]) => url)).toEqual([accessUrl]);
});

test.each([true, false])('Teams prepares and reviews with run grants, with apply grant: %s', async mayApply => {
  const { Teams } = await import('../screens/Teams');
  const capabilities = ['workflow:ext-biz-team:run', 'workflow:fyso-bots-plan:run'];
  if (mayApply) capabilities.push('workflow:fyso-bots-apply:run');
  route('GET', accessUrl, { capabilities });
  route('POST', teamWorkflow, daguResult(sync));
  route('POST', '/test/dagu/fyso-bots-plan', { outputs: { plan: JSON.stringify({ plan: [], created: 1, changed: 0, deleted: 0 }) } });
  route('POST', '/test/dagu/fyso-bots-apply', { outputs: { apply: JSON.stringify({ commit: 'abc', created: 1, changed: 0 }) } });
  render(<Teams teams={[{...team, localVersion: 2}]} loading={false} reload={quiet} />);
  await flush();
  const review = screen.getByRole('button', { name: t('biz.teamReview') });
  expect(review.disabled).toBe(false);
  route('POST', teamWorkflow, daguResult({teamB64: 'abc', bots: [], skills: []}));
  fireEvent.click(review);
  await flush();
  const apply = screen.getByRole('button', { name: t('biz.teamApply') });
  expect(apply.disabled).toBe(!mayApply);
  route('POST', teamWorkflow, daguResult(sync));
  fireEvent.click(apply);
  await flush();
  expect(fakeFetch.mock.calls.some(([url]) => url === '/test/dagu/fyso-bots-apply')).toBe(mayApply);
});

test('Teams reports a refused workflow start separately from a Biz connection failure', async () => {
  const { Teams } = await import('../screens/Teams');
  route('GET', accessUrl, undefined, 204);
  route('POST', teamWorkflow, daguResult(sync));
  render(<Teams teams={[team]} loading={false} reload={quiet} />);
  await flush();
  route('POST', teamWorkflow, undefined, 403);
  fireEvent.click(screen.getByRole('button', { name: t('biz.teamDownload') }));
  await flush();
  expect(screen.getAllByRole('alert').every(node => node.textContent.includes(t('biz.teamErrors.workflow_not_started')))).toBe(true);
  expect(screen.queryByText(t('biz.teamErrors.connection_failed'))).toBeNull();
});

test.each(['http', 'network'])('Departments distinguishes a failed permissions lookup (%s)', async failure => {
  const { Departments } = await import('../screens/Departments');
  route('GET', accessUrl, undefined, 503);
  if (failure === 'network') fakeFetch.mockRejectedValueOnce(Error('network'));
  render(<Departments version={0} onPull={quiet} onPublished={quiet} onRestoreName={quiet} />);
  await flush();
  expect(screen.getByText(t('biz.permissionsUnavailable'))).toBeTruthy();
  expect(screen.queryByText(t('biz.syncReadOnly'))).toBeNull();
  expect(screen.getByRole('button', { name: t('biz.syncRefresh') }).disabled).toBe(true);
  expect(fakeFetch.mock.calls.map(([url]) => url)).toEqual([accessUrl]);
});

test.each([[true, 'unassigned', '', 'secret_detected'], [false, 'd4', 'd4', 'acceso_denegado']])('publishing asks for a destination (admin %s)', async (admin, value, departmentId, error) => {
  const { Departments } = await import('../screens/Departments');
  const result = {destinations: [{id: 'd4', name: 'Soporte'}], departments: [{department: 'Local', state: 'unpublished', remoteVersion: null}]};
  route('GET', accessUrl, undefined, 204);
  route('POST', teamWorkflow, daguResult(result));
  render(<Departments admin={admin} version={0} onPull={quiet} onPublished={quiet} onRestoreName={quiet} />);
  await flush();
  const button = screen.getByRole('button', {name: t('biz.syncPublish')});
  expect(button.disabled).toBe(true);
  expect(Boolean(screen.queryByRole('option', {name: t('biz.unassignedDestination')}))).toBe(admin);
  fireEvent.change(screen.getByRole('combobox', {name: t('biz.publishDestination')}), {target: {value}});
  expect(button.disabled).toBe(false);
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => url === teamWorkflow && JSON.parse(init.body).FYSO_BIZ_OP === 'team-sync'
    ? Promise.resolve(Response.json(daguResult(result))) : fetch(url, init));
  route('POST', teamWorkflow, daguResult({error}));
  fireEvent.click(button);
  await flush();
  const params = fakeFetch.mock.calls.filter(([url]) => url === teamWorkflow).map(([, init]) => JSON.parse(init.body));
  expect(params).toContainEqual({FYSO_BIZ_OP: 'team-publish', FYSO_BIZ_LOCAL_DEPARTMENT: 'Local', FYSO_BIZ_DEPARTMENT_ID: departmentId});
  alert(t(`biz.teamErrors.${error === 'secret_detected' ? 'publishSecretDetected' : error}`));
});

test('Setup shows the affected department and a localized delivery conflict', async () => {
  const { Setup } = await import('../screens/Setup');
  route('GET', '/api/ext/biz/profile/setup/status', {
    connected: true,
    notices: [{kind: 'failed', at: '2026-05-01T12:00:00.000Z',
      text: 'Sync failed (name_taken: Soporte E2E); the next run tries again'}],
  });
  render(<Setup access={{admin: false, departments: [], capabilities: [], policy: null}} />);
  await flush();
  expect(screen.getByText(t('setup.noticeFailed', {reason: `${t('setup.errors.name_taken')} (Soporte E2E)`}))).toBeTruthy();
});

test('Business renders the progress the extension computed with Biz\'s formula', async () => {
  const { Business } = await import('../screens/Business');
  const kr = (id, progress) => ({ id, name: id, status: 'activo', kpiId: 'k', initial: 80, value: 90, target: 100, progress });
  route('GET', contextUrl, {
    ...context,
    objectives: [{ id: 'o1', name: 'Objective', status: 'activo', progress: 0.25, keyResults: [kr('kr-half', 0.5), kr('kr-zero', 0)] }],
  });
  route('GET', '/api/ext/biz/department?department=support', { department: 'support', leversSupported: true, levers: [], people: { supported: false, list: [] }, bots: [], warnings: [], truncated: false });
  render(<Business onContext={quiet} />);
  await flush();
  const bar = name => screen.getByRole('progressbar', { name }).getAttribute('aria-valuenow');
  expect(bar('kr-half')).toBe('50');
  expect(bar('kr-zero')).toBe('0');
  expect(screen.getByText('25%')).toBeTruthy();
});

const leverContext = { ...context, objectives: [{ id: 'o1', name: 'Objective', status: 'activo', progress: 0, keyResults: [] }] };
const lever = (id, status, trigger) => ({ id, name: `Lever ${id}`, status, trigger, krId: 'kr', description: '', hypothesis: '', assignment: 'cualquier_agente', requests: [] });
const workStatus = { enabled: true, default: { kind: 'bot', target: 'agent' }, departments: {}, identity: 'Fixture project', skipped: [], entries: [] };

async function openLevers(levers) {
  const { Work } = await import('../screens/Work');
  route('GET', contextUrl, leverContext);
  route('GET', workUrl, workStatus);
  route('GET', `/api/ext/biz/requests?department=${department.id}`, { requests: [], truncated: false });
  route('GET', '/api/ext/biz/objective?id=o1&department=support', { objectiveId: 'o1', name: 'Objective', paused: false, pending: false, checkin: null, levers, decisions: [], truncated: false });
  render(<Work />);
  await flush();
  fireEvent.change(screen.getByLabelText(t('biz.workObjective')), { target: { value: 'o1' } });
  await flush();
}

test('Work anchors only on approved or reinforced levers with a recurring trigger', async () => {
  await openLevers([
    lever('recurring', 'aprobada', 'recurring'), lever('reinforced', 'reforzada', 'recurring'), lever('unknown', 'aprobada', ''),
    lever('single', 'aprobada', 'single'), lever('proposed', 'propuesta', 'recurring'), lever('cut', 'cortada', 'recurring'),
  ]);
  const offered = screen.getAllByRole('option').map(o => o.textContent).filter(n => n.startsWith('Lever '));
  expect(offered).toEqual(['Lever recurring · aprobada', 'Lever reinforced · reforzada', 'Lever unknown · aprobada']);
});

test('Work shows Biz\'s specific refusal for a lever and never treats it as uncertain', async () => {
  await openLevers([lever('once', 'aprobada', '')]);
  route('POST', workUrl, { error: 'refused', code: 'palanca_disparo_unico' });
  fireEvent.change(screen.getByLabelText(t('biz.workAnchor')), { target: { value: 'lever:once' } });
  fireEvent.change(screen.getByLabelText(t('biz.workTitle')), { target: { value: 'Title' } });
  fireEvent.change(screen.getByLabelText(t('biz.workInstructions')), { target: { value: 'Do it' } });
  fireEvent.click(screen.getByRole('button', { name: t('biz.workCreate') }));
  await flush();
  alert(t('biz.workRefusals.palanca_disparo_unico'));
  expect(screen.queryByText(t('biz.workCreateUncertain'))).toBeNull();
  expect(fakeFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

// ---- Department dashboard (E1), lever detail (E2), viewer scope (C3) ----

const departmentUrl = id => `/api/ext/biz/department?department=${id}`;
const bizUrl = 'https://biz.example';
const view = (levers, extra = {}) => ({
  department: 'support', leversSupported: true, levers, people: { supported: false, list: [] },
  bots: [{ name: 'Agente Ventas', team: 'Ventas' }], warnings: [], truncated: false, ...extra,
});
const deptLever = (id, status, extra = {}) => ({
  id, name: `Lever ${id}`, status, krId: 'kr', trigger: 'recurring', recurrence: { kind: 'mensual', text: 'el día 5 de cada mes' },
  description: 'Does a webinar', hypothesis: 'Recovers leads', assignment: 'otro_agente', assignee: 'Agente Ventas', pendingChange: null, cutReason: '',
  nextRound: { at: '2027-01-05T12:00:00.000Z', automatic: true }, learnings: [], requests: [], objectiveId: 'o1', objectiveName: 'Objective', ...extra,
});
const dashboard = {
  ...context,
  departments: [{ ...department, role: 'miembro', write: true }, { id: 'product', name: 'Product', role: 'lectura', write: false }],
  kpis: [
    { id: 'k1', name: 'Leads', status: 'en_rango', value: 90, target: 80, unit: 'leads', operator: 'gte', window: null, measuredAt: '' },
    { id: 'k2', name: 'Churn', status: 'sin_datos', value: null, target: 5, unit: '%', operator: 'lte', window: null, measuredAt: '' },
  ],
  objectives: [{ id: 'o1', name: 'Objective', status: 'activo', progress: 0.5, keyResults: [{ id: 'kr', name: 'Leads per week', status: 'activo', kpiId: 'k1', initial: 80, value: 90, target: 100, progress: 0.5 }] }],
  requests: [
    { id: 'r1', name: 'Open one', status: 'running', krId: '', executor: 'agente' },
    { id: 'r2', name: 'Waiting', status: 'blocked', krId: '', executor: 'agente' },
    { id: 'r3', name: 'Finished', status: 'done', krId: '', executor: 'agente' },
  ],
};
const setupDashboard = (levers = [deptLever('p1', 'reforzada')], viewExtra = {}) => {
  route('GET', contextUrl, dashboard);
  route('GET', departmentUrl('support'), view(levers, viewExtra));
};

test('Business is the department dashboard: KPIs, objectives with Biz progress, levers, open requests, bots and the Biz link', async () => {
  const { Business } = await import('../screens/Business');
  setupDashboard([deptLever('p1', 'reforzada', { pendingChange: { type: 'cut', reason: 'no moves the KR' } }), deptLever('p2', 'propuesta', { trigger: 'single', recurrence: null }), deptLever('p3', 'cortada')]);
  render(<Business onContext={quiet} bizUrl={bizUrl} onOpenWork={quiet} />);
  await flush();
  // The selector lists the person's departments and their role in the selected one.
  expect(screen.getByRole('option', { name: 'Product' })).toBeTruthy();
  expect(screen.getByText(t('access.role.miembro'))).toBeTruthy();
  expect(screen.queryByText(t('biz.readOnlyNotice', { department: department.name }))).toBeNull();
  expect(screen.getByText('Leads')).toBeTruthy();
  expect(screen.getByText(t('biz.states.en_rango'))).toBeTruthy();
  expect(screen.getByText(t('biz.states.sin_datos'))).toBeTruthy();
  expect(screen.getByText(t('biz.progressFormula'))).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: 'Leads per week' }).getAttribute('aria-valuenow')).toBe('50');
  expect(screen.getByText(/80 → 100 · .*90/)).toBeTruthy();
  // Levers with their state and the pending change; one opens the detail.
  expect(screen.getByText('Lever p1')).toBeTruthy();
  expect(screen.getByText(t('biz.states.reforzada'))).toBeTruthy();
  expect(screen.getByText(t('biz.leverPendingCutPill'))).toBeTruthy();
  expect(screen.getByText(t('biz.states.propuesta'))).toBeTruthy();
  expect(screen.getByText(t('biz.states.cortada'))).toBeTruthy();
  // Open requests only, with the way to Work.
  expect(screen.getByText('Open one')).toBeTruthy();
  expect(screen.getByText('Waiting')).toBeTruthy();
  expect(screen.queryByText('Finished')).toBeNull();
  expect(screen.getByRole('button', { name: t('biz.seeInWork') })).toBeTruthy();
  expect(screen.getByText('Agente Ventas')).toBeTruthy();
  expect(screen.getByRole('link', { name: t('biz.open') }).getAttribute('href')).toBe(bizUrl);
  // People are not offered by this Biz: the section stays hidden.
  expect(screen.queryByRole('heading', { name: t('biz.departmentPeople') })).toBeNull();
});

test('Business shows the people of the department only when Biz offers them', async () => {
  const { Business } = await import('../screens/Business');
  setupDashboard([], { people: { supported: true, list: [{ id: 'u1', name: 'Laura Gomez', role: 'lider' }, { id: 'u2', name: 'Sofia Paz', role: 'lectura' }] } });
  render(<Business onContext={quiet} bizUrl={bizUrl} />);
  await flush();
  expect(screen.getByRole('heading', { name: t('biz.departmentPeople') })).toBeTruthy();
  expect(screen.getByText('Laura Gomez')).toBeTruthy();
  expect(screen.getByText(t('access.role.lider'))).toBeTruthy();
  expect(screen.getByText(t('access.role.lectura'))).toBeTruthy();
});

test('Business gives a read-only role the dashboard and a notice', async () => {
  const { Business } = await import('../screens/Business');
  route('GET', contextUrl, { ...dashboard, department: 'product' });
  route('GET', departmentUrl('product'), view([]));
  render(<Business onContext={quiet} />);
  await flush();
  expect(screen.getByText(t('biz.readOnlyNotice', { department: 'Product' }))).toBeTruthy();
  expect(screen.getByText(t('access.role.lectura'))).toBeTruthy();
  expect(screen.getByText('Leads')).toBeTruthy();
});

test('Business starts again from the person\'s own departments when the remembered one is refused', async () => {
  const { Business } = await import('../screens/Business');
  sessionStorage.setItem('biz.cache.context.department', JSON.stringify('gone'));
  route('GET', '/api/ext/biz/context?department=gone', { error: 'department_not_allowed' });
  setupDashboard();
  render(<Business onContext={quiet} />);
  await flush();
  expect(screen.getByText('Leads')).toBeTruthy();
  cleanup();
  sessionStorage.clear();
  route('GET', contextUrl, { error: 'department_not_allowed' });
  render(<Business onContext={quiet} />);
  await flush();
  alert(t('biz.noDepartments'));
});

const staleSnapshot = (id, kpi) => ({ ...dashboard, department: id, kpis: [{ ...dashboard.kpis[0], id: `stale-${id}`, name: kpi }], objectives: [{ ...dashboard.objectives[0], name: `${kpi} objective` }], requests: [{ id: 'sr', name: `${kpi} request`, status: 'running', krId: '', executor: 'agente' }] });
const cacheKeys = () => Object.keys(sessionStorage).filter(k => k.startsWith('biz.cache.context'));

test('Business drops everything it shows and remembers when a department is refused', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  setupDashboard();
  render(<Business onContext={onContext} />);
  await flush();
  expect(screen.getByText('Leads')).toBeTruthy();
  expect(cacheKeys().length).toBeGreaterThan(0);
  // A snapshot of a department that is still listed shows at once while the fresh read runs...
  sessionStorage.setItem('biz.cache.context:product', JSON.stringify(staleSnapshot('product', 'Stale KPI')));
  route('GET', '/api/ext/biz/context?department=product', { error: 'department_not_allowed' });
  route('GET', contextUrl, { error: 'department_not_allowed' });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'product' } });
  expect(screen.getByText('Stale KPI')).toBeTruthy();
  await flush();
  // ...and a refusal leaves no KPI, objective, request or remembered snapshot behind.
  alert(t('biz.noDepartments'));
  for (const text of ['Stale KPI', 'Leads', 'Objective', 'Stale KPI objective', 'Open one', 'Stale KPI request']) expect(screen.queryByText(text)).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(cacheKeys()).toEqual([]);
  expect(onContext).toHaveBeenLastCalledWith(undefined);
});

test('Business drops the dashboard when the person\'s own read is refused on refresh', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  setupDashboard();
  render(<Business onContext={onContext} />);
  await flush();
  expect(screen.getByText('Open one')).toBeTruthy();
  route('GET', contextUrl, { error: 'department_not_allowed' });
  route('GET', '/api/ext/biz/context?department=support', { error: 'department_not_allowed' });
  fireEvent.click(screen.getByRole('button', { name: t('biz.refresh') }));
  await flush();
  alert(t('biz.noDepartments'));
  for (const text of ['Leads', 'Open one', 'Lever p1']) expect(screen.queryByText(text)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(cacheKeys()).toEqual([]);
  expect(onContext).toHaveBeenLastCalledWith(undefined);
});

test.each([[{ error: 'department_not_allowed' }, 200], [{ error: 'tool_denied' }, 200], [{}, 403], [{}, 401]])('Business drops the dashboard and its remembered copy when the gateway itself refuses a refresh (%j, %i)', async (body, status) => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  setupDashboard();
  render(<Business onContext={onContext} />);
  await flush();
  expect(screen.getByText('Leads')).toBeTruthy();
  expect(cacheKeys().length).toBeGreaterThan(0);
  route('GET', contextUrl, body, status);
  route('GET', '/api/ext/biz/context?department=support', body, status);
  fireEvent.click(screen.getByRole('button', { name: t('biz.refresh') }));
  await flush();
  alert(t('biz.noDepartments'));
  for (const text of ['Leads', 'Open one', 'Lever p1']) expect(screen.queryByText(text)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(cacheKeys()).toEqual([]);
  expect(onContext).toHaveBeenLastCalledWith(undefined);
});

test('Business drops the dashboard when the department read answers tool_denied, and starts again from the person\'s own departments', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  setupDashboard();
  render(<Business onContext={onContext} />);
  await flush();
  expect(screen.getByText('Leads')).toBeTruthy();
  expect(cacheKeys().length).toBeGreaterThan(0);
  route('GET', '/api/ext/biz/context?department=support', dashboard);
  route('GET', departmentUrl('support'), { error: 'tool_denied' });
  route('GET', contextUrl, { error: 'department_not_allowed' });
  fireEvent.click(screen.getByRole('button', { name: t('biz.refresh') }));
  await flush(); await flush();
  alert(t('biz.noDepartments'));
  for (const text of ['Leads', 'Open one', 'Lever p1']) expect(screen.queryByText(text)).toBeNull();
  expect(screen.queryByText(t('biz.departmentExtraFailed'))).toBeNull();
  expect(cacheKeys()).toEqual([]);
  expect(onContext).toHaveBeenLastCalledWith(undefined);
});

test('Business recovers once from a refused department read, then keeps a stable notice and queries nothing more', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  route('GET', contextUrl, dashboard);
  route('GET', departmentUrl('support'), { error: 'acceso_denegado' });
  render(<Business onContext={onContext} />);
  for (let i = 0; i < 6; i++) await flush();
  alert(t('biz.departmentNotAllowed'));
  for (const text of ['Leads', 'Open one', 'Lever p1']) expect(screen.queryByText(text)).toBeNull();
  expect(cacheKeys()).toEqual([]);
  expect(onContext).toHaveBeenLastCalledWith(undefined);
  const urls = () => fakeFetch.mock.calls.map(([url]) => url);
  expect(urls().filter(url => url === departmentUrl('support')).length).toBe(2);
  expect(urls().filter(url => url === contextUrl).length).toBeLessThanOrEqual(2);
  const before = fakeFetch.mock.calls.length;
  for (let i = 0; i < 6; i++) await flush();
  expect(fakeFetch.mock.calls.length).toBe(before);
  alert(t('biz.departmentNotAllowed'));
});

test('Business does not show a remembered department before this session confirms it', async () => {
  const { Business } = await import('../screens/Business');
  const onContext = vi.fn();
  sessionStorage.setItem('biz.cache.context.department', JSON.stringify('old'));
  sessionStorage.setItem('biz.cache.context:old', JSON.stringify(staleSnapshot('old', 'Stale KPI')));
  setupDashboard();
  route('GET', '/api/ext/biz/context?department=old', dashboard);
  render(<Business onContext={onContext} />);
  // Before the first fresh read, nothing of the remembered snapshot is rendered or handed to the host.
  expect(screen.queryByText('Stale KPI')).toBeNull();
  expect(onContext).not.toHaveBeenCalled();
  await flush();
  expect(screen.queryByText('Stale KPI')).toBeNull();
  expect(screen.getByText('Leads')).toBeTruthy();
});

test('Business keeps the dashboard when the levers read fails, and says so', async () => {
  const { Business } = await import('../screens/Business');
  route('GET', contextUrl, dashboard);
  route('GET', departmentUrl('support'), undefined, 503);
  render(<Business onContext={quiet} />);
  await flush();
  expect(screen.getByText('Leads')).toBeTruthy();
  expect(screen.getByText(t('biz.departmentExtraFailed'))).toBeTruthy();
});

test('the lever detail shows what Biz returns and only the allowed actions', async () => {
  const { Business } = await import('../screens/Business');
  const onAdvance = vi.fn();
  setupDashboard([deptLever('p1', 'reforzada', {
    pendingChange: { type: 'reinforce', reason: 'two sessions a month', fields: { name: '', description: '', hypothesis: 'More leads', trigger: '', recurrence: null } },
    learnings: [{ id: 'a1', requestId: 'r', tried: 'November webinar', expected: '10 leads', measured: '7 demos', conclusion: 'Remind the same day', author: 'laura', agent: 'Agente Ventas', at: '2026-11-28T00:00:00Z' }],
    requests: [{ id: 's1', name: 'Guest list', status: 'blocked', executor: 'agente', createdAt: '', round: '' }],
  })]);
  render(<Business onContext={quiet} bizUrl={`${bizUrl}/`} onAdvance={onAdvance} />);
  await flush();
  fireEvent.click(screen.getByText('Lever p1'));
  expect(screen.getByRole('heading', { name: 'Lever p1' })).toBeTruthy();
  expect(screen.getByText(t('biz.states.reforzada'))).toBeTruthy();
  expect(screen.getByText(new RegExp(`${t('biz.leverObjective', { name: 'Objective' })} · ${t('biz.leverKr', { name: 'Leads per week' })} · Agente Ventas`))).toBeTruthy();
  expect(screen.getByText('Does a webinar')).toBeTruthy();
  expect(screen.getByText('Recovers leads')).toBeTruthy();
  expect(screen.getByText('el día 5 de cada mes')).toBeTruthy();
  expect(screen.getByText(t('biz.leverRoundAutomatic'))).toBeTruthy();
  expect(screen.getByText(/80 → 100/)).toBeTruthy();
  expect(screen.getByText(/two sessions a month/)).toBeTruthy();
  expect(screen.getByText(t('biz.leverChangeHypothesis', { value: 'More leads' }))).toBeTruthy();
  expect(screen.getByText('November webinar')).toBeTruthy();
  expect(screen.getByText('Remind the same day')).toBeTruthy();
  expect(screen.getByText('Guest list')).toBeTruthy();
  expect(screen.getByText(t('biz.states.blocked'))).toBeTruthy();
  // Decisions stay in Biz: a link to the plan, never an approve / cut / reinforce button.
  expect(screen.getByRole('link', { name: t('biz.leverDecide') }).getAttribute('href')).toBe(`${bizUrl}/objetivos/o1?tab=plan#palanca-p1`);
  expect(screen.queryByRole('button', { name: /aprobar|cortar|reforzar|approve|cut|reinforce/i })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: t('biz.leverAdvance') }));
  expect(onAdvance).toHaveBeenCalledWith({ department: 'support', objective: 'o1', lever: 'p1' });
  fireEvent.click(screen.getByRole('button', { name: new RegExp(t('biz.levers')) }));
  expect(screen.getByRole('heading', { name: t('biz.levers') })).toBeTruthy();
});

test.each([
  ['a single-trigger lever', deptLever('p1', 'aprobada', { trigger: 'single', recurrence: null, nextRound: null }), false],
  ['a proposed lever', deptLever('p1', 'propuesta'), false],
  ['a cut lever', deptLever('p1', 'cortada', { cutReason: 'does not move it' }), false],
  ['an approved recurring lever', deptLever('p1', 'aprobada'), true],
])('the next round can be brought forward only for an approved or reinforced recurring lever: %s', async (_name, lever, offered) => {
  const { Business } = await import('../screens/Business');
  setupDashboard([lever]);
  render(<Business onContext={quiet} bizUrl={bizUrl} onAdvance={quiet} />);
  await flush();
  fireEvent.click(screen.getByText('Lever p1'));
  expect(!!screen.queryByRole('button', { name: t('biz.leverAdvance') })).toBe(offered);
  if (lever.cutReason) expect(screen.getByText(lever.cutReason)).toBeTruthy();
});

test('a read-only role cannot bring a round forward', async () => {
  const { Business } = await import('../screens/Business');
  route('GET', contextUrl, { ...dashboard, department: 'product' });
  route('GET', departmentUrl('product'), view([deptLever('p1', 'aprobada')]));
  render(<Business onContext={quiet} bizUrl={bizUrl} onAdvance={quiet} />);
  await flush();
  fireEvent.click(screen.getByText('Lever p1'));
  expect(screen.queryByRole('button', { name: t('biz.leverAdvance') })).toBeNull();
  expect(screen.getByRole('link', { name: t('biz.leverDecide') })).toBeTruthy();
});

test('Biz puts Departamento second, drops the old Business tab and maps the remembered one', async () => {
  const { Biz } = await import('../screens/Biz');
  route('GET', accessUrl, undefined, 204);
  route('GET', '/api/ext/biz/profile/status', undefined, 404);
  route('GET', teamsUrl, { connection: { connected: true, url: bizUrl }, teams: [team] });
  route('POST', teamWorkflow, daguResult(sync));
  sessionStorage.setItem('biz.tab', 'business');
  setupDashboard();
  render(<Biz />);
  await flush();
  const tabs = screen.getAllByRole('tab').map(tab => tab.textContent);
  expect(tabs.slice(0, 3)).toEqual([t('biz.tabTeams'), t('biz.tabDepartment'), t('biz.tabWork')]);
  expect(tabs).not.toContain(t('biz.tabBusiness'));
  expect(screen.getByRole('tab', { name: t('biz.tabDepartment') }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('Leads')).toBeTruthy();
});

test('bringing a round forward opens Work with the lever preselected', async () => {
  const { Biz } = await import('../screens/Biz');
  route('GET', accessUrl, undefined, 204);
  route('GET', '/api/ext/biz/profile/status', undefined, 404);
  route('GET', teamsUrl, { connection: { connected: true, url: bizUrl }, teams: [team] });
  route('POST', teamWorkflow, daguResult(sync));
  sessionStorage.setItem('biz.tab', 'department');
  setupDashboard([deptLever('p1', 'aprobada')]);
  route('GET', '/api/ext/biz/context?department=support', dashboard);
  route('GET', workUrl, workStatus);
  route('GET', '/api/ext/biz/requests?department=support', { requests: [], truncated: false });
  route('GET', '/api/ext/biz/objective?id=o1&department=support', { objectiveId: 'o1', name: 'Objective', paused: false, pending: false, checkin: null, levers: [lever('p1', 'aprobada', 'recurring')], decisions: [], truncated: false });
  render(<Biz />);
  await flush();
  fireEvent.click(screen.getByText('Lever p1'));
  fireEvent.click(screen.getByRole('button', { name: t('biz.leverAdvance') }));
  await flush();
  expect(screen.getByRole('tab', { name: t('biz.tabWork') }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByLabelText(t('biz.workObjective')).value).toBe('o1');
  expect(screen.getByLabelText(t('biz.workAnchor')).value).toBe('lever:p1');
});

test('Work cannot create in a read-only department and names the department refusal', async () => {
  const { Work } = await import('../screens/Work');
  const readOnlyContext = { ...dashboard, department: 'product', departments: dashboard.departments };
  route('GET', contextUrl, readOnlyContext);
  route('GET', workUrl, workStatus);
  route('GET', '/api/ext/biz/requests?department=support', { requests: [], truncated: false });
  render(<Work />);
  await flush();
  expect(screen.getByText(t('biz.readOnlyNotice', { department: 'Product' }))).toBeTruthy();
  expect(screen.getAllByRole('button', { name: t('biz.workCreate') }).at(-1).disabled).toBe(true);

  cleanup();
  route('GET', contextUrl, dashboard);
  route('GET', '/api/ext/biz/requests?department=support', { requests: [], truncated: false });
  route('POST', workUrl, { error: 'department_not_allowed' });
  render(<Work />);
  await flush();
  fireEvent.change(screen.getByLabelText(t('biz.workTitle')), { target: { value: 'Title' } });
  fireEvent.change(screen.getByLabelText(t('biz.workInstructions')), { target: { value: 'Do it' } });
  fireEvent.click(screen.getAllByRole('button', { name: t('biz.workCreate') }).at(-1));
  await flush();
  alert(t('biz.departmentNotAllowed'));
});

test('Work names the objective with the lever or KR it anchors on, so the extension can verify them', async () => {
  const { Work } = await import('../screens/Work');
  route('GET', contextUrl, dashboard);
  route('GET', workUrl, workStatus);
  route('GET', '/api/ext/biz/requests?department=support', { requests: [], truncated: false });
  route('GET', '/api/ext/biz/objective?id=o1&department=support', { objectiveId: 'o1', name: 'Objective', paused: false, pending: false, checkin: null, levers: [lever('p1', 'aprobada', 'recurring')], decisions: [], truncated: false });
  route('POST', workUrl, { id: 'new' });
  render(<Work />);
  await flush();
  fireEvent.change(screen.getByLabelText(t('biz.workObjective')), { target: { value: 'o1' } });
  await flush();
  fireEvent.change(screen.getByLabelText(t('biz.workAnchor')), { target: { value: 'lever:p1' } });
  fireEvent.change(screen.getByLabelText(t('biz.workTitle')), { target: { value: 'Title' } });
  fireEvent.change(screen.getByLabelText(t('biz.workInstructions')), { target: { value: 'Do it' } });
  fireEvent.click(screen.getAllByRole('button', { name: t('biz.workCreate') }).at(-1));
  await flush();
  const post = fakeFetch.mock.calls.find(([, init]) => init?.method === 'POST');
  expect(JSON.parse(post[1].body)).toMatchObject({ department: 'support', objective: 'o1', lever: 'p1' });
});
