import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { fakeFetch, route } from './fake-fetch.mjs';
import { translate as t } from './panel-sdk';

const flush = () => act(async () => {});
const departments = [{ id: 'd1', name: 'Ventas' }, { id: 'd2', name: 'Soporte' }];
const snapshot = { departments, department: 'd1', capabilities: {}, warnings: [], truncated: false, kpis: [], objectives: [], requests: [] };
const note = (extra = {}) => ({ id: 'n1', type: 'decision', title: 'Descuentos', text: 'Más del 15% lo aprueba Dirección.', why: 'margen', department: 'Ventas', createdAt: '2026-12-02T10:00:00Z', author: 'laura@example.invalid', byAgent: false, ...extra });
const notes = (list = [note()], extra = {}) => ({ department: 'Ventas', notes: list, documents: [], documentsUnavailable: false, more: false, ...extra });
const MEMBER = { capabilities: ['app:panel', 'action:biz:share-context'], admin: false, departments: [{ id: 'd1', name: 'Ventas', role: { id: 'miembro' } }, { id: 'd2', name: 'Soporte', role: { id: 'lectura' } }] };
const READER = { capabilities: ['app:panel'], admin: false, departments: [{ id: 'd1', name: 'Ventas', role: { id: 'lectura' } }] };
const baseUrl = '/api/ext/biz/notes?department=d1';

beforeEach(() => vi.resetModules());

async function open(_unused, list = notes()) {
  const { Context } = await import('../screens/Context');
  route('GET', '/api/ext/biz/context?department=', snapshot);
  route('GET', baseUrl, list);
  route('GET', '/api/panel-access', undefined, 204);
  render(<Context />);
  await flush();
}

test('lists the notes with type, text, author, origin and scope, and the rule of where each thing lives', async () => {
  await open(null, notes([
    note(),
    note({ id: 'n2', type: 'aprendizaje', title: 'Recordatorios', text: 'Duplican la asistencia.', why: undefined, byAgent: true, request: 's9' }),
    note({ id: 'n3', type: 'contexto', title: 'Cliente ideal', text: 'Entre 20 y 200 empleados.', why: undefined, department: null, author: undefined }),
  ]));
  expect(screen.getByRole('heading', { name: t('biz.context.titleDepartment', { department: 'Ventas' }) })).toBeTruthy();
  expect(screen.getByText('Más del 15% lo aprueba Dirección.')).toBeTruthy();
  expect(screen.getByText(/Por qué: margen · laura@example.invalid · Ventas/)).toBeTruthy();
  expect(screen.getByText(/Agente en nombre de laura@example.invalid · de la Solicitud s9 · Ventas/)).toBeTruthy();
  expect(screen.getByText(/Autor desconocido · Organización/)).toBeTruthy();
  expect(screen.getByText(t('biz.context.types.aprendizaje'), { selector: '.pill' })).toBeTruthy();
  expect(screen.getByText(new RegExp(t('biz.context.whereWikiText')))).toBeTruthy();
});

test('searching and filtering ask the extension for notes by meaning and by type', async () => {
  await open(null);
  route('GET', `${baseUrl}&q=precios&type=aprendizaje`, notes([note({ id: 'n9', type: 'aprendizaje', title: 'Resultado', text: 'Hallazgo' })], { documents: [{ id: 'doc', title: 'Guía', file: 'guia.pdf', department: 'Ventas', excerpt: 'Objeciones' }] }));
  route('GET', `${baseUrl}&type=aprendizaje`, notes([]));
  fireEvent.change(screen.getByLabelText(t('biz.context.type')), { target: { value: 'aprendizaje' } });
  await flush();
  fireEvent.change(screen.getByLabelText(t('biz.context.search')), { target: { value: 'precios' } });
  await waitFor(() => expect(screen.getByText('Hallazgo')).toBeTruthy(), { timeout: 2000 });
  expect(screen.getByText('Guía')).toBeTruthy();
  expect(screen.getByText('Objeciones')).toBeTruthy();
});

