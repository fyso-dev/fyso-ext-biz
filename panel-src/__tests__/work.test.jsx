import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { fakeFetch, route } from './fake-fetch.mjs';
import { translate as t } from './panel-sdk';

const flush = () => act(async () => {});
const sales = { id: 'd1', name: 'Ventas' }, product = { id: 'd2', name: 'Producto' };
const context = (department = '', objectives = []) => ({
  collectedAt: '2026-12-01T12:00:00.000Z', toolCount: 3, organization: 'Acme', departments: [sales, product], department,
  capabilities: {}, warnings: [], truncated: false, kpis: [], requests: [], objectives,
});
const objective = { id: 'o1', name: 'Crecer', status: 'activo', progress: 0.5, keyResults: [{ id: 'kr1', name: 'Leads', status: 'activo', kpiId: '', initial: 0, value: 5, target: 10, progress: 0.5 }] };
const plan = { objectiveId: 'o1', name: 'Crecer', paused: false, pending: false, checkin: null, decisions: [], truncated: false, levers: [
  { id: 'p1', name: 'Seguimiento', status: 'aprobada', trigger: 'recurring', krId: 'kr1', description: '', hypothesis: '', assignment: '', requests: [] },
  { id: 'p2', name: 'Una vez', status: 'aprobada', trigger: 'single', krId: 'kr1', description: '', hypothesis: '', assignment: '', requests: [] },
] };
const status = (extra = {}) => ({ enabled: true, identity: 'Fyso project', default: { kind: 'bot', target: 'agent' }, departments: {}, skipped: [], entries: [], ...extra });
const request = (id, department, state, extra = {}) => ({ id, title: `Solicitud ${id}`, state, department, krId: '', leverId: '', agent: 'Agente Ventas', requestedBy: '', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-02T10:00:00Z', ...extra });
const listUrl = department => `/api/ext/biz/requests?department=${department}`;

function setup({ departments, work = status(), list = { requests: [], truncated: false } } = {}) {
  route('GET', '/api/ext/biz/work', work);
  route('GET', '/api/ext/biz/context?department=', departments ? { ...context(), departments } : context());
  route('GET', listUrl('d1'), list);
  route('GET', listUrl('d2'), { requests: [request('c', 'd2', 'pending', { agent: '', requestedBy: 'diego@example.invalid' })], truncated: false });
  route('GET', listUrl(''), { requests: [...list.requests, request('c', 'd2', 'pending', { agent: '', requestedBy: 'diego@example.invalid' })], truncated: false });
  return import('../screens/Work').then(({ Work }) => render(<Work />));
}
beforeEach(() => vi.resetModules());

test('routing lists one bot per department plus the default and saves department:bot pairs, keeping departments it does not show', async () => {
  await setup({ work: status({ revision: 'rev-1', departments: { d1: { kind: 'bot', target: 'agent' }, hidden: { kind: 'bot', target: 'other' } } }) });
  await flush();
  const routing = screen.getByRole('region', { name: t('biz.workRoutingTitle') });
  expect(within(routing).getByText(t('biz.workRoutingIntro', { identity: 'Fyso project' }))).toBeTruthy();
  expect(within(routing).getByRole('combobox', { name: 'Ventas' }).value).toBe('agent');
  expect(within(routing).getByRole('combobox', { name: 'Producto' }).value).toBe('');
  expect(within(routing).getByRole('combobox', { name: t('biz.workOtherDepartments') }).value).toBe('agent');
  fireEvent.change(within(routing).getByRole('combobox', { name: 'Producto' }), { target: { value: 'agent' } });
  fireEvent.change(within(routing).getByRole('combobox', { name: t('biz.workOtherDepartments') }), { target: { value: '' } });
  route('POST', '/api/ext/biz/dispatch/config', { ok: true });
  fireEvent.click(within(routing).getByRole('button', { name: t('biz.workSaveRouting') }));
  await flush();
  const call = fakeFetch.mock.calls.find(([url]) => url === '/api/ext/biz/dispatch/config');
  expect(JSON.parse(call[1].body)).toEqual({ target: '', departments: { d1: 'agent', d2: 'agent', hidden: 'other' }, revision: 'rev-1' });
  expect(screen.getByText(t('biz.workRoutingSaved'))).toBeTruthy();
});

test('a failed save of the routing says so and keeps the form', async () => {
  await setup();
  await flush();
  route('POST', '/api/ext/biz/dispatch/config', { error: 'x' });
  fireEvent.click(screen.getByRole('button', { name: t('biz.workSaveRouting') }));
  await flush();
  expect(screen.getAllByRole('alert').some(node => node.textContent.includes(t('biz.workConfigError')))).toBe(true);
  route('POST', '/api/ext/biz/dispatch/config', { error: 'department_not_allowed' });
  fireEvent.click(screen.getByRole('button', { name: t('biz.workSaveRouting') }));
  await flush();
  expect(screen.getAllByRole('alert').some(node => node.textContent.includes(t('biz.workConfigNotAllowed')))).toBe(true);
});

test('requests show state, who has them and what they wait for, and a row opens to its progress and evidence', async () => {
  const waiting = request('b', 'd1', 'question', { title: 'Lista de invitados' });
  await setup({ list: { requests: [request('a', 'd1', 'in_progress', { leverId: 'p1', title: 'Armar la secuencia' }), waiting, request('e', 'd1', 'done'), request('f', 'd1', 'failed')], truncated: false },
    work: status({ entries: [{ id: 'a', state: 'sent', at: '2026-12-02T10:00:00Z', target: { kind: 'bot', target: 'agent' } }, { id: 'b', state: 'uncertain', at: '2026-12-02T10:00:00Z', target: { kind: 'bot', target: 'agent' } }] }) });
  await flush();
  const requests = screen.getByRole('region', { name: t('biz.reqTitle') });
  expect(within(requests).getByRole('button', { name: 'Ventas' }).getAttribute('aria-pressed')).toBe('true');
  for (const state of ['in_progress', 'question', 'done', 'failed']) expect(within(requests).getAllByText(t(`biz.reqState.${state}`)).length).toBeGreaterThan(0);
  expect(within(requests).getByText(/Agente Ventas · palanca · enviada a agent/)).toBeTruthy();
  expect(within(requests).getByText(new RegExp(t('biz.reqWaitingYou')))).toBeTruthy();
  expect(screen.getAllByRole('status').some(node => node.textContent.includes(t('biz.workUncertainNotice', { count: 1 })))).toBe(true);
  route('GET', '/api/ext/biz/request?id=b', { id: 'b', department: 'd1', state: 'question', waiting: true, agent: 'Agente Ventas', objective: 'Crecer', requestedBy: '', createdAt: '', plan: [{ title: 'Paso uno', status: 'completed' }],
    steps: [{ at: '2026-12-01T10:00:00Z', status: 'in_progress', text: 'Tomada por Agente Ventas' }, { at: '2026-12-01T11:00:00Z', status: 'awaiting_feedback', text: '¿Incluyo a quienes pidieron demo?' }],
    evidence: [{ name: 'lista.csv' }, { name: 'informe.pdf', url: 'https://biz.example.invalid/e/informe.pdf' }], link: 'https://biz.example.invalid/trabajo?solicitud=b' });
  fireEvent.click(within(requests).getByRole('button', { name: /Lista de invitados/ }));
  await flush();
  expect(screen.getByText('¿Incluyo a quienes pidieron demo?')).toBeTruthy();
  expect(screen.getByText('Tomada por Agente Ventas')).toBeTruthy();
  expect(screen.getByText('lista.csv')).toBeTruthy();
  expect(screen.getByText('Paso uno', { exact: false })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'informe.pdf' }).getAttribute('href')).toBe('https://biz.example.invalid/e/informe.pdf');
  expect(screen.getByRole('link', { name: `${t('biz.reqAnswer')} ↗` }).getAttribute('href')).toBe('https://biz.example.invalid/trabajo?solicitud=b');
});

