import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { fakeFetch, route } from './fake-fetch.mjs';
import { Collaboration } from '../colaboracion/Collaboration';
import { named, statusOf } from '../colaboracion/model';
import es from '../colaboracion/locales/es.json';
import en from '../colaboracion/locales/en.json';

const URL = '/api/ext/biz/colaboracion', text = es.colab;
const people = [{ id: 'ana', nombre: 'Ana', conectada: true, bot: true }, { id: 'bruno', nombre: 'Bruno Díaz', conectada: true, bot: true }, { id: 'carla', nombre: 'Carla', conectada: false, bot: false }];
const LINKED = '11111111-1111-4111-8111-111111111111', GONE = '22222222-2222-4222-8222-222222222222', PAGE = '#/extensions/biz/colaboracion';
let seq = 0, sources, focused, counted;
const event = (tipo, de, more = {}) => ({ seq: ++seq, id: `e${seq}`, de, tipo, texto: `${tipo} ${seq}`, resumen: null, bot: null, para: null, estado: null, responde_a: null, decision: false, en: '2026-01-01T00:00:00Z', ...more });
const thread = (id, eventos, more = {}) => ({ id, titulo: `Hilo ${id}`, sala: true, responsable: 'ana', cerrado: false, personas: ['ana', 'bruno'], version: eventos.length, ultimo: eventos.length, actualizado: '2026-01-01T00:00:00Z', eventos, leido: eventos.length, silenciado: false, nuevos: 0, ...more });
const page = (hilos = [], more = {}) => ({ yo: { id: 'ana', nombre: 'Ana' }, personas: people, bots: [{ id: 'b1', nombre: 'Bot de Ana' }], usados: {}, conversaciones: [], unidos: {}, pedidos: {}, hilos, borradores: [], respuestas: [], preparadas: [], ...more });
/** As the gateway does: every thread is listed without its text, and the one asked for comes whole. */
const serve = value => {
  const listed = value.hilos?.map(hilo => ({ ...hilo, eventos: hilo.eventos.map(e => ({ ...e, texto: '', resumen: null })) }));
  route('GET', URL, listed ? { ...value, abierto: null, hilos: listed } : value);
  for (const id of ['t1', 't2', 'sent', LINKED, GONE]) route('GET', `${URL}?hilo=${id}`, listed ? { ...value, abierto: id, hilos: listed.map((hilo, i) => hilo.id === id ? value.hilos[i] : hilo) } : value);
};
const open = async id => { fireEvent.click(await screen.findByText(`Hilo ${id}`)); await screen.findByRole('heading', { name: `Hilo ${id}` }); };
const posts = () => fakeFetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
/** Something changed: every open stream says so. */
const nudge = () => act(async () => { for (const source of sources) source.listeners.cambio?.(); });
const press = name => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** As a person types: the caret ends after the text. */
const write = value => { const box = screen.getByRole('combobox', { name: text.message }); fireEvent.change(box, { target: { value, selectionStart: value.length } }); };

beforeEach(() => {
  seq = 0; sources = []; focused = true; counted = 0; history.replaceState(null, '', '/');
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  route('POST', URL, { ok: true });
  route('GET', '/api/panel-access', undefined, 204);
  vi.stubGlobal('EventSource', class { constructor(url) { this.url = url; this.listeners = {}; this.readyState = 1; sources.push(this); } addEventListener(name, listen) { this.listeners[name] = listen; } close() { this.readyState = 2; } });
});

test('drafts come first, then what waits for this person, and a thread says how much is new', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno'), event('mensaje', 'bruno')], { actualizado: '2026-02-01T00:00:00Z', leido: 0, nuevos: 2 }), thread('t2', [event('posta', 'bruno', { para: 'ana', estado: 'espera' })]), thread('t3', [event('mensaje', 'ana')], { cerrado: true })],
    { borradores: [{ id: 'd1', tipo: 'consulta', para: 'bruno', titulo: 'Precio', texto: 'q', resumen: 'r', conversacion: { bot: 'b1', task: 'k1' }, en: '' }] }));
  render(<Collaboration />);
  await screen.findByText('Precio');
  const items = [...document.querySelectorAll('.co-item')].map(item => item.textContent);
  expect(items.map(item => /Precio|Hilo t\d/.exec(item)[0])).toEqual(['Precio', 'Hilo t2', 'Hilo t1', 'Hilo t3']);
  expect(items[1]).toContain(text.status.mine_posta); expect(items[2]).toContain('2 nuevos'); expect(items[1]).not.toContain('nuevo'); expect(items[3]).toContain(text.status.closed);
  await open('t1');
  expect(document.activeElement.textContent).toBe('Hilo t1');
});