test('shows an empty state, and a retryable error when the notes cannot be read', async () => {
  await open(null, notes([]));
  expect(screen.getByText(t('biz.context.empty'))).toBeTruthy();
  cleanup();
  vi.resetModules();
  const { Context } = await import('../screens/Context');
  route('GET', baseUrl, { error: 'remote_unavailable' });
  render(<Context />);
  await flush();
  expect(screen.getByRole('alert').textContent).toContain(t('biz.context.error'));
});

test('a read-only person sees the notes but not the share button', async () => {
  route('GET', '/api/panel-access', { capabilities: READER.capabilities, departments: READER.departments, admin: false });
  const { Context } = await import('../screens/Context');
  route('GET', '/api/ext/biz/context?department=', { ...snapshot, departments: [{ ...departments[0], write: false }] });
  route('GET', baseUrl, notes());
  render(<Context />);
  await flush();
  expect(screen.getByText('Descuentos')).toBeTruthy();
  expect(screen.queryByRole('button', { name: t('biz.context.share') })).toBeNull();
});

test('sharing offers only departments where the person is Member or Lead, prefills the proposal and sends the note', async () => {
  route('GET', '/api/panel-access', { capabilities: MEMBER.capabilities, departments: MEMBER.departments, admin: false });
  const { Context } = await import('../screens/Context');
  route('GET', '/api/ext/biz/context?department=', { ...snapshot, departments: [{ ...departments[0], write: true }, { ...departments[1], write: false }] });
  route('GET', baseUrl, notes());
  render(<Context />);
  await flush();
  route('GET', '/api/ext/biz/wiki', { pages: ['ventas/webinar.md'] });
  fireEvent.click(screen.getByRole('button', { name: t('biz.context.share') }));
  await flush();
  const dialog = screen.getByRole('dialog');
  expect([...dialog.querySelectorAll('select')[1].options].map(o => o.textContent)).toEqual(['Ventas']);
  route('GET', '/api/ext/biz/wiki/page?path=ventas%2Fwebinar.md', { path: 'ventas/webinar.md', title: 'Aprendizajes del webinar', text: 'Los recordatorios duplican la asistencia.' });
  fireEvent.change(dialog.querySelectorAll('select')[0], { target: { value: 'ventas/webinar.md' } });
  await flush();
  expect(screen.getByDisplayValue('Los recordatorios duplican la asistencia.')).toBeTruthy();
  expect(screen.getByText(t('biz.context.noteHint'))).toBeTruthy();
  route('POST', '/api/ext/biz/context/share', { id: 'new1', type: 'aprendizaje' });
  route('GET', baseUrl, notes());
  fireEvent.click(screen.getByRole('button', { name: t('biz.context.shareWith', { department: 'Ventas' }) }));
  await flush();
  const sent = fakeFetch.mock.calls.find(([url]) => url === '/api/ext/biz/context/share');
  expect(JSON.parse(sent[1].body)).toEqual({ path: 'ventas/webinar.md', department: 'd1', type: 'aprendizaje', title: 'Aprendizajes del webinar', text: 'Los recordatorios duplican la asistencia.', why: '' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText(t('biz.context.shared', { department: 'Ventas' }))).toBeTruthy();
});

async function shareWith(response, props) {
  route('GET', '/api/panel-access', { capabilities: MEMBER.capabilities, departments: MEMBER.departments, admin: false });
  const { Context } = await import('../screens/Context');
  route('GET', '/api/ext/biz/context?department=', snapshot);
  route('GET', baseUrl, notes());
  render(<Context {...props} />);
  await flush();
  route('GET', '/api/ext/biz/wiki', { pages: ['a.md'] });
  fireEvent.click(screen.getByRole('button', { name: t('biz.context.share') }));
  await flush();
  route('GET', '/api/ext/biz/wiki/page?path=a.md', { path: 'a.md', title: 'A', text: 'Texto' });
  fireEvent.change(screen.getByRole('dialog').querySelectorAll('select')[0], { target: { value: 'a.md' } });
  await flush();
  route('POST', '/api/ext/biz/context/share', response);
  fireEvent.click(screen.getByRole('button', { name: t('biz.context.shareWith', { department: 'Ventas' }) }));
  await flush();
}
const posts = () => fakeFetch.mock.calls.filter(([url]) => url === '/api/ext/biz/context/share').length;

test.each([
  [{ error: 'refused', code: 'acceso_denegado' }, 'biz.context.refusals.acceso_denegado'],
  [{ error: 'refused', code: 'datos_personales' }, 'biz.context.refusals.datos_personales'],
  [{ error: 'refused', code: 'ya_rechazada' }, 'biz.context.refusals.ya_rechazada'],
  [{ error: 'secret_detected' }, 'biz.context.errors.secret_detected'],
  [{ error: 'department_not_allowed' }, 'biz.context.errors.department_not_allowed'],
])('a refusal is shown in the dialog and nothing is resent: %j', async (response, key) => {
  await shareWith(response);
  expect(screen.getByRole('alert').textContent).toContain(t(key));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(posts()).toBe(1);
});

test('an uncertain answer is never retried: the form is locked and the person is told to check the list', async () => {
  await shareWith({ error: 'uncertain' });
  expect(screen.getByRole('status').textContent).toContain(t('biz.context.uncertain'));
  const submit = screen.getByRole('button', { name: t('biz.context.shareWith', { department: 'Ventas' }) });
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  await flush();
  expect(posts()).toBe(1);
});

test('a decision cannot be sent without its reason', async () => {
  route('GET', '/api/panel-access', undefined, 204);
  const { Context } = await import('../screens/Context');
  route('GET', '/api/ext/biz/context?department=', snapshot);
  route('GET', baseUrl, notes());
  route('GET', '/api/ext/biz/wiki', { pages: ['a.md'] });
  render(<Context />);
  await flush();
  fireEvent.click(screen.getByRole('button', { name: t('biz.context.share') }));
  await flush();
  route('GET', '/api/ext/biz/wiki/page?path=a.md', { path: 'a.md', title: 'A', text: 'Texto' });
  fireEvent.change(screen.getByRole('dialog').querySelectorAll('select')[0], { target: { value: 'a.md' } });
  await flush();
  const submit = () => screen.getByRole('button', { name: t('biz.context.shareWith', { department: 'Ventas' }) });
  expect(submit().disabled).toBe(false);
  fireEvent.change(screen.getByRole('dialog').querySelectorAll('select')[2], { target: { value: 'decision' } });
  expect(screen.getByLabelText(t('biz.context.whyLabel'))).toBeTruthy();
  expect(submit().disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(t('biz.context.whyLabel')), { target: { value: 'margen' } });
  expect(submit().disabled).toBe(false);
});

const BIZ = 'https://biz.example.invalid/';
const DECIDE = 'https://biz.example.invalid/contexto?pestana=propuestas';
const shown = iso => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const proposalsUrl = page => `/api/ext/biz/context/proposals?page=${page}`;
const proposal = (extra = {}) => ({ id: 'p1', action: 'crear', title: 'Horario de feriados', department: 'Ventas', state: 'pendiente', bot: 'Ventas bot', createdAt: '2026-12-20T12:00:00Z', expiresAt: '2027-01-03T12:00:00Z', ...extra });
async function openProposals(first) {
  route('GET', proposalsUrl(1), first);
  route('GET', '/api/ext/biz/context?department=', snapshot);
  route('GET', baseUrl, notes());
  route('GET', '/api/panel-access', undefined, 204);
  const { Context } = await import('../screens/Context');
  render(<Context bizUrl={BIZ} ownProposals />);
  await flush();
  return screen.getByRole('region', { name: t('biz.proposals.title') });
}

test('a note that needs approval is said to be waiting, never shared, with the way to where it is decided', async () => {
  await shareWith({ pending: true, id: 'p1', expiresAt: '2027-01-04T12:00:00Z' }, { bizUrl: BIZ });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(t('biz.context.shared', { department: 'Ventas' }))).toBeNull();
  const notice = screen.getByRole('status');
  expect(notice.textContent).toContain(t('biz.context.waiting', { department: 'Ventas' }));
  expect(notice.textContent).toContain(t('biz.context.waitingUntil', { date: shown('2027-01-04T12:00:00Z') }));
  expect(screen.getByRole('link', { name: t('biz.proposals.open') }).getAttribute('href')).toBe(DECIDE);
  expect(posts()).toBe(1);
});

