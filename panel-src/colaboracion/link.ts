import { useEffect } from '@fyso/panel';

const HERE = '#/extensions/biz/colaboracion', ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The thread the panel's address names (`#/extensions/biz/colaboracion?hilo=<id>`), taken off it: a reload then keeps the
 * person where they are, and the same link works again. None beside a conversation, where the address is the conversation's.
 */
function take():string|undefined {
  try {
    const {location, history} = window.top ?? window, [path, query] = location.hash.split('?');
    const id = path === HERE ? new URLSearchParams(query).get('hilo') : null;
    if (id === null) return undefined;
    history.replaceState(history.state, '', HERE);
    return ID.test(id) ? id : undefined;
  } catch { return undefined; }
}

/** Opens the thread a link names, when the page loads and whenever the address changes. */
export function useLink(open:(id:string) => void) {
  useEffect(() => {
    const follow = () => { const id = take(); if (id) open(id); };
    follow();
    let top:Window = window;
    try { if (window.top?.location.origin === location.origin) top = window.top; } catch { /* not framed by the panel */ }
    top.addEventListener('hashchange', follow);
    return () => top.removeEventListener('hashchange', follow);
  }, []);
}
