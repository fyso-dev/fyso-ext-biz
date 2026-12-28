import { useState } from '@fyso/panel';

/** What the person typed, by field. It lives in this tab until it is sent: a new read, a reload or closing the column keep it. */
export type Fields = Record<string, string>;
const KEY = 'biz.colaboracion.fields';

function kept():Fields {
  try {
    const value:unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
  } catch { return {}; }
}

export function useFields() {
  const [fields, setFields] = useState<Fields>(kept);
  /** Set some fields; an undefined one is forgotten. `drop` forgets every field whose name starts so. */
  function change(changes:Record<string, string|undefined>, drop?:string) {
    setFields(before => {
      const next:Fields = {};
      for (const [key, value] of Object.entries({...before, ...changes})) if (value !== undefined && !(drop && key.startsWith(drop) && !(key in changes))) next[key] = value;
      try { sessionStorage.setItem(KEY, JSON.stringify(next)); } catch { /* this visit only */ }
      return next;
    });
  }
  return {fields, change};
}
export type Change = ReturnType<typeof useFields>['change'];

const sending = new Map<string, {id:string; print:string}>();
/**
 * The id of what is about to be sent. Trying again the same text keeps it, so a message whose answer was lost is not
 * written twice; another text is another message.
 */
export function idFor(slot:string, content:unknown):string {
  const print = JSON.stringify(content), before = sending.get(slot);
  if (before?.print === print) return before.id;
  const id = crypto.randomUUID();
  sending.set(slot, {id, print});
  return id;
}
export const sent = (slot:string) => { sending.delete(slot); };