test('the person sees what waits, what was approved and what was rejected and why, and can only decide in Fyso Business', async () => {
  const region = await openProposals({ page: 1, more: false, proposals: [
    proposal(),
    proposal({ id: 'p2', action: 'reemplazar', title: 'Descuentos', state: 'rechazada', department: null, bot: undefined, reason: 'Ya está en el manual' }),
    proposal({ id: 'p3', title: 'Garantía', state: 'aprobada' }),
    proposal({ id: 'p4', action: 'archivar', title: '', state: 'vencida' }),
  ] });
  const [waiting, rejected, approved, expired] = [...region.querySelectorAll('li')].map(row => row.textContent);
  for (const part of [t('biz.proposals.states.pendiente'), 'Horario de feriados', 'Ventas', 'bot Ventas bot', t('biz.proposals.expires', { date: shown('2027-01-03T12:00:00Z') })]) expect(waiting).toContain(part);
  for (const part of [t('biz.proposals.states.rechazada'), 'Motivo: Ya está en el manual', t('biz.context.organization'), t('biz.proposals.actions.reemplazar')]) expect(rejected).toContain(part);
  expect(rejected).not.toContain('vence');
  expect(approved).toContain(t('biz.proposals.states.aprobada'));
  for (const part of [t('biz.proposals.states.vencida'), t('biz.proposals.untitled'), t('biz.proposals.expired', { date: shown('2027-01-03T12:00:00Z') })]) expect(expired).toContain(part);
  expect(region.querySelectorAll('button').length).toBe(0);
  expect(region.querySelector('a').getAttribute('href')).toBe(DECIDE);
});