test('a request that does not wait for a person has no link to answer, and a failed detail is reported', async () => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress'), request('z', 'd1', 'pending', { title: 'Sin detalle' })], truncated: false } });
  await flush();
  route('GET', '/api/ext/biz/request?id=a', { id: 'a', department: 'd1', state: 'in_progress', waiting: false, agent: '', objective: '', requestedBy: '', createdAt: '', plan: [], steps: [], evidence: [], link: 'https://biz.example.invalid/trabajo?solicitud=a' });
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  await flush();
  expect(screen.getByText(t('biz.reqNoEvidence'))).toBeTruthy();
  expect(screen.getByText(t('biz.reqNoProgress'))).toBeTruthy();
  expect(screen.queryByRole('link', { name: `${t('biz.reqAnswer')} ↗` })).toBeNull();
  route('GET', '/api/ext/biz/request?id=z', { error: 'remote_error' });
  fireEvent.click(screen.getByRole('button', { name: /Sin detalle/ }));
  await flush();
  expect(screen.getAllByRole('alert').some(node => node.textContent.includes(t('biz.reqDetailError')))).toBe(true);
});

test('the department filter reads that department, and Todas reads every one in scope; a request created by another department shows its author', async () => {
  await setup();
  await flush();
  const requests = screen.getByRole('region', { name: t('biz.reqTitle') });
  expect(within(requests).getByText(t('biz.reqEmpty'))).toBeTruthy();
  fireEvent.click(within(requests).getByRole('button', { name: 'Producto' }));
  await flush();
  expect(within(requests).getByText(/sin agente asignado · creada por diego@example.invalid/)).toBeTruthy();
  fireEvent.click(within(requests).getByRole('button', { name: t('biz.reqAll') }));
  await flush();
  expect(fakeFetch.mock.calls.some(([url]) => url === listUrl(''))).toBe(true);
});

