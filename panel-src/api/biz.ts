export type BizDepartmentRole = "lider"|"miembro"|"lectura"|"custom";
export type BizItem = {id:string; name:string; status:string};
export type BizSnapshot = {
  collectedAt:string; toolCount:number; organization?:string; url?:string;
  /** `role` and `write` only when the extension scopes the viewer to their departments (Biz-managed access); absent means everything, writable. */
  departments:{id:string;name:string;role?:BizDepartmentRole|null;write?:boolean}[]; department:string;
  capabilities:Record<string, 'available'|'unavailable'|'failed'>;
  warnings:string[]; truncated:boolean; error?:string;
  kpis:(BizItem & {value:number|null; target:number|null; unit:string; targetMax?:number|null; operator:string; window:number|null; measuredAt:string})[];
  objectives:(BizItem & {progress:number; keyResults:(BizItem & {kpiId:string;initial:number|null;value:number|null;target:number|null;progress:number})[]})[];
  requests:(BizItem & {krId:string;executor:string})[];
};

export type BizRecurrence = {kind:"diaria"|"semanal"|"mensual"|""; text:string};
export type BizPendingChange = {type:"cut"|"reinforce"; reason:string; fields?:{name:string; description:string; hypothesis:string; trigger:"single"|"recurring"|""; recurrence:BizRecurrence|null}};
export type BizLearning = {id:string; requestId:string; tried:string; expected:string; measured:string; conclusion:string; author:string; agent:string; at:string};
export type BizLever = BizItem & {krId:string; trigger:"single"|"recurring"|""; recurrence:BizRecurrence|null; description:string; hypothesis:string; assignment:string; assignee:string;
  pendingChange:BizPendingChange|null; cutReason:string; nextRound:{at:string; automatic:boolean}|null; learnings:BizLearning[];
  requests:(BizItem & {executor:string; createdAt:string; round:string})[]};
export type BizPlan = {objectiveId:string; name:string; paused:boolean; pending:boolean; checkin:{status:string;expectedAt:string}|null; levers:BizLever[]; decisions:BizItem[]; truncated:boolean};
/** What the department view reads besides the context: its levers (with their objective), people when Biz offers them, local bots. */
export type BizDepartmentView = {department:string; leversSupported:boolean; levers:(BizLever & {objectiveId:string; objectiveName:string})[];
  people:{supported:boolean; list:{id:string; name:string; role:BizDepartmentRole|""}[]}; bots:{name:string; team:string}[]; warnings:string[]; truncated:boolean; error?:string};

export type BizStatus = {connected:boolean; method?:'token'|'oauth'; connectedAt?:string; url?:string; login?:string|null; error?:string};
export type BizTeam = {managed?:boolean; id:string; slug:string; name:string; description:string; version:number|null; agents:number|null; skills:number|null; localVersion:number|null; department:string|null};
export type BizTeams = {teams:BizTeam[]; error?:string};
/** One read for the page: how the project is connected and, when it is, the teams. */
export type BizOverview = {connection?:BizStatus; teams?:BizTeam[]; error?:string};
export type BizTeamPrepared = {team:{id:string;slug:string;nombre:string;version:number}; bots:{name:string;title:string;appearance?:{color:string;mascotBody?:string}}[]; skills:string[]; commit:string|null; teamB64:string; teamBaseB64:string; error?:string; bot?:string};
/** A department of this project and what synchronizing it with Biz would do (framework D82). */
/** The last change proposal sent for a Biz department and Biz's decision on it. */
export type BizProposal = {id:string; state:"pending"|"accepted"|"rejected"; base:number; reason:string|null; version:number|null};
export type BizDepartmentSync = {department:string; localName:string|null; equipoId:string|null; version:number|null; remoteVersion:number|null;
  state:"absent"|"unpublished"|"synced"|"pull"|"propose"|"proposed"|"rejected"|"renamed"|"conflict"|"pending_apply"; proposal:BizProposal|null;
  /** Delivered by Biz-managed access (connection hook); its changes are made on Biz. */
  managed?:boolean};
