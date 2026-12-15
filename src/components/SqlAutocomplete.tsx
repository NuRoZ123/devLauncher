import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Completion, CompletionItem, CompletionMode } from "../sqlComplete";

type Field = HTMLTextAreaElement | HTMLInputElement;

/** Fournit les propositions pour un texte et une position de curseur. */
export type CompletionProvider = (text: string, pos: number, mode: CompletionMode) => Completion | null;

interface OpenState extends Completion {
  index: number;
  left: number;
  top: number;
  /** Haut de la ligne du curseur : la liste s'ouvre au-dessus si la place manque en dessous. */
  lineTop: number;
}

const MIRROR_PROPS = [
  "boxSizing",
  "width",
  "height",
  "overflowX",
  "overflowY",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "fontStretch",
  "fontSize",
  "lineHeight",
  "fontFamily",
  "textAlign",
  "textTransform",
  "textIndent",
  "letterSpacing",
  "wordSpacing",
  "tabSize",
] as const;

/** Position écran du curseur dans un champ (copie invisible du champ, technique du « miroir »). */
function caretPoint(el: Field, pos: number): { left: number; top: number; bottom: number } {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const div = document.createElement("div");
  const st = div.style as unknown as Record<string, string>;
  for (const p of MIRROR_PROPS) st[p] = cs[p] as string;
  div.style.position = "absolute";
  div.style.visibility = "hidden";
  div.style.top = "0";
  div.style.left = "-9999px";
  const single = el.tagName === "INPUT";
  div.style.whiteSpace = single ? "pre" : "pre-wrap";
  div.style.overflowWrap = "break-word";
  div.textContent = el.value.slice(0, pos);
  const span = document.createElement("span");
  span.textContent = el.value.slice(pos) || ".";
  div.appendChild(span);
  document.body.appendChild(div);
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.3;
  const left = r.left + bl + span.offsetLeft - el.scrollLeft;
  const top = single ? r.top : r.top + bt + span.offsetTop - el.scrollTop;
  const bottom = single ? r.bottom : top + lh;
  div.remove();
  return { left: Math.min(Math.max(left, r.left), r.right - 8), top, bottom };
}

const KIND_GLYPH: Record<CompletionItem["kind"], string> = {
  keyword: "K",
  table: "▤",
  column: "◦",
  alias: "@",
  function: "ƒ",
  star: "*",
  "var-request": "R",
  "var-collection": "C",
  "var-env": "E",
  "var-auto": "⚙",
};

const KIND_TITLE: Record<CompletionItem["kind"], string> = {
  keyword: "Mot-clé",
  table: "Table",
  column: "Colonne",
  alias: "Alias / table de la requête",
  function: "Fonction",
  star: "Toutes les colonnes",
  "var-request": "Variable de la requête",
  "var-collection": "Variable de la collection",
  "var-env": "Variable de l'environnement actif",
  "var-auto": "Variable automatique",
};

/** Caractères qui ouvrent ou mettent à jour la liste en SQL. */
const WORD_CHAR = /[\w$À-￿.]/;

/**
 * Autocomplétion d'un champ texte : la liste suit le curseur, ↑/↓ pour choisir,
 * Tab/Entrée pour accepter, Échap pour fermer, Ctrl+Espace pour l'ouvrir.
 * Le champ reste contrôlé par son parent : l'insertion passe par
 * `execCommand("insertText")` (annulable par Ctrl+Z) et déclenche son onChange.
 * `trigger` : caractères qui ouvrent la liste pendant la saisie.
 */
