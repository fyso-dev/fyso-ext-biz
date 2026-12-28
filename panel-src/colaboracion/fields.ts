import { useRef, useState } from '@fyso/panel';

/** What the person typed, by field. It lives in this tab until it is sent: a new read, a reload or closing the column keep it. */
export type Fields = Record<string, string>;
const PREFIX = 'biz.colaboracion.fields:';

function kept(key:string):Fields {
  try {
    // Another person used this tab before: nothing they typed stays.
    for (const other of Object.keys(sessionStorage)) if (other.startsWith(PREFIX) && other !== key) sessionStorage.removeItem(other);
    const value:unknown = JSON.parse(sessionStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
  } catch { return {}; }
}

/** The fields of the person `yo`. */
export function useFields(yo:string) {
  const key = PREFIX + yo;
  const [fields, setFields] = useState<Fields>(() => kept(key));
  const live = useRef(fields);
  /** Set some fields; an undefined one is forgotten. `drop` forgets every field whose name starts so. */
  function change(changes:Record<string, string|undefined>, drop?:string) {
    const next:Fields = {};
    for (const [name, value] of Object.entries({...live.current, ...changes})) if (value !== undefined && !(drop && name.startsWith(drop) && !(name in changes))) next[name] = value;
    live.current = next;
    setFields(next);
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { /* this visit only */ }
  }
  /**
   * The id of what is about to be sent. Trying again the same text keeps it, also after a reload, so a message whose
   * answer was lost is not written twice; another text is another message.
   */
  function idFor(slot:string, content:unknown):string {
    const print = JSON.stringify(content), saved = live.current[`s:${slot}`], before = saved ? JSON.parse(saved) as {id:string; print:string} : undefined;
    if (before?.print === print) return before.id;
    const id = crypto.randomUUID();
    change({[`s:${slot}`]:JSON.stringify({id, print})});
    return id;
  }
  const sent = (slot:string) => change({[`s:${slot}`]:undefined});
  /** What a field holds now, whatever was there when the caller started. */
  const now = (name:string) => live.current[name] ?? '';
  return {fields, change, idFor, sent, now};
}
export type Typed = ReturnType<typeof useFields>;
