import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useAutocomplete } from "../SqlAutocomplete";
import { completeVars, findVars, lookupVar, resolveVars, type ColonMode, type VarScope } from "../../http/model";

/** Où créer une variable inconnue. */
export type VarTarget = "request" | "collection" | "env";
export interface VarActions {
  /** Emplacements proposés ; `off` explique pourquoi l'un d'eux est indisponible. */
  targets: () => { target: VarTarget; label: string; off?: string }[];
  create: (name: string, value: string, target: VarTarget) => void;
  /** Ouvre l'écran où la variable est définie. */
  open: (name: string) => void;
}
const ActionsCtx = createContext<VarActions | null>(null);

/** Objet de contexte stable : changer d'actions ne redessine pas tous les champs. */
export function VarActionsProvider({ children, ...actions }: VarActions & { children: ReactNode }) {
  const ref = useRef<VarActions>(actions);
  ref.current = actions;
  const stable = useMemo<VarActions>(
    () => ({
      targets: () => ref.current.targets(),
      create: (...a) => ref.current.create(...a),
      open: (n) => ref.current.open(n),
    }),
    [],
  );
  return <ActionsCtx.Provider value={stable}>{children}</ActionsCtx.Provider>;
}

const SOURCE_LABEL = {
  request: "variable de la requête",
  env: "environnement actif",
  collection: "variable de la collection",
  builtin: "automatique (service lié)",
  dynamic: "dynamique",
} as const;

/** Découpe un texte en segments, les variables colorées selon leur résolution. */
export function varNodes(text: string, scope: VarScope, colon?: ColonMode, keyBase = ""): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const { at, raw, name } of findVars(text, scope, colon)) {
    if (at > last) nodes.push(text.slice(last, at));
    nodes.push(
      <span key={`${keyBase}v${at}`} data-var={name} className={"http-var " + (lookupVar(name, scope) ? "ok" : "ko")}>
        {raw}
      </span>,
    );
    last = at + raw.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

// ---------------------------------------------------------------------------
// Bulle de valeur au survol
// ---------------------------------------------------------------------------

interface Tip {
  name: string;
  x: number;
  y: number;
}

/** Délai pour rejoindre la bulle avec la souris quand elle propose une création. */
const LEAVE_MS = 300;

/**
 * Bulle affichée au survol d'une {{variable}}, et Ctrl+clic vers sa définition.
 * Le champ de saisie est au-dessus de la couche colorée (`layer`) et capte la
 * souris : on cherche donc quel segment `data-var` se trouve sous le pointeur.
 */
export function useVarTip(layer: RefObject<HTMLElement>, scope: VarScope) {
  const actions = useContext(ActionsCtx);
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  // Saisie en cours dans la bulle : elle ne se ferme plus au départ de la souris.
  const pinned = useRef(false);
  const canCreate = !!actions && !!tip && !lookupVar(tip.name, scope);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    pinned.current = false;
    setTip(null);
  }, []);
  const keep = useCallback(() => clearTimeout(timer.current), []);
  const leave = useCallback(() => {
    if (pinned.current) return;
    clearTimeout(timer.current);
    if (canCreate) timer.current = setTimeout(() => !pinned.current && setTip(null), LEAVE_MS);
    else setTip(null);
  }, [canCreate]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const varAt = (e: React.MouseEvent): Tip | null => {
    for (const el of layer.current?.querySelectorAll<HTMLElement>("[data-var]") ?? [])
      for (const r of el.getClientRects())
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom)
          return { name: el.dataset.var!, x: r.left, y: r.bottom + 6 };
    return null;
  };
  const onMouseMove = (e: React.MouseEvent<HTMLElement>) => {
    // Bouton enfoncé = sélection de texte en cours.
    const next = e.buttons === 0 ? varAt(e) : null;
    e.currentTarget.style.cursor = next && actions && (e.ctrlKey || e.metaKey) ? "pointer" : "";
    if (pinned.current) return;
    if (!next) return leave();
    clearTimeout(timer.current);
    setTip((t) => (t && t.name === next.name && t.x === next.x && t.y === next.y ? t : next));
  };
  const onMouseDown = (e: React.MouseEvent) => {
    hide();
    if (!actions || e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    const v = varAt(e);
    if (!v) return;
    e.preventDefault();
    actions.open(v.name);
  };
  return {
    handlers: { onMouseMove, onMouseLeave: leave, onMouseDown },
    hide,
    node: tip && (
      <VarTip
        key={tip.name}
        tip={tip}
        scope={scope}
        actions={actions}
        onEnter={keep}
        onLeave={leave}
        onPin={() => (pinned.current = true)}
        onClose={hide}
      />
    ),
  };
}

interface VarTipProps {
  tip: Tip;
  scope: VarScope;
  actions: VarActions | null;
  onEnter: () => void;
  onLeave: () => void;
  onPin: () => void;
  onClose: () => void;
}

