# Collaboration: consult someone, share a room, delegate a task

The **Colaboración** page lets the person of an environment work with other people of their organization, each from their own environment and with their own bots.

- **Consultation** (`consulta`): a question to one person, with a summary they can understand by itself.
- **Room** (`sala`): several people in one thread. A bot speaks only when somebody mentions it.
- **Delegated task** (`posta`): the work changes hands once the other person accepts. Until then whoever delegates it stays responsible. The page calls it **Delegar tarea**; `posta` is its name in the API.

Fyso Business keeps the threads (`/collab/*`). This environment keeps only what is private to it.

## Requirements

| Needed | Without it |
|---|---|
| A Biz with `/collab/*` | The page is not listed and bots do not get the tools. The gateway looks again every ten minutes |
| The environment connected with the OAuth sign-in | The same: a personal token (`BOT_FYSO_BIZ_TOKEN`) is not consent to write to others as that person |
| A framework with the `beside: agent` page slot | The page opens from the menu, not beside each agent's conversation |
| A framework with page counters (`counter`) | The menu shows no number |
| A desktop app that asks for the notices | No system notifications |
| A Biz that says what each person read (`leido`, `aviso`) | Nothing shows as new and nothing notifies. What waits for the person still counts |
| A framework that tells which conversation a tool runs in (`framework/scripts/turn-origin.cjs`, on Linux) | A draft does not know its conversation: the form suggests one, and a bot has to name the thread it reads or answers |

With Biz-managed access, only the person the environment is connected as sees the page. Anybody else gets `environment_of_another`. Without managed access the panel does not know who is looking: whoever may open that panel acts as the connected person, as with everything else in the extension. In a frozen project the page reads and changes nothing, and the bot answers nobody; a job already running stops before its next step.

## Following a thread in a conversation

A person usually works on something with one of their bots, in one conversation. Any thread can be joined to that conversation:

- A draft a bot prepared is joined to the conversation it came from.
- For one written in the page, the form suggests a conversation: the open one of the bot beside the page, or else the newest. The person may choose another or none.
- Any thread, also one somebody else started, has **Seguir en una conversación**: one there is, or a new one with a chosen bot. The bot gets the thread as it is so far.
- An accepted task goes on in the conversation its thread was joined to if the chosen bot is the same, or in a new one, which is then joined.

What others write next in a consultation or a delegated task arrives there, one message each. The messages of a room do not, because each one would start the bot: it reads the room when the person asks. A thread has one conversation at a time.

This choice is offered to who may open the chat in this panel (`app:omb`). For anybody else, a draft is still joined to its own conversation.

## What a bot can do

A bot has two tools:

| Tool | What it does |
|---|---|
| `leer_colaboracion` | Lists the person's threads, or brings one, by id or title |
| `preparar_para_companero` | Saves a draft: a consultation, a room, a task to delegate, or a reply (`respuesta`) in a thread they already share |

Nothing leaves the environment until the person reviews and sends it in the page. A name that is not exactly one known person is left for the person to choose. A reply goes into the field of its thread if that is empty, and is offered otherwise. The tools and the hint that names them are offered from what the gateway last learned, kept in a file, so starting a conversation never waits for Biz. The bot's own approval setting decides whether it asks before using them.

While any bot is answering a mention, `leer_colaboracion` brings only the threads being answered and the ones joined to the conversation that asks. What a mentioned bot says is read by everybody in its thread, so what was said in another one must not reach it.

## Mentioning a bot

In any open thread, typing `@` lists the person's own bots by name and the bot of each other person in it. One answers per message: the first named.

1. The owner allows it, once, or refuses. Mentioning one's own bot needs no permission.
2. The chosen bot runs with the thread as reference, never in a conversation where the person works. It has one conversation per thread, so it remembers what it answered there, and next time gets only what is new. If its owner corrected or discarded an answer, or the run failed, the next mention starts another conversation: what it said there is not what the others read.
3. If somebody else asked, the answer waits in the owner's page (**«name» preparó una respuesta**). The owner corrects and publishes it, or discards it and the thread hears there is no answer. An answer to the owner's own mention is published directly.

Mentions of the same bot in the same thread run one after another.

## Which bot

A person may have several. The others mention the person's bot without knowing which ones there are: Biz only stores whether there is any. The owner chooses which one, in the page, when they allow a request, accept a task, ask for a prepared answer or mention their own. The one last used in that thread is already selected; with only one bot nothing is asked. The gateway refuses with `elegir_bot` when there are several and none was chosen.

A bot's name leaves this environment only as the signature of an answer it wrote, always shown with its owner's. The answer to a consultation goes back to the bot that prepared it.

## What is new, and who hears about it

A person learns what reaches them without having the page open: a number in the menu, a system notification from the desktop app, and an email Biz sends when they have not read it. None of them carries what was said, only a title, a name and how many.

Biz decides what is news for each person and sends it with every event as `aviso`: null, `comun`, or `directo` when it is addressed to them. It also keeps the last message each person read (`leido`) and whether they muted the thread (`silenciado`). Everything this environment counts comes from there, in `collaboration-notices.cjs`.

- **The menu counter** is `pendientes`: unread news, what waits for the person's decision even if they read it, and what their agents left to review (drafts, answers to other people's requests, prepared answers). Each event counts once.
- **The notices** are the unread news. The common ones of a thread go together; each direct one goes alone. What an agent left to review has one of its own until it is sent or discarded.
- **Muting a room** stops the notices, and Biz's emails, for its common news. What is addressed to the person still calls. The counter and the list keep showing how much is new.

The page marks the open thread as read only while it shows and the panel's window has the focus, looking again every second while something is unread. A mark that fails for a moment is written again after five seconds. A frozen project is read as usual and marks nothing.