test('a read-only department is listed but cannot receive a new request', async () => {
  await setup({ departments: [{ ...sales, write: true, role: 'lider' }, { ...product, write: false, role: 'lectura' }] });
  await flush();
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  const options = within(within(form).getByLabelText(t('biz.department'))).getAllByRole('option').map(o => o.textContent);
  expect(options).toEqual([t('biz.selectDepartment'), 'Ventas', 'Producto']);
  route('GET', '/api/ext/biz/context?department=d2', { ...context('d2'), departments: [{ ...sales, write: true }, { ...product, write: false }] });
  fireEvent.change(within(form).getByLabelText(t('biz.department')), { target: { value: 'd2' } });
  await flush();
  expect(within(form).getByText(t('biz.readOnlyNotice', { department: 'Producto' }))).toBeTruthy();
  expect(within(form).getByRole('button', { name: t('biz.workCreate') }).disabled).toBe(true);
});

test('a lever preselected from the lever detail comes with its objective and is sent with it', async () => {
  route('GET', '/api/ext/biz/work', status());
  route('GET', '/api/ext/biz/context?department=d1', context('d1', [objective]));
  route('GET', listUrl('d1'), { requests: [], truncated: false });
  route('GET', listUrl(''), { requests: [], truncated: false });
  route('GET', '/api/ext/biz/objective?id=o1&department=d1', plan);
  const { Work } = await import('../screens/Work');
  render(<Work anchor={{ department: 'd1', objective: 'o1', lever: 'p1' }} />);
  await flush(); await flush();
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  expect(within(form).getByLabelText(t('biz.workAnchor')).value).toBe('lever:p1');
  fireEvent.change(within(form).getByLabelText(t('biz.workTitle')), { target: { value: 'Ronda' } });
  fireEvent.change(within(form).getByLabelText(t('biz.workInstructions')), { target: { value: 'Ya' } });
  route('POST', '/api/ext/biz/work', { id: 'n2' });
  fireEvent.click(within(form).getByRole('button', { name: t('biz.workCreate') }));
  await flush();
  const post = fakeFetch.mock.calls.find(([url, init]) => url === '/api/ext/biz/work' && init?.method === 'POST');
  expect(JSON.parse(post[1].body)).toMatchObject({ department: 'd1', objective: 'o1', lever: 'p1' });
});

const reads = prefix => fakeFetch.mock.calls.filter(([url]) => url.startsWith(`/api/ext/biz/${prefix}`)).length;

test('a preselection whose department was revoked is dropped when access recovers: no objective query and no loop', async () => {
  route('GET', '/api/ext/biz/work', status());
  route('GET', '/api/ext/biz/context?department=d1', { error: 'tool_denied' });
  route('GET', '/api/ext/biz/context?department=', context('d2', [objective]));
  route('GET', listUrl('d1'), { requests: [], truncated: false });
  route('GET', listUrl('d2'), { requests: [], truncated: false });
  route('GET', listUrl(''), { requests: [], truncated: false });
  const { Work } = await import('../screens/Work');
  render(<Work anchor={{ department: 'd1', objective: 'o1', lever: 'p1' }} />);
  await flush(); await flush(); await flush();
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  expect(within(form).getByLabelText(t('biz.department')).value).toBe('d2');
  expect(within(form).getByLabelText(t('biz.workObjective')).value).toBe('');
  expect(reads('objective')).toBe(0);
  expect(reads('context')).toBe(2);
  expect(reads('work')).toBeLessThanOrEqual(2);
});