function VarTip({ tip, scope, actions, onEnter, onLeave, onPin, onClose }: VarTipProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: tip.x, top: tip.y });
  const [value, setValue] = useState("");
  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(tip.x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(tip.y, window.innerHeight - r.height - 8)),
    });
  }, [tip]);
  const v = lookupVar(tip.name, scope);
  const creating = !v && !!actions;
  useEffect(() => {
    if (!creating) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    window.addEventListener("mousedown", h, true);
    return () => window.removeEventListener("mousedown", h, true);
  }, [creating, onClose]);
  const resolved = v && v.value.includes("{{") ? resolveVars(v.value, scope) : null;
  return createPortal(
    <div
      ref={ref}
      className={"http-vartip" + (creating ? " live" : "")}
      style={pos}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="http-vartip-head">
        <b>{tip.name}</b>
        <span className="muted">{v ? SOURCE_LABEL[v.source] : "inconnue"}</span>
      </div>
      {!v ? (
        <div className="http-vartip-ko">Aucune valeur : le texte sera envoyé tel quel.</div>
      ) : v.source === "dynamic" ? (
        <div className="muted">Calculée à chaque envoi.</div>
      ) : v.value === "" ? (
        <div className="muted">(vide)</div>
      ) : (
        <div className="http-vartip-val">{v.value}</div>
      )}
      {resolved != null && resolved !== v!.value && <div className="http-vartip-val">→ {resolved}</div>}
      {v && actions && v.source !== "dynamic" && <div className="http-vartip-foot muted">Ctrl+clic : ouvrir sa définition</div>}
      {creating && (
        <div className="http-vartip-new">
          <input
            value={value}
            placeholder="Valeur"
            spellCheck={false}
            onFocus={onPin}
            onChange={(e) => setValue(e.target.value)}
          />
          <span className="muted">Créer dans :</span>
          <div className="http-vartip-targets">
            {actions!.targets().map((t) => (
              <button
                key={t.target}
                className="btn btn-sm"
                disabled={!!t.off}
                title={t.off}
                onClick={() => {
                  actions!.create(tip.name, value, t.target);
                  onClose();
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

/** Autocomplétion des variables d'un champ (même liste que l'éditeur SQL). */
export function useVarComplete(
  field: RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
  scope: VarScope,
  colon?: ColonMode,
) {
  return useAutocomplete(field, (text, pos, mode) => completeVars(text, pos, mode, scope, colon), VAR_CHAR);
}
const VAR_CHAR = /[\w$À-￿.{:-]/;

// ---------------------------------------------------------------------------
// Zone de texte colorée (body)
// ---------------------------------------------------------------------------

/** Au-delà, la saisie resterait trop lente : texte brut sans coloration. */
const COLOR_MAX = 200_000;

const TOKEN_RE =
  /"(?:\\.|[^"\\\n])*"?|\{\{[^{}]+\}\}|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b|[{}[\],:]/g;
const COLON_RE = /\s*:/y;

/**
 * Coloration JSON tolérante (saisie incomplète comprise), qui reconnaît les
 * {{variables}} y compris hors guillemets — ce que highlight.js ne sait pas faire.
 */
export function jsonNodes(text: string, scope: VarScope): ReactNode[] {
  const out: ReactNode[] = [];
  // :variable hors guillemets, que l'analyse ci-dessous prendrait pour un « : ».
  const bare = new Map(findVars(text, scope, "value").filter((r) => r.raw[0] === ":").map((r) => [r.at, r]));
  let last = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const at = m.index ?? 0;
    if (at < last) continue;
    const ref = m[0] === ":" ? bare.get(at) : undefined;
    const tok = ref?.raw ?? m[0];
    if (at > last) out.push(text.slice(last, at));
    last = at + tok.length;
    if (ref || tok.startsWith("{{")) {
      out.push(...varNodes(tok, scope, "value", `${at}`));
      continue;
    }
    let cls = "punct";
    if (tok[0] === '"') {
      COLON_RE.lastIndex = last;
      cls = COLON_RE.test(text) ? "key" : "str";
    } else if (/[-\d]/.test(tok[0])) cls = "num";
    else if (/[a-z]/.test(tok[0])) cls = "lit";
    out.push(
      <span key={at} className={"http-tok-" + cls}>
        {cls === "key" || cls === "str" ? varNodes(tok, scope, "value") : tok}
      </span>,
    );
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

interface CodeAreaProps {
  value: string;
  onChange: (v: string) => void;
  scope: VarScope;
  json: boolean;
  placeholder?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}

/** Zone de texte dont la couche colorée est dessinée sous la saisie transparente. */
export const CodeArea = memo(function CodeArea({ value, onChange, scope, json, placeholder, onKeyDown }: CodeAreaProps) {
  const area = useRef<HTMLTextAreaElement>(null);
  const under = useRef<HTMLDivElement>(null);
  const colored = value !== "" && value.length <= COLOR_MAX;
  const nodes = useMemo(
    () => (colored ? (json ? jsonNodes(value, scope) : varNodes(value, scope, "value")) : null),
    [colored, json, value, scope],
  );
  const tip = useVarTip(under, scope);
  const ac = useVarComplete(area, scope, "value");
  const sync = () => {
    if (under.current && area.current) under.current.scrollTop = area.current.scrollTop;
  };
  useLayoutEffect(sync, [value, colored]);
  return (
    <div className="http-code">
      {colored && (
        <div ref={under} className="http-raw http-code-under" aria-hidden>
          {nodes}
          {/* Un saut de ligne final ne compte dans la hauteur que s'il est suivi de quelque chose. */}
          {"​"}
        </div>
      )}
      <textarea
        ref={area}
        className={"http-raw" + (colored ? " http-code-text" : "")}
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(e) => {
          onChange(e.target.value);
          ac.onChange(e);
        }}
        onScroll={() => {
          sync();
          tip.hide();
        }}
        onKeyDown={(e) => {
          tip.hide();
          if (!ac.onKeyDown(e)) onKeyDown?.(e);
        }}
        {...tip.handlers}
        onMouseDown={(e) => {
          ac.close();
          tip.handlers.onMouseDown(e);
        }}
      />
      {!ac.isOpen && tip.node}
      {ac.popup}
    </div>
  );
});
