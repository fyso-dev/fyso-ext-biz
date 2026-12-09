// Panel reads go straight to the extension's private socket through the gateway
// (framework D79, ~0.3 s). On a framework without that route, or while the process is
// down, they fall back to the extension's Dagu workflows.

let direct: boolean | undefined;

// `null`: the route answered with an error, so the workflow (which runs unscoped) must not stand in for it.
// A 401/403 is a denial: callers get the same `department_not_allowed` body the extension itself answers with.
// The extension answers a read the viewer's scope no longer covers with 200 + `tool_denied`, or `acceso_denegado` when Biz itself refuses;
// `refused` treats all of them as a scope refusal.
async function viaGateway<T>(path:string, init?:RequestInit):Promise<T|undefined|null> {
  if (direct === false) return undefined;
  try {
    const response = await fetch(`/api/ext/biz/${path}`, {credentials:"same-origin", cache:"no-store", ...init, headers:{Accept:"application/json", ...init?.headers}});
    // Not served: absent (404) or the process is down (502-504).
    if (response.status === 401 || response.status === 403) return {error:"department_not_allowed"} as T;
    if (!response.ok && ![404, 502, 503, 504].includes(response.status)) return null;
    // An older gateway answers this path with the panel's own page, not JSON.
    if (!response.ok || !(response.headers.get("content-type") ?? "").includes("application/json")) {
      direct = false;
      return undefined;
    }
    direct = true;
    return await response.json() as T;
  } catch {
    return undefined;
  }
}

/** True when a read answer says the viewer's scope no longer covers it: `department_not_allowed` (or 401/403), `tool_denied` or `acceso_denegado`. */
export const refused = (value:unknown):boolean => {
  const error = (value as {error?:unknown}|null|undefined)?.error;
  return error === "department_not_allowed" || error === "tool_denied" || error === "acceso_denegado";
};

/** Read from the extension, or from its Dagu workflow when the route is unavailable. */
export async function read<T>(path:string, fallback:()=>Promise<T|undefined>, init?:RequestInit):Promise<T|undefined> {
  const result = await viaGateway<T>(path, init);
  return result === null ? undefined : result ?? fallback();
}

// The last good answer per read, for this tab only, so a screen shows it at once and
// refreshes in the background. Business data only: credentials never reach the page.
const KEY = "biz.cache.";
export function remembered<T>(key:string):T|undefined {
  try { const value = sessionStorage.getItem(KEY + key); return value ? JSON.parse(value) as T : undefined; } catch { return undefined; }
}
export function remember(key:string, value:unknown) {
  try { sessionStorage.setItem(KEY + key, JSON.stringify(value)); } catch { /* optional */ }
}
/** Drop every remembered answer, or only those whose key starts with `prefix`. */
export function forget(prefix = "") {
  try { Object.keys(sessionStorage).filter(k=>k.startsWith(KEY + prefix)).forEach(k=>sessionStorage.removeItem(k)); } catch { /* optional */ }
}