test('a preselected objective that is no longer among the department\'s objectives is not applied', async () => {
  route('GET', '/api/ext/biz/work', status());
  route('GET', '/api/ext/biz/context?department=d1', context('d1', []));
  route('GET', listUrl('d1'), { requests: [], truncated: false });
  route('GET', listUrl(''), { requests: [], truncated: false });
  const { Work } = await import('../screens/Work');
  render(<Work anchor={{ department: 'd1', objective: 'o1', lever: 'p1' }} />);
  await flush(); await flush(); await flush();
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  expect(within(form).getByLabelText(t('biz.department')).value).toBe('d1');
  expect(within(form).getByLabelText(t('biz.workObjective')).value).toBe('');
  expect(within(form).getByLabelText(t('biz.workAnchor')).value).toBe('');
  expect(reads('objective')).toBe(0);
});

test('a new request for this environment keeps its agent; one for the department sends no destination and anchors to a key result or a recurring lever', async () => {
  await setup();
  await flush();
  route('GET', '/api/ext/biz/context?department=d1', context('d1', [objective]));
  route('GET', '/api/ext/biz/objective?id=o1&department=d1', plan);
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  fireEvent.change(within(form).getByLabelText(t('biz.department')), { target: { value: 'd1' } });
  await flush();
  fireEvent.change(within(form).getByLabelText(t('biz.workObjective')), { target: { value: 'o1' } });
  await flush();
  const anchor = within(form).getByLabelText(t('biz.workAnchor'));
  expect([...anchor.querySelectorAll('option')].map(o => o.textContent)).toEqual([t('biz.workOptional'), 'Leads', 'Seguimiento · aprobada']);
  expect(within(form).getByLabelText(t('biz.workWhoMine')).checked).toBe(true);
  expect(within(form).getByText(t('biz.workDestination', { identity: 'Fyso project' }))).toBeTruthy();
  fireEvent.click(within(form).getByLabelText(t('biz.workWhoDepartment')));
  expect(within(form).getByText(t('biz.workDestinationDepartment'))).toBeTruthy();
  fireEvent.change(anchor, { target: { value: 'lever:p1' } });
  fireEvent.change(within(form).getByLabelText(t('biz.workTitle')), { target: { value: 'Ronda de enero' } });
  fireEvent.change(within(form).getByLabelText(t('biz.workInstructions')), { target: { value: 'Armá la lista' } });
  route('POST', '/api/ext/biz/work', { id: 'new1' });
  fireEvent.click(within(form).getByRole('button', { name: t('biz.workCreate') }));
  await flush();
  const post = fakeFetch.mock.calls.find(([url, init]) => url === '/api/ext/biz/work' && init?.method === 'POST');
  expect(JSON.parse(post[1].body)).toEqual({ department: 'd1', destination: 'department', title: 'Ronda de enero', instructions: 'Armá la lista', objective: 'o1', lever: 'p1' });
  expect(screen.getByText(t('biz.workCreated', { id: 'new1' }))).toBeTruthy();
  // The list was read again to show it.
  expect(fakeFetch.mock.calls.filter(([url]) => url === listUrl('d1')).length).toBeGreaterThan(1);
});

test.each([
  [{ error: 'refused', code: 'palanca_disparo_unico' }, t('biz.workRefusals.palanca_disparo_unico')],
  [{ error: 'department_not_allowed' }, t('biz.departmentNotAllowed')],
  [{ error: 'tool_denied' }, t('biz.workCreateDenied')],
  [{ error: 'uncertain' }, t('biz.workCreateUncertain')],
])('creating reports %j without retrying', async (answer, message) => {
  await setup();
  await flush();
  route('GET', '/api/ext/biz/context?department=d1', context('d1', []));
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  fireEvent.change(within(form).getByLabelText(t('biz.department')), { target: { value: 'd1' } });
  await flush();
  fireEvent.change(within(form).getByLabelText(t('biz.workTitle')), { target: { value: 'T' } });
  fireEvent.change(within(form).getByLabelText(t('biz.workInstructions')), { target: { value: 'I' } });
  route('POST', '/api/ext/biz/work', answer);
  fireEvent.click(within(form).getByRole('button', { name: t('biz.workCreate') }));
  await flush();
  expect(within(form).getByRole('alert').textContent).toContain(message);
  expect(fakeFetch.mock.calls.filter(([url, init]) => url === '/api/ext/biz/work' && init?.method === 'POST').length).toBe(1);
});