test('a thread is marked as read once while the person looks at it, and the menu counts again', async () => {
  const count = () => { counted++; };
  window.addEventListener('fyso-extension-badges-refresh', count);
  const first = event('mensaje', 'bruno'), unread = thread('t1', [first], { leido: 0, nuevos: 1 });
  serve(page([unread]));
  render(<Collaboration />);
  await screen.findByText('1 nuevo');
  expect(posts()).toEqual([]);
  // Biz takes a while to say it was read: the same message is not written again.
  await open('t1');
  await waitFor(() => expect(counted).toBe(1));
  await nudge(); await nudge();
  expect(posts()).toEqual([{ accion: 'leer', hilo: 't1', hasta: first.seq }]);
  const second = event('mensaje', 'bruno');
  serve(page([thread('t1', [first, second], { leido: first.seq, nuevos: 1 })]));
  await nudge();
  await waitFor(() => expect(posts()).toHaveLength(2));
  expect(posts()[1]).toEqual({ accion: 'leer', hilo: 't1', hasta: second.seq });
  serve(page([thread('t1', [first, second])]));
  await nudge();
  press(text.back);
  expect((await screen.findByText('Hilo t1')).textContent).toBe('Hilo t1');
  expect(posts()).toHaveLength(2);
  window.removeEventListener('fyso-extension-badges-refresh', count);
});

test('a mark that fails for a moment is written again, and a refused one is not', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    serve(page([thread('t1', [event('mensaje', 'bruno')], { leido: 0, nuevos: 1 })]));
    route('POST', URL, { error: 'unavailable' });
    render(<Collaboration />);
    await open('t1');
    await waitFor(() => expect(posts()).toHaveLength(1));
    route('POST', URL, { error: 'not_found' });
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(posts()).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(20000));
    expect(posts()).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

test('nothing is marked as read while the window has no focus or does not show, and it is when the person comes back', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno')], { leido: 0, nuevos: 1 })]));
  focused = false;
  const shows = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  render(<Collaboration />);
  await open('t1');
  const pass = () => new Promise(resolve => setTimeout(resolve, 1100));
  await nudge(); await pass();
  expect(posts()).toEqual([]);
  shows.mockReturnValue('hidden'); focused = true;
  await pass();
  expect(posts()).toEqual([]);
  shows.mockReturnValue('visible');
  await waitFor(() => expect(posts()).toHaveLength(1), { timeout: 3000 });
  shows.mockRestore();
});

test('a read-only project is read without a word about the mark, and an older Biz is never asked for it', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno', { texto: 'hola' })], { leido: 0, nuevos: 1 })]));
  route('POST', URL, { error: 'project_frozen' });
  render(<Collaboration />);
  await open('t1');
  await waitFor(() => expect(posts()).toHaveLength(1));
  await nudge(); await nudge();
  expect(posts()).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBe(null); expect(screen.getByText('hola')).toBeTruthy();
  cleanup(); sessionStorage.clear(); fakeFetch.mockClear();
  serve(page([thread('t2', [event('mensaje', 'bruno')], { leido: undefined, silenciado: undefined })]));
  render(<Collaboration />);
  await open('t2');
  expect(screen.queryByRole('button', { name: text.mute.on })).toBe(null);
  expect(posts()).toEqual([]);
});

test('a room is muted and unmuted, and says so in words; a consultation has no such control', async () => {
  const eventos = [event('mensaje', 'bruno')], quiet = thread('t1', eventos, { silenciado: true, leido: 0, nuevos: 3 });
  focused = false;
  serve(page([thread('t1', eventos), thread('t2', eventos, { sala: false })]));
  render(<Collaboration />);
  await open('t2');
  expect(screen.queryByRole('button', { name: text.mute.on })).toBe(null);
  press(text.back);
  await open('t1');
  const control = screen.getByRole('button', { name: text.mute.on });
  expect(screen.queryByText(text.mute.state)).toBe(null);
  control.focus();
  serve(page([quiet]));
  press(text.mute.on);
  expect(await screen.findByText(text.mute.state)).toBeTruthy(); expect(screen.getByText(text.mute.note)).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: text.mute.off }));
  await waitFor(() => expect(control.getAttribute('aria-disabled')).toBe(null));
  press(text.mute.off);
  await waitFor(() => expect(posts()).toEqual([{ accion: 'silenciar', hilo: 't1', si: true }, { accion: 'silenciar', hilo: 't1', si: false }]));
  press(text.back);
  const item = (await screen.findByText('Hilo t1')).closest('button');
  expect(item.textContent).toContain(text.mute.state); expect(item.textContent).toContain('3 nuevos');
});

test('a link opens its thread on load and later, works twice, and one that is gone opens the list', async () => {
  const go = hash => act(async () => { history.replaceState(null, '', hash); window.dispatchEvent(new Event('hashchange')); });
  serve(page([thread(LINKED, [event('mensaje', 'bruno')]), thread('t1', [event('mensaje', 'bruno')])]));
  history.replaceState(null, '', `${PAGE}?hilo=${LINKED}`);
  render(<Collaboration />);
  await screen.findByRole('heading', { name: `Hilo ${LINKED}` });
  expect(location.hash).toBe(PAGE);
  press(text.back);
  await open('t1');
  await go(`${PAGE}?hilo=${LINKED}`);
  await screen.findByRole('heading', { name: `Hilo ${LINKED}` });
  await go(`${PAGE}?hilo=${GONE}`);
  await screen.findByRole('heading', { name: text.title });
  await open('t1');
  // Another page's address, or an id that is not one, moves nothing.
  for (const hash of [`#/agents/b1?hilo=${LINKED}`, `${PAGE}?hilo=../x`, PAGE]) await go(hash);
  expect(screen.getByRole('heading', { name: 'Hilo t1' })).toBeTruthy();
});

