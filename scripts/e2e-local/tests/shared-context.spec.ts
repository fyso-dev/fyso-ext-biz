import {expect, test, type Page} from "@playwright/test";
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {apiGet, apiPost, botProxy, dep, projectAgent, seed, signIn, tab, TAB, unique} from "./concepts";

// D1/D2/D3: the shared context of Biz. A bot reaches it through the extension's MCP proxy (the `fyso-biz` server the bots
// load); the test plays the bot's part, so no engine runs. People reach it from the Context tab.
const {admin, member} = state.projects;
let adminPage: Page, memberPage: Page;
let bot: Awaited<ReturnType<typeof botProxy>>, adminBot: Awaited<ReturnType<typeof botProxy>>;
const notes = (answer: any) => (answer.notas ?? []) as {id: string; titulo: string; departamento?: string | null}[];
const titles = (answer: any) => notes(answer).map((n) => n.titulo);
const learning = unique("Los contactos sin teléfono verificado no responden");
// Biz refuses a note whose text it already holds, so the text carries this run's own stamp (the last word of a unique title).
const stamp = learning.split(" ").pop()!;
const corrected = `Los contactos sin teléfono ni correo verificado no responden ${stamp}`;
let noteId = "", requestTitle = unique("E2E close with a learning");

test.describe.serial("shared context", () => {
  test.beforeEach(() => test.skip(!hasCreds, SKIP_REASON));
  test.beforeAll(async ({browser}) => {
    if (!hasCreds) return;
    const viewport = {width: 1360, height: 1000};
    adminPage = await (await browser.newContext({viewport})).newPage();
    memberPage = await (await browser.newContext({viewport})).newPage();
    await projectAgent("propietario", admin);
    await projectAgent("miembro", member);
    bot = await botProxy(member);
    adminBot = await botProxy(admin);
    await signIn(adminPage, admin, "propietario");
    await signIn(memberPage, member, "miembro");
  });
  test.afterAll(() => { bot?.close(); adminBot?.close(); });

  test("D2: bots may correct their own notes but never archive one", async () => {
    const tools = await bot.tools();
    expect(tools).toEqual(expect.arrayContaining(["buscar_contexto", "ver_nota", "crear_nota", "reemplazar_nota"]));
    expect(tools).not.toContain("archivar_nota");
    expect(await bot.call("archivar_nota", {nota_id: seed.noteDiscounts})).toMatchObject({error: expect.stringMatching(/not available to project bots/)});
  });

  test("D1: a bot finds the notes of its departments and the organization's, never another department's", async () => {
    const found = await bot.call("buscar_contexto", {});
    expect(titles(found)).toEqual(expect.arrayContaining([seed.noteDiscounts, seed.noteOrganization]));
    expect(titles(found)).not.toContain(seed.noteSupport);
    // A note that was replaced or archived is no longer the department's knowledge.
    expect(titles(found).join("|")).not.toMatch(/reemplazada|archivada/);
    const refused = await bot.call("buscar_contexto", {departamento_id: dep.soporte.id});
    expect(JSON.stringify(refused)).not.toContain(seed.noteSupport);
    // The admin's connection reaches every department.
    expect(titles(await adminBot.call("buscar_contexto", {}))).toContain(seed.noteSupport);
  });

  test("D1: a bot takes a request, notes what it learned with the request as origin, and closes it", async () => {
    const created = await apiPost(memberPage, member, "work", {department: dep.ventas.id, destination: "mine", title: requestTitle, instructions: "Revisar por qué no responden los contactos nuevos."});
    expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/);
    const id = created.body.id as string;
    // Search before starting, as the skill says.
    expect(await bot.call("buscar_contexto", {consulta: "contactos nuevos", departamento_id: dep.ventas.id})).toHaveProperty("notas");
    const taken = await bot.call("tomar_solicitud", {solicitud_id: id});
    expect(JSON.stringify(taken)).toContain(requestTitle);
    await bot.call("registrar_avance", {solicitud_id: id, tipo: "actividad", mensaje: "Revisé los contactos nuevos del último mes."});
    const body = `Los contactos nuevos sin teléfono verificado no responden a la primera llamada: conviene pedir el teléfono antes de calificarlos (${stamp}).`;
    let note = await bot.call("crear_nota", {tipo: "aprendizaje", titulo: learning, cuerpo: body, solicitud_id: id});
    // Biz refuses a note much like a current one (`nota_parecida`), which a stack used by an earlier run holds: the bot then
    // corrects that note instead, as Biz tells it to.
    const similar = typeof note.text === "string" ? /^nota_parecida:.*\(id ([0-9a-f-]{36})\)/.exec(note.text)?.[1] : undefined;
    const origin = !similar;
    if (similar) note = await bot.call("reemplazar_nota", {reemplaza_a: similar, tipo: "aprendizaje", titulo: learning, cuerpo: body});
    if (typeof note.id !== "string") throw new Error("crear_nota: " + JSON.stringify(note));
    noteId = note.id;
    // A note created for a request keeps it as its origin (a note that corrects another one does not repeat it).
    if (origin) expect((await bot.call("ver_nota", {nota_id: noteId})).solicitudOrigenId).toBe(id);
    const closed = await bot.call("cerrar_solicitud", {solicitud_id: id, resultado: "done", resumen: "Se revisaron los contactos nuevos y se dejó la nota."});
    expect(JSON.stringify(closed)).not.toMatch(/error/i);
    const found = notes(await bot.call("buscar_contexto", {departamento_id: dep.ventas.id}));
    expect(found.map((n) => n.id)).toContain(noteId);
  });

  test("D2: correcting the note replaces it instead of duplicating it", async () => {
    const replaced = await bot.call("reemplazar_nota", {reemplaza_a: noteId, tipo: "aprendizaje", titulo: corrected, cuerpo: `Los contactos nuevos sin teléfono ni correo verificado no responden: pedir ambos antes de calificarlos (${stamp}).`});
    expect(replaced.id, JSON.stringify(replaced)).toMatch(/^[0-9a-f-]{36}$/);
    expect(replaced.id).not.toBe(noteId);
    const now = titles(await bot.call("buscar_contexto", {departamento_id: dep.ventas.id}));
    expect(now).toContain(corrected);
    expect(now).not.toContain(learning);
    expect(now.filter((t) => t.includes(stamp)).length, "one note, not two").toBe(1);
  });

  test("the Context tab lists them with who wrote them, and not the replaced version", async () => {
    const frame = await tab(memberPage, TAB.context);
    await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).selectOption({label: dep.ventas.name});
    const row = frame.locator(".biz-context-row").filter({hasText: corrected});
    await expect(row).toBeVisible({timeout: 60_000});
    await expect(row).toContainText(/agent|agente/i);
    await expect(frame.locator(".biz-context-row").filter({hasText: learning})).toHaveCount(0);
    await expect(frame.locator(".biz-context-row").filter({hasText: seed.noteDiscounts})).toBeVisible();
  });

  // The seeded learning came out of a closed request: the list says which one.
  test("the Context tab names the request a note came from", async () => {
    const frame = await tab(memberPage, TAB.context);
    await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).selectOption({label: dep.ventas.name});
    const row = frame.locator(".biz-context-row").filter({hasText: seed.noteLearning});
    await expect(row).toBeVisible({timeout: 60_000});
    await expect(row).toContainText(/from request|de la solicitud/i);
    await expect(row).toContainText(seed.doneRequestId);
  });

  test("the member's Context tab never shows Soporte's notes; the admin's does", async () => {
    let frame = await tab(memberPage, TAB.context);
    await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).selectOption({label: dep.operaciones.name});
    await expect(frame.getByText(seed.noteOrganization)).toBeVisible({timeout: 60_000});
    await expect(frame.getByText(seed.noteSupport)).toHaveCount(0);
    const options = await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).locator("option").allTextContents();
    expect(options.join("|")).not.toContain(dep.soporte.name);
    expect((await apiGet(memberPage, member, `notes?department=${dep.soporte.id}`)).body).toMatchObject({error: "department_not_allowed"});
    frame = await tab(adminPage, TAB.context);
    await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).selectOption({label: dep.soporte.name});
    await expect(frame.getByText(seed.noteSupport)).toBeVisible({timeout: 60_000});
  });

  test("D3: a person shares a wiki page as a note of a department where they are a member", async () => {
    test.setTimeout(90_000);
    // Biz refuses a note like a current one, so each run shares a fact of its own, on a page of its own (a page of the project's wiki).
    const word = (list: string[]) => list[Math.floor(Math.random() * list.length)];
    const fact = `El proveedor ${word(["Andina", "Boreal", "Cantabria", "Delta", "Esmeralda", "Faro", "Granada", "Horizonte"])} entrega ${word(["resmas", "toners", "sobres", "carpetas", "etiquetas", "archivadores"])} los ${word(["lunes", "martes", "miércoles", "jueves", "viernes"])} en la ${word(["bodega norte", "sucursal central", "oficina de Rosario", "planta baja", "sede de Córdoba"])} (${stamp}).`;
    const shared = fact.replace(/ \(.*$/, "").slice(0, 80);
    const pageName = `ventas-${stamp}.md`;
    mkdirSync(join(member.dir, "project/wiki"), {recursive: true});
    writeFileSync(join(member.dir, "project/wiki", pageName), `# ${shared}\n\n${fact}\n`);
    const frame = await tab(memberPage, TAB.context);
    await frame.getByRole("combobox", {name: /^(department|departamento)$/i}).selectOption({label: dep.ventas.name});
    await frame.getByRole("button", {name: /share from the wiki|compartir desde la wiki/i}).click();
    const dialog = frame.getByRole("dialog");
    // The page, the department and the type are the dialog's three selects, in that order (their labels hold the options).
    const [page, departments, type] = [0, 1, 2].map((i) => dialog.locator("select").nth(i));
    await expect(page.locator("option", {hasText: pageName})).toBeAttached({timeout: 60_000});
    await page.selectOption({label: pageName});
    // Only the departments where the person is a Member or Lead are offered.
    const choices = await departments.locator("option").allTextContents();
    expect(choices).toEqual([dep.ventas.name]);
    await dialog.locator("input.input").fill(shared);
    await dialog.locator("textarea").first().fill(fact);
    await type.selectOption("contexto");
    await dialog.getByRole("button", {name: /share with|compartir con/i}).click();
    await expect(frame.getByText(/note shared with Ventas|nota compartida con Ventas/i)).toBeVisible({timeout: 60_000});
    const row = frame.locator(".biz-context-row").filter({hasText: shared});
    await expect(row).toBeVisible({timeout: 60_000});
    // Biz attributes it to the environment's connection, as written by an agent on behalf of the person.
    await expect(row).toContainText(/agent on behalf of|agente en nombre de/i);
    await expect(row).toContainText("miembro@local-org.test");
  });

  test("D3: the extension refuses to share into a department where the person is read-only", async () => {
    const refused = await apiPost(memberPage, member, "context/share", {path: "ventas-notes.md", department: dep.operaciones.id, type: "contexto", title: unique("E2E refused"), text: "Must be refused."});
    expect(refused.body).toEqual({error: "department_not_allowed"});
  });
});