test('requests that could not be delivered for lack of a bot are announced, and a failed read is reported', async () => {
  await setup({ work: status({ skipped: [{ id: 'x', department: 'd9', reason: 'department_not_mapped' }] }) });
  await flush();
  expect(screen.getAllByRole('status').some(node => node.textContent.includes(t('biz.workSkipped', { count: 1 })))).toBe(true);
  cleanup();
  route('GET', '/api/ext/biz/work', { error: 'unavailable' }, 503);
  route('GET', '/api/ext/biz/context?department=', context());
  const { Work } = await import('../screens/Work');
  render(<Work />);
  await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.workError'));
});

test('a person with no department gets the notice instead of a department selector', async () => {
  route('GET', '/api/ext/biz/work', { error: 'department_not_allowed' });
  route('GET', '/api/ext/biz/context?department=', { error: 'department_not_allowed' });
  const { Work } = await import('../screens/Work');
  render(<Work />);
  await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.noDepartments'));
  expect(screen.queryByLabelText(t('biz.department'))).toBeNull();
});

test.each([[{ error: 'department_not_allowed' }, 200], [{ error: 'tool_denied' }, 200], [{}, 403]])('a refused department clears the context, list and cache and reloads only the authorized departments (%j, %i)', async (body, status) => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  sessionStorage.setItem('biz.cache.context:d1', JSON.stringify(context('d1')));
  expect(screen.getByText('Solicitud a')).toBeTruthy();
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  // d2 is no longer the person's; they keep only Producto.
  route('GET', '/api/ext/biz/context?department=d2', body, status);
  route('GET', '/api/ext/biz/context?department=', { ...context(), departments: [product] });
  fireEvent.change(within(form).getByLabelText(t('biz.department')), { target: { value: 'd2' } });
  await flush(); await flush();
  expect(screen.queryByText('Solicitud a')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ventas' })).toBeNull();
  const options = within(within(screen.getByRole('region', { name: t('biz.workNew') })).getByLabelText(t('biz.department'))).getAllByRole('option').map(o => o.textContent);
  expect(options).toEqual([t('biz.selectDepartment'), 'Producto']);
  expect(within(screen.getByRole('region', { name: t('biz.workNew') })).getByLabelText(t('biz.department')).value).toBe('');
  expect(Object.keys(sessionStorage).filter(k => k.startsWith('biz.cache.context'))).toEqual([]);
});

test.each([[{ error: 'tool_denied' }, 200], [{ error: 'acceso_denegado' }, 200], [{ error: 'x' }, 403]])('a refusal on opening a request drops the listed requests and re-reads the authorized departments (%j, %i)', async (body, status) => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  expect(screen.getByText('Solicitud a')).toBeTruthy();
  route('GET', '/api/ext/biz/request?id=a', body, status);
  route('GET', '/api/ext/biz/context?department=', { ...context(), departments: [product] });
  fakeFetch.mockClear();
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  await flush(); await flush();
  expect(screen.queryByText('Solicitud a')).toBeNull();
  expect(screen.queryByText(t('biz.reqDetailError'))).toBeNull();
  const urls = fakeFetch.mock.calls.map(([url]) => url);
  expect(urls).toContain('/api/ext/biz/work');
  expect(urls).toContain('/api/ext/biz/context?department=');
  expect(screen.queryByRole('button', { name: 'Ventas' })).toBeNull();
});

test.each([[{ error: 'tool_denied' }, 200], [{ error: 'x' }, 403]])('a refusal on the requests list read drops the screen and re-reads the authorized departments (%j, %i)', async (body, status) => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  expect(screen.getByText('Solicitud a')).toBeTruthy();
  route('GET', listUrl(''), body, status);
  route('GET', '/api/ext/biz/context?department=', { ...context(), departments: [product] });
  fakeFetch.mockClear();
  fireEvent.click(within(screen.getByRole('region', { name: t('biz.reqTitle') })).getByRole('button', { name: t('biz.reqAll') }));
  await flush(); await flush();
  expect(screen.queryByText('Solicitud a')).toBeNull();
  expect(screen.queryByText(t('biz.reqError'))).toBeNull();
  const urls = fakeFetch.mock.calls.map(([url]) => url);
  expect(urls).toContain('/api/ext/biz/work');
  expect(urls).toContain('/api/ext/biz/context?department=');
  expect(screen.queryByRole('button', { name: 'Ventas' })).toBeNull();
});