test('a draft finds its person, is edited and sent as a consultation', async () => {
  serve(page([], { borradores: [{ id: 'd1', tipo: 'consulta', para: 'bruno diaz', titulo: 'Precio', texto: '¿A o B?', resumen: 'Dos opciones', conversacion: { bot: 'b1', task: 'k1' }, en: '' }] }));
  render(<Collaboration />);
  fireEvent.click(await screen.findByText('Precio'));
  expect(screen.getByLabelText(text.form.to).value).toBe('bruno');
  expect(within(screen.getByLabelText(text.form.to)).getByText('Carla (todavía no se conectó)')).toBeTruthy();
  type(text.form.summary, 'Dos opciones, corregido');
  vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('sent');
  fireEvent.submit(document.querySelector('form'));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]).toMatchObject({ accion: 'hilo', tipo: 'consulta', para: ['bruno'], titulo: 'Precio', texto: '¿A o B?', resumen: 'Dos opciones, corregido', borrador: 'd1' });
});

test('a draft for somebody unknown asks for the person, and can be discarded', async () => {
  serve(page([], { borradores: [{ id: 'd1', tipo: 'posta', para: 'Zoe', titulo: 'Precio', texto: 'a', resumen: 'b', conversacion: null, en: '' }] }));
  render(<Collaboration />);
  fireEvent.click(await screen.findByText('Precio'));
  expect(screen.getByText(/«Zoe»/)).toBeTruthy();
  fireEvent.submit(document.querySelector('form'));
  expect((await screen.findByRole('alert')).textContent).toBe(text.errors.persona_desconocida);
  expect(posts()).toEqual([]);
  press(text.draft.discard);
  await screen.findByRole('heading', { name: text.title });
  expect(posts()).toEqual([{ accion: 'descartar', borrador: 'd1' }]);
});

test('a room a bot prepared comes with its people, and asks for the one it does not know', async () => {
  serve(page([], { borradores: [{ id: 'd1', tipo: 'sala', para: 'Bruno, Zoe y Carla', titulo: 'Lanzamiento', texto: '¿Cuándo salimos?', resumen: '', conversacion: { bot: 'b1', task: 'k1' }, en: '' }] }));
  render(<Collaboration />);
  expect((await screen.findByText('Lanzamiento')).closest('button').textContent).toContain('una sala con Bruno, Zoe y Carla');
  fireEvent.click(screen.getByText('Lanzamiento'));
  expect(screen.getByLabelText('Bruno Díaz').checked).toBe(true); expect(screen.getByLabelText(/^Carla/).checked).toBe(true);
  expect(screen.getByText(/«Zoe»/)).toBeTruthy();
  vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('sent');
  fireEvent.submit(document.querySelector('form'));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]).toEqual({ accion: 'hilo', tipo: 'sala', para: ['bruno', 'carla'], titulo: 'Lanzamiento', texto: '¿Cuándo salimos?', id: 'sent', borrador: 'd1', conversacion: { bot: 'b1', task: 'k1' } });
});

test('a retry of the same text keeps its id, and other text is another message', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno')])]));
  render(<Collaboration />);
  await open('t1');
  route('POST', URL, { error: 'unavailable' });
  type(text.message, 'hola'); press(text.write);
  expect((await screen.findByRole('alert')).textContent).toBe(text.errors.unavailable);
  expect(screen.getByLabelText(text.message).value).toBe('hola');
  press(text.write); await waitFor(() => expect(posts()).toHaveLength(2));
  await waitFor(() => expect(screen.getByRole('button', { name: text.write }).getAttribute('aria-disabled')).toBe(null));
  route('POST', URL, { ok: true });
  type(text.message, 'chau'); press(text.write);
  await waitFor(() => expect(screen.getByLabelText(text.message).value).toBe(''));
  const ids = posts().map(post => post.id);
  expect(ids[0]).toBe(ids[1]); expect(ids[2]).not.toBe(ids[1]);
});

test('what is typed and the focus survive new messages and a reload of the page', async () => {
  const first = event('mensaje', 'bruno');
  serve(page([thread('t1', [first])]));
  const view = render(<Collaboration />);
  await open('t1');
  const field = screen.getByLabelText(text.message);
  field.focus(); type(text.message, 'a medio escribir');
  serve(page([thread('t1', [first, event('mensaje', 'bruno', { texto: 'recién llegado' })])]));
  await nudge();
  await screen.findByText('recién llegado');
  expect(screen.getByLabelText(text.message)).toBe(field);
  expect(document.activeElement).toBe(field);
  view.unmount(); render(<Collaboration />);
  expect((await screen.findByLabelText(text.message)).value).toBe('a medio escribir');
});