test('more proposals load on request, and one already listed is not repeated', async () => {
  const region = await openProposals({ page: 1, more: true, proposals: [proposal(), proposal({ id: 'p2', title: 'Segunda' })] });
  route('GET', proposalsUrl(2), { page: 2, more: false, proposals: [proposal({ id: 'p2', title: 'Segunda' }), proposal({ id: 'p3', title: 'Tercera' })] });
  fireEvent.click(screen.getByRole('button', { name: t('biz.proposals.more') }));
  await flush();
  expect([...region.querySelectorAll('li strong')].map(node => node.textContent)).toEqual(['Horario de feriados', 'Segunda', 'Tercera']);
  expect(screen.queryByRole('button', { name: t('biz.proposals.more') })).toBeNull();
});

test.each(['environment_of_another', 'reauthorize_required', 'proposals_not_supported'])('without proposals to read, the person is told why and the notes still show: %s', async error => {
  const region = await openProposals({ error });
  expect(region.textContent).toContain(t(`biz.proposals.errors.${error}`));
  expect(screen.getByText('Descuentos')).toBeTruthy();
});

test('a failed read can be tried again', async () => {
  const region = await openProposals({ error: 'operation_failed' });
  expect(region.querySelector('[role=alert]').textContent).toContain(t('biz.proposals.errors.failed'));
  route('GET', proposalsUrl(1), { page: 1, more: false, proposals: [] });
  fireEvent.click(screen.getByRole('button', { name: t('common.retry') }));
  await flush();
  expect(region.textContent).toContain(t('biz.proposals.empty'));
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each(['environment_of_another', 'reauthorize_required'])('a share refused for whose connection this is (%s) says so', async code => {
  await shareWith({ error: code }, { ownProposals: true });
  expect(screen.getByRole('dialog').textContent).toContain(t('biz.context.shareIntroOwn'));
  expect(screen.getByRole('alert').textContent).toContain(t(`biz.context.errors.${code}`));
});