test.each([[{ error: 'tool_denied' }, 200], [{ error: 'x' }, 403]])('a refusal on the objective read drops the listed requests and re-reads the authorized departments (%j, %i)', async (body, status) => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  route('GET', '/api/ext/biz/context?department=d1', context('d1', [objective]));
  const form = screen.getByRole('region', { name: t('biz.workNew') });
  fireEvent.change(within(form).getByLabelText(t('biz.department')), { target: { value: 'd1' } });
  await flush();
  expect(screen.getByText('Solicitud a')).toBeTruthy();
  route('GET', '/api/ext/biz/objective?id=o1&department=d1', body, status);
  route('GET', '/api/ext/biz/context?department=', { ...context(), departments: [product] });
  fakeFetch.mockClear();
  fireEvent.change(within(form).getByLabelText(t('biz.workObjective')), { target: { value: 'o1' } });
  await flush(); await flush();
  expect(screen.queryByText('Solicitud a')).toBeNull();
  const urls = fakeFetch.mock.calls.map(([url]) => url);
  expect(urls).toContain('/api/ext/biz/work');
  expect(urls).toContain('/api/ext/biz/context?department=');
  expect(screen.queryByRole('button', { name: 'Ventas' })).toBeNull();
});

test('a work read that resolves after a context refusal does not clear the no-department notice', async () => {
  let release;
  route('GET', '/api/ext/biz/context?department=', { error: 'department_not_allowed' });
  fakeFetch.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(new Response(JSON.stringify(status()), { status: 200, headers: { 'Content-Type': 'application/json' } })); }));
  const { Work } = await import('../screens/Work');
  render(<Work />);
  await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.noDepartments'));
  release();
  await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.noDepartments'));
  expect(screen.queryByText(t('biz.loading'))).toBeNull();
});

test('a listing that stays refused after the context reloads the same department recovers once, then shows a stable error without querying again', async () => {
  route('GET', '/api/ext/biz/work', status());
  route('GET', '/api/ext/biz/context?department=', context('d1'));
  route('GET', listUrl('d1'), { error: 'tool_denied' });
  const { Work } = await import('../screens/Work');
  render(<Work />);
  await flush(); await flush(); await flush(); await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.departmentNotAllowed'));
  expect(screen.queryByRole('region', { name: t('biz.reqTitle') })).toBeNull();
  expect(fakeFetch.mock.calls.filter(([url]) => url === listUrl('d1')).length).toBe(2);
  const before = fakeFetch.mock.calls.length;
  await flush(); await flush();
  expect(fakeFetch.mock.calls.length).toBe(before);
});

test('a recovery that lists again does not reset the guard: a second refusal for the same department shows a stable error and queries nothing more', async () => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  route('GET', '/api/ext/biz/request?id=a', { error: 'acceso_denegado' });
  // First refusal: one automatic recovery, the same department lists again.
  fakeFetch.mockClear();
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  await flush(); await flush(); await flush();
  expect(screen.getByText('Solicitud a')).toBeTruthy();
  const urls = fakeFetch.mock.calls.map(([url]) => url);
  expect(urls).toContain('/api/ext/biz/work');
  expect(urls).toContain('/api/ext/biz/context?department=');
  expect(urls.filter(url => url === listUrl('d1')).length).toBe(1);
  // Second refusal for d1: stable notice, nothing is reloaded.
  fakeFetch.mockClear();
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  await flush(); await flush(); await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.departmentNotAllowed'));
  expect(screen.queryByText('Solicitud a')).toBeNull();
  expect(fakeFetch.mock.calls.map(([url]) => url)).toEqual(['/api/ext/biz/request?id=a']);
  const before = fakeFetch.mock.calls.length;
  await flush(); await flush();
  expect(fakeFetch.mock.calls.length).toBe(before);
});

test('a department whose detail read is refused over and over recovers exactly once, then stays on the notice', async () => {
  await setup({ list: { requests: [request('a', 'd1', 'in_progress')], truncated: false } });
  await flush();
  route('GET', '/api/ext/biz/request?id=a', { error: 'tool_denied' });
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  for (let i = 0; i < 4; i++) await flush();
  fireEvent.click(screen.getByRole('button', { name: /Solicitud a/ }));
  for (let i = 0; i < 6; i++) await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.departmentNotAllowed'));
  const calls = fakeFetch.mock.calls.map(([url]) => url);
  expect(calls.filter(url => url === '/api/ext/biz/request?id=a').length).toBe(2);
  expect(calls.filter(url => url === '/api/ext/biz/work').length).toBe(2);
  const before = fakeFetch.mock.calls.length;
  for (let i = 0; i < 4; i++) await flush();
  expect(fakeFetch.mock.calls.length).toBe(before);
});