test('a message whose answer was lost keeps its id after a reload, and what is typed while it is sent stays', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno')])]));
  const view = render(<Collaboration />);
  await open('t1');
  route('POST', URL, { error: 'unavailable' });
  type(text.message, 'hola'); press(text.write);
  await screen.findByRole('alert');
  view.unmount(); render(<Collaboration />);
  await screen.findByLabelText(text.message);
  let answer; const waiting = new Promise(resolve => { answer = resolve; });
  fakeFetch.mockImplementationOnce(() => waiting);
  press(text.write);
  type(text.message, 'y otra cosa');
  await act(async () => { answer(new Response('{"ok":true}')); });
  expect(screen.getByLabelText(text.message).value).toBe('y otra cosa');
  await waitFor(() => expect(screen.getByRole('button', { name: text.write }).getAttribute('aria-disabled')).toBe(null));
  route('POST', URL, { ok: true });
  press(text.write);
  await waitFor(() => expect(screen.getByLabelText(text.message).value).toBe(''));
  const [first, again, next] = posts();
  expect(again).toEqual(first); expect(next.id).not.toBe(first.id);
});

test('another person in the same tab finds nothing of what the previous one typed', async () => {
  const mine = page([thread('t1', [event('mensaje', 'bruno')])]);
  serve(mine);
  render(<Collaboration />);
  await open('t1');
  type(text.message, 'privado de Ana');
  serve({ ...mine, yo: { id: 'bruno', nombre: 'Bruno Díaz' } });
  await nudge();
  await screen.findByRole('heading', { name: text.title });
  expect(JSON.stringify({ ...sessionStorage })).not.toContain('privado de Ana');
  await open('t1');
  expect(screen.getByLabelText(text.message).value).toBe('');
});

test('mentioning a bot sends it a request, and a decision is marked', async () => {
  const said = event('mensaje', 'bruno');
  serve(page([thread('t1', [said])]));
  render(<Collaboration />);
  await open('t1');
  write('@bru'); fireEvent.click(screen.getByLabelText(text.message)); fireEvent.mouseDown(screen.getByRole('option', { name: /@Bot de Bruno Díaz/ }));
  expect(screen.getByLabelText(text.message).value).toBe('@Bot de Bruno Díaz ');
  expect(screen.getByText(/Bruno Díaz tiene que permitirlo/)).toBeTruthy();
  press(text.mention.ask);
  expect(await screen.findByText(text.mention.empty)).toBeTruthy(); expect(posts()).toHaveLength(0);
  write('@Bot de Bruno Díaz ¿Riesgos?'); press(text.mention.ask);
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'pedido-bot', hilo: 't1', para: 'bruno', texto: '¿Riesgos?' }));
  await screen.findByLabelText(text.message);
  press(text.mark);
  await waitFor(() => expect(posts()[1]).toEqual({ accion: 'decision', evento: said.id, si: true }));
});

test('an @ lists the agents by any word of their name, from the keyboard, and only where a mention may start', async () => {
  const bots = [{ id: 'm', nombre: 'MausBot' }, { id: 'v', nombre: 'Asistente de Ventas' }];
  serve(page([thread('t1', [event('pregunta', 'bruno', { para: 'ana', estado: 'espera' })], { sala: false })], { bots }));
  render(<Collaboration />);
  await open('t1');
  const box = screen.getByRole('combobox', { name: text.answer.field }), put = value => fireEvent.change(box, { target: { value, selectionStart: value.length } });
  const names = () => screen.queryAllByRole('option').filter(o => o.closest('[role=listbox]')).map(o => o.querySelector('b').textContent);
  put('mail@ma'); expect(names()).toEqual([]);
  put('Hola @'); expect(names()).toEqual(['@MausBot', '@Asistente de Ventas', '@Bot de Bruno Díaz']);
  put('@VENT'); expect(names()).toEqual(['@Asistente de Ventas']);
  fireEvent.keyDown(box, { key: 'Escape' }); expect(names()).toEqual([]);
  put('@'); fireEvent.keyDown(box, { key: 'ArrowDown' });
  expect(box.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { selected: true, name: /Ventas/ }).id);
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(box.value).toBe('@Asistente de Ventas ');
  put('@Asistente de Ventas ¿hay stock? @MausBot'); expect(screen.getByText(new RegExp(text.mention.one))).toBeTruthy();
  put('@Asistente de Ventas ¿hay stock?'); press(text.mention.ask);
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'pedido-bot', para: 'ana', bot: 'v', texto: '¿hay stock?' }));
  await waitFor(() => expect(box.value).toBe(''));
  // Without a mention it is the answer.
  put('Sí, a ana@acme.com'); press(text.answer.send);
  await waitFor(() => expect(posts()[1]).toMatchObject({ accion: 'mensaje', texto: 'Sí, a ana@acme.com' }));
});