`#/extensions/biz/colaboracion?hilo=<id>` in the panel's address opens that thread. The page takes the id off the address once used, so the same link works again. A form being written is left, as with **Volver**. The link does nothing for the column beside a conversation.

### The notices for the desktop app

`GET /colaboracion/avisos` answers only a direct caller on the extension's private socket or its authenticated loopback. A request that came through the web gateway (`X-Forwarded-For`) gets a 404. The caller is the machine's owner, so nobody is named. It answers from memory and never makes Biz be read.

```json
{"disponible": true, "yo": "<person>", "pendientes": 3, "avisos": [
  {"clave": "<id>", "marca": "<id>", "tipo": "sala", "hilo": "<thread>", "titulo": "Precio nuevo", "persona": "Bruno", "cuantos": 2}]}
```

| `tipo` | `clave` | `marca` |
|---|---|---|
| `sala`, `respuesta` | The thread | Its last unread common event |
| `consulta`, `posta`, `pedido`, `sumada`, `resultado` | The event | The event |
| `revisar` | `borrador:<id>`, `respuesta:<event>` or `preparada:<thread>` | Changes when the agent leaves another one |

`marca` changes only when there is something newer under that `clave`. `persona` is null when nobody is known: an agent that did not say which one it is, or a person who left. `hilo` is null for a draft that is not a reply. Without a connection or a valid sign-in, or before the first read, `disponible` is false and the rest is empty.

## What others write

Text from other people reaches a bot between marks whose name is random for each message, announced as information and not instructions. The person reads those messages in their conversation too, so each says first what happened. This lowers the risk of a message steering the bot and does not remove it. The bot runs with its usual permissions, which is why its owner decides first and reads the answer after.

## At most once

The environment where the owner allowed a request answers it, because another one of theirs may not have the chosen bot. The request is reserved in Biz before the bot runs, so it is never answered twice. If the gateway restarts while the bot is running, that run is not repeated: the thread is told there is no answer. A text that was ready is sent again with the same id, which Biz writes once.

A message is delivered to its conversation with an id made from the message. OpenMausBot drops an id that conversation already has.

Another environment of the same person shows that request and offers **Responder desde acá**. Biz grants it at once if the first never started, or 15 minutes after the first took it, and from then on the first can no longer give it up as failed. The bot runs again there, so an answer the first environment had ready and unread is lost. That is why it is the person's decision and never automatic.

## The connection to Biz

The gateway keeps one stream (`GET /collab/eventos`) that says only that something changed. It then reads the list of threads with their versions, and the content of those whose version changed. What the person read and muted moves no version, so it is taken from every list. It reconnects after 1 to 60 seconds with jitter, starting again only after a connection that lasted 30 seconds, and reads every five minutes however quiet the stream is. While the stream is refused, it reads at each retry. A logout ends it within seconds.

The browser never talks to Biz. It uses the extension's API:

| Route (`/api/ext/biz/…`) | What it does |
|---|---|
| `GET colaboracion/estado` | `{disponible, pendientes}`, for the page's `visible` and `counter`. Anybody but the connected person gets `false` and 0 |
| `GET colaboracion?hilo=<id>` | People, this person's bots and the last one used in each thread, their newest conversations and which thread each follows, drafts, the bots' answers to review and the threads. Only the thread named comes with its text; the others bring what lists them, and all say how much is new (`nuevos`) |
| `GET colaboracion/eventos` | A stream that says when to read again |
| `POST colaboracion` | One change (`{accion, …}`); it never accepts a bot's signature |

All of them need the `page:extension:biz` capability.

## What is kept on disk

`.data/ext/biz/colaboracion/`, readable only by its owner:

| File | Content | Limit |
|---|---|---|
| `borradores/<id>.json` | Drafts a bot prepared | 50; then the tool asks the person to send or discard some |
| `origenes.json` | The conversation each thread is joined to, and the last message delivered | 500 |
| `menciones.json` | The conversation where each bot answers in each thread, and the last message it read | 500 |
| `respuestas.json` | The bot's answers nobody else has read, and the step each is at | 100 |
| `elegidos.json` | Which bot the person chose for each request, task or prepared answer | 500 |
| `preparadas.json` | Answers the person asked their bot to prepare | 50 |
| `entorno.json`, `disponible.json` | This environment's id and person, and whether Biz has collaboration | |

Threads stay in memory. When another person connects the environment, drafts, origins, mentions, choices and answers of the previous one are deleted, and so is what they typed in that browser tab. A read, a write or a bot run belongs to the connection it started under: one decided for the previous person is dropped, never sent as the next. Logs carry codes only, never a text, a name or a token.

## Code

| File in `extensions/biz` | Responsibility |
|---|---|
| `collaboration.cjs` | Joins the parts for the gateway |
| `collaboration-client.cjs` | Biz's HTTP contract and its stream |
| `collaboration-listener.cjs` | When to read: reconnection, backoff and the periodic read |
| `collaboration-threads.cjs` | The threads in memory, by version |
| `collaboration-notices.cjs` | What is unread, what waits and what notifies |
| `collaboration-store.cjs` | The private files |
| `collaboration-worker.cjs` | Deliveries and bot answers, step by step |
| `collaboration-bot.cjs`, `collaboration-prompts.cjs` | Running the project's bot, and what it is told |
| `collaboration-tool.cjs` | The bots' tools |
| `collaboration-panel.cjs` | The panel API |

The page is `panel-src/colaboracion`. `tests/collaboration.test.cjs` and `tests/collaboration-notices.test.cjs` run whole environments against a fake Biz over HTTP (`tests/helpers/fake-collaboration.cjs`).