export type BizSyncStatus = {destinations?:{id:string; name:string}[]; publishSupported?:boolean; proposalsSupported?:boolean; departments?:BizDepartmentSync[]; error?:string};
export type BizProposed = {department:string; equipoId:string; proposal:BizProposal; commit:string|null; error?:string};
export type BizPublished = {department:string; equipoId:string; version:number; commit:string|null; error?:string};
export type BotsPlan = {plan:string[]; created:number; changed:number; deleted:number; removalRevision?:string};

/** One of the person's departments in Biz and their role there (display data from /api/panel-access). */
export type BizAccessDepartment = {id:string; name:string; role:{id:string|null; name:string|null; custom:boolean; levels:Record<string,number>}|null; teams:{id:string; name:string}[]};
/** The person's framework freedom: a preset and the level (0-2) of each setting. */
export type BizAccessPolicy = {preset:"cuidado"|"equilibrado"|"libre"|"personalizado"; extensions:number; mcp_servers:number; bots:number; read:number; write:number; shell:number; publish:number; ai:number};
/** `reauthorizeRequired`: Biz cannot recover this old grant's identity, so the person must reconnect Fyso Biz. */
export type BizAccess = {admin:boolean; departments:BizAccessDepartment[]; policy:BizAccessPolicy|null; reauthorizeRequired?:boolean};

/** Where a request's work goes: a project bot, or (a file from before departments existed) a room. */
export type DispatchTarget = {kind:"bot"|"room"; target:string};
export type DispatchEntry = {id:string; state:"sent"|"uncertain"; at:string; department?:string; target:DispatchTarget};
/** `GET /work`: the department → bot map, what was delivered and what could not be, and this environment's Biz identity. */
export type WorkStatus = {error?:string; identity?:string; enabled:boolean; default?:DispatchTarget|null; departments?:Record<string,DispatchTarget>;
  skipped?:{id:string; department:string; reason:string}[]; entries?:DispatchEntry[]};
export type RequestState = "pending"|"in_progress"|"question"|"done"|"failed";
/** One request of a department in `GET /requests`. */
export type BizRequest = {id:string; title:string; state:RequestState; department:string; krId:string; leverId:string; agent:string; requestedBy:string; createdAt:string; updatedAt:string};
export type BizRequests = {requests:BizRequest[]; truncated:boolean; error?:string};
/** `GET /request`: progress oldest first, evidence and the page in Biz where a person answers. */
export type BizRequestDetail = {id:string; department:string; state:RequestState; waiting:boolean; agent:string; objective:string; requestedBy:string; createdAt:string;
  steps:{at:string; status:string; text:string}[]; plan:{title:string; status:string}[]; evidence:{name:string; url?:string}[]; link:string; error?:string};
/** A note of the shared context as the extension reads it from Biz (`buscar_contexto` + `ver_nota`). `department: null` is organization-wide. */
export type BizNote = {id:string; type:"decision"|"contexto"|"aprendizaje"|string; title:string; text:string; why?:string; department:string|null; createdAt:string; author?:string; byAgent:boolean; request?:string};
export type BizNotes = {department:string|null; notes:BizNote[]; documents:{id:string; title:string; file:string; department:string|null; excerpt:string}[]; documentsUnavailable:boolean; more:boolean; error?:string};
/** The page of the project wiki a note may be shared from, with the proposal the extension derives from it. */
export type BizWikiProposal = {path:string; title:string; text:string; error?:string};
/** One proposal for the shared context in `GET /context/proposals`: a note, a correction or a removal that a person approves or rejects in Fyso Business. */
export type BizNoteProposal = {id:string; action:"crear"|"reemplazar"|"archivar"|string; title:string; department:string|null; state:"pendiente"|"aprobada"|"rechazada"|"vencida"|string;
  bot?:string; reason?:string; createdAt:string; expiresAt:string};
export type BizNoteProposals = {proposals:BizNoteProposal[]; page:number; more:boolean; error?:string};