test('a thread is followed in a conversation the person chooses, changed and left', async () => {
  const conversaciones = [{ bot: 'v', task: 'k2', titulo: 'Precios', activa: true, en: 0 }, { bot: 'm', task: 'k1', titulo: '', activa: true, en: 0 }], bots = [{ id: 'm', nombre: 'MausBot' }, { id: 'v', nombre: 'Ventas' }];
  history.replaceState(null, '', '#/agents/m');
  serve(page([thread('t1', [event('mensaje', 'bruno')])], { bots, conversaciones }));
  render(<Collaboration />);
  await open('t1');
  press(await waitFor(() => text.conversation.follow));
  // The one beside this page comes first.
  expect(screen.getByLabelText(text.conversation.which).value).toBe('m k1');
  type(text.conversation.which, 'v '); press(text.conversation.save);
  await waitFor(() => expect(posts()).toEqual([{ accion: 'unir', hilo: 't1', bot: 'v' }]));
  expect(await screen.findByText(text.conversation.joined)).toBeTruthy();
  cleanup();
  serve(page([thread('t1', [event('mensaje', 'bruno')])], { bots, conversaciones, unidos: { t1: { bot: 'v', task: 'k2' } } }));
  render(<Collaboration />);
  expect(await screen.findByText(/Ventas · Precios/)).toBeTruthy();
  press(text.conversation.change); press(text.conversation.save);
  expect(posts()).toHaveLength(1);
  press(text.conversation.change); type(text.conversation.which, ''); press(text.conversation.save);
  await waitFor(() => expect(posts().at(-1)).toEqual({ accion: 'separar', hilo: 't1' }));
});

test('who may not open the chat in this panel is offered no conversation, and a draft still returns to its own', async () => {
  route('GET', '/api/panel-access', { capabilities: ['app:panel'] });
  const conversaciones = [{ bot: 'b1', task: 'k1', titulo: 'Precios', activa: true, en: 0 }];
  serve(page([thread('t1', [event('mensaje', 'bruno')])], { conversaciones, borradores: [{ id: 'd1', tipo: 'consulta', para: 'bruno diaz', titulo: 'Precio', texto: 'q', resumen: 'r', conversacion: { bot: 'b1', task: 'k1' }, en: '' }] }));
  render(<Collaboration />);
  await open('t1');
  expect(screen.queryByRole('button', { name: text.conversation.follow })).toBe(null);
  press(text.back); fireEvent.click(await screen.findByText('Precio'));
  expect(screen.queryByLabelText(text.conversation.answers)).toBe(null);
  press(text.send.consulta);
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'hilo', borrador: 'd1' }));
  expect(posts()[0]).not.toHaveProperty('conversacion');
});

test('a new question suggests the conversation to follow it in, and a retry elsewhere is the same message', async () => {
  serve(page([], { conversaciones: [{ bot: 'b1', task: 'k2', titulo: 'Nueva', activa: false, en: 0 }, { bot: 'b1', task: 'k1', titulo: 'Precios', activa: true, en: 0 }] }));
  render(<Collaboration />);
  await screen.findByText(text.kind.consulta); press(text.kind.consulta);
  expect(screen.getByLabelText(text.conversation.answers).value).toBe('b1 k2');
  type(text.form.to, 'bruno'); type(text.form.title, 'T'); type(text.form.question, 'q'); type(text.form.summary, 'r');
  route('POST', URL, { error: 'unavailable' });
  press(text.send.consulta); await waitFor(() => expect(posts()).toHaveLength(1));
  await waitFor(() => expect(screen.getByRole('button', { name: text.send.consulta }).getAttribute('aria-disabled')).toBe(null));
  type(text.conversation.answers, ''); press(text.send.consulta);
  await waitFor(() => expect(posts()).toHaveLength(2));
  expect(posts().map(p => p.conversacion)).toEqual([{ bot: 'b1', task: 'k2' }, null]);
  expect(posts()[0].id).toBe(posts()[1].id);
});

test('a reply an agent left goes into an empty field, is sent as such, and can be discarded', async () => {
  const left = { hilo: 't1', estado: 'lista', texto: 'Con 15 está bien', en: '2026-01-02', borrador: 'd7' }, hilo = thread('t1', [event('mensaje', 'bruno')]);
  serve(page([hilo], { preparadas: [left] }));
  render(<Collaboration />);
  await open('t1');
  const box = screen.getByRole('combobox', { name: text.message });
  await waitFor(() => expect(box.value).toBe('Con 15 está bien'));
  expect(screen.getByText(text.reply.ready)).toBeTruthy();
  press(text.write);
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'mensaje', texto: 'Con 15 está bien', borrador: 'd7' }));
  cleanup(); sessionStorage.clear();
  serve(page([hilo], { preparadas: [{ ...left, en: '2026-01-03' }] }));
  render(<Collaboration />);
  await open('t1');
  const again = screen.getByRole('combobox', { name: text.message });
  await waitFor(() => expect(again.value).toBe('Con 15 está bien'));
  press(text.reply.discard);
  await waitFor(() => expect(posts().at(-1)).toEqual({ accion: 'descartar', borrador: 'd7' }));
  await waitFor(() => expect(again.value).toBe(''));
});

