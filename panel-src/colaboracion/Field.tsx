import { useRef, useState, useTranslation } from '@fyso/panel';
import { typing, type Mention } from './mention';

/** Where the person writes. Typing `@` lists the bots they may mention; the keyboard moves through them from the text itself. */
export function Field({label, rows, value, all, onChange, onPick, onSend}:Readonly<{label:string; rows:number; value:string; all:Mention[]; onChange:(text:string) => void; onPick:(mention:Mention) => void; onSend:() => void}>) {
  const {t} = useTranslation(), box = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0), [active, setActive] = useState(0), [closed, setClosed] = useState(-1);
  const now = typing(value, caret, all), whole = now?.found.some(m => value.slice(now.at + 1, caret) === m.name);
  const open = now && !whole && closed !== now.at ? now : undefined, current = open ? Math.min(active, open.found.length - 1) : 0;

  function pick(mention:Mention) {
    if (!open) return;
    const after = value.slice(caret), text = `${value.slice(0, open.at)}@${mention.name}${after.startsWith(' ') ? '' : ' '}`;
    onChange(text + after); onPick(mention);
    setActive(0);
    requestAnimationFrame(() => { const at = text.length + (after.startsWith(' ') ? 1 : 0); box.current?.focus(); box.current?.setSelectionRange(at, at); setCaret(at); });
  }
  function key(event:React.KeyboardEvent) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) return onSend();
    if (!open) return;
    const steps:Record<string, () => void> = {
      ArrowDown:() => setActive((current + 1) % open.found.length), ArrowUp:() => setActive((current + open.found.length - 1) % open.found.length),
      Enter:() => pick(open.found[current]), Tab:() => pick(open.found[current]), Escape:() => setClosed(open.at),
    };
    if (event.shiftKey || event.nativeEvent.isComposing || !steps[event.key]) return;
    event.preventDefault(); steps[event.key]();
  }
  return <div className="co-grow co-field">
    {open && <ul id="co-mentions" role="listbox" aria-label={t('colab.mention.list')}>{open.found.map((m, i) =>
      <li key={m.key} id={`co-mention-${i}`} role="option" aria-selected={i === current} onMouseDown={event => { event.preventDefault(); pick(m); }}>
        <b>@{m.name}</b> <span className="co-note">{t(m.bot ? 'colab.mention.mine' : 'colab.mention.theirs')}</span></li>)}</ul>}
    <textarea ref={box} rows={rows} maxLength={8000} aria-label={label} placeholder={label} value={value} role="combobox" aria-expanded={Boolean(open)} aria-haspopup="listbox" aria-autocomplete="list"
      aria-controls={open && 'co-mentions'} aria-activedescendant={open && `co-mention-${current}`}
      onChange={event => { onChange(event.target.value); setCaret(event.target.selectionStart); setActive(0); setClosed(-1); }}
      onSelect={event => setCaret(event.currentTarget.selectionStart)} onKeyDown={key} />
  </div>;
}