export function useAutocomplete(ref: RefObject<Field | null>, provider: CompletionProvider, trigger = WORD_CHAR) {
  const [open, setOpen] = useState<OpenState | null>(null);
  const openRef = useRef<OpenState | null>(null);
  openRef.current = open;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  /** Vrai pendant une insertion : l'onChange qu'elle provoque ne recalcule pas la liste. */
  const accepting = useRef(false);

  const close = () => setOpen(null);

  const show = (mode: CompletionMode) => {
    const el = ref.current;
    if (!el || el.selectionStart !== el.selectionEnd) return close();
    const pos = el.selectionStart ?? el.value.length;
    const res = providerRef.current(el.value, pos, mode);
    if (!res) return close();
    const pt = caretPoint(el, res.from);
    const prev = openRef.current;
    // Garde la proposition choisie si elle est toujours là.
    const keep = prev ? res.items.findIndex((i) => i.label === prev.items[prev.index]?.label) : -1;
    setOpen({ ...res, index: Math.max(0, keep), left: pt.left, top: pt.bottom + 2, lineTop: pt.top });
  };

  const accept = (item: CompletionItem) => {
    const el = ref.current;
    const st = openRef.current;
    if (!el || !st) return;
    // Mot-clé : une espace après, sauf s'il y en a déjà une.
    const space = item.kind === "keyword" && !item.noSpace && !/^\s/.test(el.value.slice(st.to));
    // … et une avant s'il est collé à un symbole (« SELECT *| » → « SELECT * FROM »).
    const lead = item.kind === "keyword" && st.from > 0 && !/[\s(]/.test(el.value[st.from - 1]);
    const text = (lead ? " " : "") + item.insert + (space ? " " : "");
    el.focus();
    el.setSelectionRange(st.from, st.to);
    accepting.current = true;
    const ok = document.execCommand("insertText", false, text);
    accepting.current = false;
    if (!ok) {
      // Repli : remplacement direct (perd l'historique d'annulation).
      el.setRangeText(text, st.from, st.to, "end");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const caret = st.from + text.length - (item.caretBack ?? 0);
    el.setSelectionRange(caret, caret);
    setOpen(null);
    // Après un mot-clé, la suite logique est proposée d'elle-même.
    if (item.reopen) requestAnimationFrame(() => show("space"));
  };

  /** À appeler depuis l'onChange du champ (après la mise à jour de la valeur). */
  const onChange = (e: { nativeEvent: Event }) => {
    if (accepting.current) return;
    const ne = e.nativeEvent as InputEvent;
    const type = ne.inputType ?? "";
    if (type === "insertText" && ne.data) {
      const ch = ne.data.slice(-1);
      if (trigger.test(ch)) show("typed");
      else if (ch === " ") show("space");
      else close();
    } else if (type.startsWith("delete") && openRef.current) show("typed");
    else close();
  };

  /** À appeler en tête de l'onKeyDown du champ : true = touche consommée. */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (e.key === " " && e.ctrlKey) {
      e.preventDefault();
      show("manual");
      return true;
    }
    const st = openRef.current;
    if (!st) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = st.items.length;
      const index = (st.index + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      setOpen({ ...st, index });
      return true;
    }
    if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const n = st.items.length;
      const index = Math.max(0, Math.min(n - 1, st.index + (e.key === "PageDown" ? 8 : -8)));
      setOpen({ ...st, index });
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // ferme la liste sans réduire l'espace BDD
      close();
      return true;
    }
    if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey)) {
      const item = st.items[st.index];
      // Entrée sur un mot déjà complet : retour à la ligne normal.
      const done = item.kind.startsWith("var-")
        ? ref.current?.value.slice(st.from, st.to) === item.insert
        : item.label.toLowerCase() === st.prefix.toLowerCase();
      if (e.key === "Enter" && done) {
        close();
        return false;
      }
      e.preventDefault();
      accept(item);
      return true;
    }
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) close();
    return false;
  };

  // Fermeture quand le champ perd le focus ou défile, ou que la fenêtre change.
  useEffect(() => {
    if (!open) return;
    const el = ref.current;
    const onBlur = () => close();
    window.addEventListener("resize", onBlur);
    el?.addEventListener("blur", onBlur);
    el?.addEventListener("scroll", onBlur);
    return () => {
      window.removeEventListener("resize", onBlur);
      el?.removeEventListener("blur", onBlur);
      el?.removeEventListener("scroll", onBlur);
    };
  }, [open !== null]);

  const popup = open ? (
    <CompletionList
      state={open}
      onPick={(i) => accept(open.items[i])}
      onHover={(i) => setOpen({ ...open, index: i })}
    />
  ) : null;

  return { onKeyDown, onChange, close, popup, isOpen: open !== null };
}

function CompletionList({
  state,
  onPick,
  onHover,
}: {
  state: OpenState;
  onPick: (i: number) => void;
  onHover: (i: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: state.left, top: state.top });

  // Reste dans la fenêtre : au-dessus de la ligne si la place manque en dessous.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const h = el.offsetHeight;
    const w = el.offsetWidth;
    const top = state.top + h > window.innerHeight - 8 ? Math.max(8, state.lineTop - h - 2) : state.top;
    const left = Math.max(8, Math.min(state.left, window.innerWidth - w - 8));
    setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
  }, [state.left, state.top, state.lineTop, state.items.length]);

  // Garde l'élément choisi visible.
  useEffect(() => {
    const el = listRef.current?.children[state.index] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [state.index]);

  return createPortal(
    <div
      ref={listRef}
      className="sqlac"
      style={{ left: pos.left, top: pos.top }}
      // Garde le focus dans le champ.
      onMouseDown={(e) => e.preventDefault()}
    >
      {state.items.map((it, i) => (
        <div
          key={`${it.kind}:${it.label}`}
          className={"sqlac-item" + (i === state.index ? " on" : "")}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(i)}
        >
          <span className={`sqlac-ico sqlac-${it.kind}`} title={KIND_TITLE[it.kind]}>
            {KIND_GLYPH[it.kind]}
          </span>
          <span className="sqlac-label">
            <b>{it.label.slice(0, matchLen(it.label, state.prefix))}</b>
            {it.label.slice(matchLen(it.label, state.prefix))}
          </span>
          {it.detail && <span className="sqlac-detail">{it.detail}</span>}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** Longueur du préfixe tapé en tête du libellé (surligné en gras). */
const matchLen = (label: string, prefix: string) =>
  prefix && label.toLowerCase().startsWith(prefix.toLowerCase()) ? prefix.length : 0;