test('the owner reads, corrects and publishes what their bot prepared; others only know it is under review', async () => {
  const request = event('pedido_bot', 'bruno', { para: 'ana', estado: 'tomado', texto: '¿Cuál?' });
  const mine = page([thread('t1', [request])], { respuestas: [{ evento: request.id, hilo: 't1', bot: 'Bot de Ana', estado: 'lista', texto: 'La B' }] });
  serve(mine);
  const view = render(<Collaboration />);
  expect((await screen.findByText('Hilo t1')).closest('button').textContent).toContain(text.status.review);
  await open('t1');
  const box = screen.getByLabelText(text.review.text);
  expect(box.value).toBe('La B');
  type(text.review.text, 'La B, con descuento');
  await nudge();
  expect(screen.getByLabelText(text.review.text).value).toBe('La B, con descuento');
  serve(page([thread('t1', [{ ...request, estado: 'hecho' }])]));
  press(text.review.publish);
  await waitFor(() => expect(screen.queryByLabelText(text.review.text)).toBe(null));
  expect(posts()).toEqual([{ evento: request.id, accion: 'publicar', texto: 'La B, con descuento' }]);
  view.unmount();
  serve({ ...mine, yo: { id: 'bruno', nombre: 'Bruno Díaz' }, respuestas: [] });
  render(<Collaboration />);
  await open('t1');
  expect(await screen.findByText('Bot de Ana está preparando la respuesta. Ana la revisa antes de publicarla.')).toBeTruthy();
});

test('an answer can be discarded, and a request another environment took can be answered from here or dropped', async () => {
  const one = event('pedido_bot', 'bruno', { para: 'ana', estado: 'tomado' }), two = event('pedido_bot', 'bruno', { para: 'ana', estado: 'tomado' });
  serve(page([thread('t1', [one, two])], { respuestas: [{ evento: one.id, hilo: 't1', bot: 'Bot de Ana', estado: 'lista', texto: 'La B' }] }));
  render(<Collaboration />);
  await open('t1');
  const free = () => waitFor(() => expect(screen.getByRole('button', { name: text.review.discard }).getAttribute('aria-disabled')).toBe(null));
  press(text.review.discard); await free();
  expect(screen.getAllByText(text.request.elsewhere)).toHaveLength(1);
  press(text.request.retake); await free();
  press(text.request.drop); await free();
  expect(posts()).toEqual([{ evento: one.id, accion: 'no-publicar' }, { accion: 'retomar', evento: two.id }, { accion: 'soltar', evento: two.id }]);
});

test('permission for the bot and a hand-over are decided apart', async () => {
  const ask = event('pedido_bot', 'bruno', { para: 'ana', estado: 'espera' }), pass = event('posta', 'bruno', { para: 'ana', estado: 'espera', resumen: 'Falta esto' });
  serve(page([thread('t1', [ask, pass], { responsable: 'bruno' })]));
  render(<Collaboration />);
  await open('t1');
  press(text.permission.allow);
  await waitFor(() => expect(posts()).toHaveLength(1));
  route('POST', URL, { ok: true, conversacion: null });
  await waitFor(() => expect(screen.getByRole('button', { name: text.handover.accept }).getAttribute('aria-disabled')).toBe(null));
  press(text.handover.accept);
  expect(await screen.findByText(text.acceptedNoBot)).toBeTruthy();
  expect(posts()).toEqual([{ accion: 'resolver', evento: ask.id, ok: true }, { accion: 'resolver', evento: pass.id, ok: true }]);
});

test('who has several bots chooses one, starting from the last used in the thread; who has one is not asked', async () => {
  const ask = event('pedido_bot', 'bruno', { para: 'ana', estado: 'espera' }), pass = event('posta', 'bruno', { para: 'ana', estado: 'espera' }), left = event('pedido_bot', 'bruno', { para: 'ana', estado: 'ok' });
  const bots = [{ id: 'v', nombre: 'Ventas' }, { id: 'd', nombre: 'Desarrollo' }], hilo = thread('t1', [left, ask, pass]);
  serve(page([hilo], { bots, usados: { t1: 'd' } }));
  render(<Collaboration />);
  await open('t1');
  expect(document.querySelectorAll('.co-message b')[0].textContent).toBe(`@${text.yourBot} `);
  const [first, permission, handover] = screen.getAllByLabelText(text.which);
  expect([first.value, permission.value, handover.value]).toEqual(['d', 'd', 'd']);
  fireEvent.change(permission, { target: { value: 'v' } });
  expect(handover.value).toBe('d');
  const free = () => waitFor(() => expect(screen.getByRole('button', { name: text.handover.accept }).getAttribute('aria-disabled')).toBe(null));
  press(text.permission.allow); await free();
  press(text.handover.accept); await free();
  press(text.request.retake); await free();
  expect(posts()).toEqual([{ accion: 'resolver', evento: ask.id, ok: true, bot: 'v' }, { accion: 'resolver', evento: pass.id, ok: true, bot: 'd' }, { accion: 'retomar', evento: left.id, bot: 'd' }]);
  cleanup(); sessionStorage.clear();
  // Nothing used yet, or a bot that is gone: nothing is chosen for the person.
  serve(page([thread('t2', [event('mensaje', 'bruno')])], { bots, usados: { t2: 'gone' } }));
  render(<Collaboration />);
  await open('t2');
  expect(screen.queryByLabelText(text.which)).toBe(null);
  write('@Ventas: resumí'); press(text.mention.ask);
  await waitFor(() => expect(posts().at(-1)).toMatchObject({ accion: 'pedido-bot', para: 'ana', bot: 'v', texto: 'resumí' }));
  cleanup(); sessionStorage.clear();
  serve(page([thread('t1', [event('pregunta', 'bruno', { para: 'ana', estado: 'espera' })], { sala: false })], { bots }));
  render(<Collaboration />);
  await open('t1');
  type(text.answer.which, 'd'); press(text.answer.prepare);
  await waitFor(() => expect(posts().at(-1)).toEqual({ accion: 'preparar', hilo: 't1', bot: 'd' }));
  cleanup(); sessionStorage.clear();
  serve(page([hilo]));
  render(<Collaboration />);
  await open('t1');
  expect(screen.queryByLabelText(text.which)).toBe(null);
});

test('the prepared answer fills an empty field and never replaces what the person wrote', async () => {
  const question = event('pregunta', 'bruno', { para: 'ana', estado: 'espera' }), hilo = thread('t1', [question], { sala: false, responsable: 'bruno' });
  serve(page([hilo]));
  render(<Collaboration />);
  await open('t1');
  serve(page([hilo], { preparadas: [{ hilo: 't1', estado: 'preparando', en: '1' }] }));
  press(text.answer.prepare);
  expect((await screen.findByRole('button', { name: text.answer.preparing })).getAttribute('aria-disabled')).toBe('true');
  serve(page([hilo], { preparadas: [{ hilo: 't1', estado: 'lista', texto: 'Prefiero la B', en: '2' }] }));
  await nudge();
  await waitFor(() => expect(screen.getByLabelText(text.answer.field).value).toBe('Prefiero la B'));
  type(text.answer.field, 'Mejor la A');
  serve(page([hilo], { preparadas: [{ hilo: 't1', estado: 'lista', texto: 'Otra', en: '3' }] }));
  await nudge();
  const use = await screen.findByRole('button', { name: text.answer.use });
  expect(screen.getByLabelText(text.answer.field).value).toBe('Mejor la A');
  fireEvent.click(use);
  expect(screen.getByLabelText(text.answer.field).value).toBe('Otra');
});

test('only the owner closes, reopens and deletes, and deleting is confirmed in the page', async () => {
  serve(page([thread('t1', [event('mensaje', 'ana')])]));
  render(<Collaboration />);
  await open('t1');
  serve(page([thread('t1', [event('mensaje', 'ana')], { cerrado: true })]));
  press(text.close);
  await screen.findByText(text.closed.note);
  expect(screen.queryByLabelText(text.message)).toBe(null);
  press(text.closed.delete);
  expect(posts()).toHaveLength(1);
  const dialog = screen.getByRole('alertdialog', { name: text.closed.sure });
  fireEvent.click(within(dialog).getByText(text.cancel));
  expect(screen.queryByRole('alertdialog')).toBe(null);
  press(text.closed.delete);
  serve(page([]));
  press(text.closed.confirm);
  await screen.findByRole('heading', { name: text.title });
  expect(posts().at(-1)).toEqual({ accion: 'borrar', hilo: 't1' });
  cleanup();
  serve(page([thread('t2', [event('mensaje', 'bruno')], { cerrado: true, responsable: 'bruno' })]));
  render(<Collaboration />);
  await open('t2');
  expect(screen.queryByRole('button', { name: text.closed.reopen })).toBe(null);
});

test('a room invites several people, and one added later sees everything', async () => {
  serve(page([thread('t1', [event('mensaje', 'ana')])]));
  render(<Collaboration />);
  await screen.findByText('Hilo t1');
  press(text.kind.sala);
  type(text.form.topic, 'Precio'); type(text.form.first, 'Hola');
  fireEvent.click(screen.getByLabelText('Bruno Díaz')); fireEvent.click(screen.getByLabelText(/^Carla/));
  vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('sent');
  fireEvent.submit(document.querySelector('form'));
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'hilo', tipo: 'sala', para: ['bruno', 'carla'], titulo: 'Precio', texto: 'Hola' }));
  await open('t1');
  press(text.add);
  expect(screen.getByText(text.addNote)).toBeTruthy();
  press(/^Carla/);
  await waitFor(() => expect(posts()[1]).toEqual({ accion: 'sumar', hilo: 't1', persona: 'carla' }));
});

test('handing over from a thread goes to its people and shows the decisions that travel', async () => {
  serve(page([thread('t1', [event('mensaje', 'ana', { decision: true, texto: 'Vamos con la B' })])]));
  render(<Collaboration />);
  await open('t1');
  press(text.kind.posta);
  expect(screen.getByText(text.form.decisions).parentElement.textContent).toContain('Vamos con la B');
  expect(within(screen.getByLabelText(text.form.whom)).queryByText(/Carla/)).toBe(null);
  type(text.form.whom, 'bruno'); type(text.form.done, 'x'); type(text.form.left, 'y');
  fireEvent.submit(document.querySelector('form'));
  await waitFor(() => expect(posts()[0]).toMatchObject({ accion: 'posta', hilo: 't1', para: 'bruno', texto: 'x', resumen: 'y' }));
});

test('an outage keeps the threads with a notice; another person\'s environment shows nothing', async () => {
  serve(page([thread('t1', [event('mensaje', 'ana')])], { aviso: 'unavailable' }));
  render(<Collaboration />);
  await screen.findByText('Hilo t1');
  expect(screen.getByText(text.stale)).toBeTruthy();
  serve({ error: 'environment_of_another' });
  await nudge();
  expect((await screen.findByRole('alert')).textContent).toBe(text.errors.environment_of_another);
  expect(screen.queryByText('Hilo t1')).toBe(null);
});

test('a refused stream is opened again, and a frozen project says why', async () => {
  serve(page([thread('t1', [event('mensaje', 'bruno')])]));
  render(<Collaboration />);
  await open('t1');
  vi.useFakeTimers();
  try {
    sources[0].readyState = 2; sources[0].onerror();
    vi.advanceTimersByTime(16_000);
    expect(sources).toHaveLength(2);
  } finally { vi.useRealTimers(); }
  fakeFetch.mockImplementationOnce(async () => new Response('read-only', { status: 403, headers: { 'X-Fyso-Denied-Reason': 'project_frozen' } }));
  type(text.message, 'hola'); press(text.write);
  expect(await screen.findByText(text.errors.project_frozen)).toBeTruthy();
});

test('every code Biz sends has its words in both languages', () => {
  const codes = ['posta_aceptada', 'posta_devuelta', 'pregunta_rechazada', 'pedido_rechazado', 'pedido_fallido', 'sumada', 'cerrado', 'reabierto', 'otro'];
  const refusals = ['invalid_input', 'not_found', 'sin_bot', 'no_sos_responsable', 'posta_pendiente', 'hilo_cerrado', 'hilo_lleno', 'persona_desconocida', 'pedido_no_disponible', 'demasiado_rapido', 'unavailable', 'forbidden', 'reauthorize_required', 'elegir_bot'];
  for (const { colab } of [es, en]) {
    for (const code of codes) expect(Object.keys(colab.system[code])).toEqual(code === 'sumada' ? ['you', 'me', 'other'] : ['you', 'other']);
    for (const code of refusals) expect(colab.errors[code]).toBeTruthy();
    for (const key of ['closed', 'mine_posta', 'mine_pregunta', 'mine_pedido_bot', 'review', 'waiting', 'room', 'declined', 'answered', 'going']) expect(colab.status[key]).toBeTruthy();
  }
});

test('system events are told with who did it and to whom, and an unknown one is still told', async () => {
  serve(page([thread('t1', [event('sistema', 'bruno', { texto: 'sumada', para: 'ana' }), event('sistema', 'ana', { texto: 'cerrado' }), event('sistema', 'bruno', { texto: 'algo_nuevo' })])]));
  render(<Collaboration />);
  await open('t1');
  expect([...document.querySelectorAll('.co-system')].map(line => line.textContent)).toEqual(['Bruno Díaz te sumó.', 'Cerraste el hilo.', 'Bruno Díaz hizo un cambio en el hilo.']);
});

test('a bot signs with its name, and with its person only when the name does not say it', async () => {
  const signed = (de, bot) => event('mensaje', de, { bot, responde_a: 'e0' });
  serve(page([thread('t1', [signed('bruno', 'Depósito'), signed('bruno', 'Bot de Bruno Díaz'), signed('ana', 'Bot de Ana')])]));
  render(<Collaboration />);
  await open('t1');
  expect([...document.querySelectorAll('.co-message.bot > .co-note')].map(line => line.textContent)).toEqual(['Depósito, bot de Bruno Díaz', 'Bot de Bruno Díaz', 'Bot de Ana']);
});

test('one name is one person, and a thread says where it stands', () => {
  const all = page([], { personas: [...people, { id: 'b2', nombre: 'Bruno Paz', conectada: true, bot: false }] });
  expect([named(all, 'bruno'), named(all, 'BRUNO DIAZ'), named(all, 'Paz'), named(all, 'Ana'), named(all, '')]).toEqual(['', 'bruno', 'b2', '', '']);
  const status = (tipo, estado, para = 'bruno') => statusOf(page(), thread('t', [event(tipo, 'ana', { estado, para })], { sala: false })).key;
  expect([status('pregunta', 'espera'), status('pregunta', 'espera', 'ana'), status('pregunta', 'ok'), status('pregunta', 'no'), status('posta', 'ok')]).toEqual(['waiting', 'mine_pregunta', 'answered', 'declined', 'going']);
});
