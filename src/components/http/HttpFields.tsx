import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findVars, type ColonMode, type VarScope } from "../../http/model";
import type { HttpAuth, KV } from "../../http/types";
import { useVarComplete, useVarTip, varNodes } from "./VarText";

interface VarInputProps {
  value: string;
  onChange: (v: string) => void;
  scope: VarScope;
  /** Reconnaître aussi `:variable`. */
  colon?: ColonMode;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  type?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}

/**
 * Champ texte une ligne dont les {{variables}} sont colorées (vert : connue,
 * rouge : inconnue). Une couche colorée est dessinée sous le texte saisi,
 * rendu transparent ; le défilement horizontal est synchronisé. Survoler une
 * variable affiche sa valeur actuelle.
 */
export const VarInput = memo(function VarInput({
  value,
  onChange,
  scope,
  colon,
  placeholder,
  className,
  autoFocus,
  type,
  onKeyDown,
}: VarInputProps) {
  const under = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const sync = useCallback((e: React.SyntheticEvent<HTMLInputElement>) => {
    if (under.current) under.current.scrollLeft = e.currentTarget.scrollLeft;
  }, []);
  const nodes = useMemo(
    () => (type !== "password" && findVars(value, scope, colon).length ? varNodes(value, scope, colon) : null),
    [type, value, scope, colon],
  );
  const hasVars = nodes !== null;
  const tip = useVarTip(under, scope);
  const ac = useVarComplete(field, scope, colon);
  return (
    <div className={"http-var-input " + (className ?? "")}>
      {hasVars && (
        <div ref={under} className="http-var-under" aria-hidden>
          {nodes}
        </div>
      )}
      <input
        ref={field}
        className={hasVars ? "http-var-text" : undefined}
        value={value}
        type={type}
        spellCheck={false}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(e) => {
          onChange(e.target.value);
          sync(e);
          ac.onChange(e);
        }}
        onScroll={sync}
        onKeyUp={sync}
        onSelect={sync}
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

/** Variable à mettre en évidence (Ctrl+clic) ; `n` change à chaque demande. */
export interface VarFocus {
  name: string;
  n: string;
}
/** Dernière demande traitée : revenir sur l'onglet plus tard ne doit pas la rejouer. */
let lastFocus = "";

interface KvTableProps {
  rows: KV[];
  onChange: (rows: KV[]) => void;
  scope: VarScope;
  colon?: ColonMode;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** multipart : chaque ligne peut être un fichier. */
  files?: boolean;
  onPickFile?: () => Promise<string | null>;
  focus?: VarFocus;
}

/**
 * Tableau clé / valeur façon Postman : case d'activation, ligne vide en bas
 * pour ajouter (la saisie la transforme en vraie ligne), × pour supprimer.
 */
export function KvTable({
  rows,
  onChange,
  scope,
  colon,
  keyPlaceholder = "Clé",
  valuePlaceholder = "Valeur",
  files,
  onPickFile,
  focus,
}: KvTableProps) {
  const box = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(-1);
  useEffect(() => {
    if (!focus || focus.n === lastFocus) return;
    const i = rows.findIndex((r) => r.enabled && r.key === focus.name);
    if (i < 0) return;
    lastFocus = focus.n;
    const row = box.current?.children[i];
    row?.scrollIntoView({ block: "nearest" });
    // Case, clé, valeur : le curseur va dans la valeur.
    row?.querySelectorAll("input")[2]?.focus();
    setFlash(i);
    setTimeout(() => setFlash(-1), 1600);
  }, [focus, rows]);
  const all = [...rows, { key: "", value: "", enabled: true } as KV];
  const set = (i: number, patch: Partial<KV>) => {
    if (i === rows.length) onChange([...rows, { key: "", value: "", enabled: true, ...patch }]);
    else onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  return (
    <div className="http-kv" ref={box}>
      {all.map((r, i) => {
        const ghost = i === rows.length;
        return (
          <div key={i} className={"http-kv-row" + (ghost ? " ghost" : "") + (!r.enabled ? " off" : "") + (i === flash ? " flash" : "")}>
            <input
              type="checkbox"
              checked={r.enabled}
              disabled={ghost}
              onChange={(e) => set(i, { enabled: e.target.checked })}
              title={r.enabled ? "Actif — décocher pour ignorer" : "Ignoré"}
            />
            <VarInput value={r.key} onChange={(v) => set(i, { key: v })} scope={scope} colon={colon} placeholder={keyPlaceholder} />
            {r.file ? (
              <button
                className="btn btn-sm http-kv-file"
                title={r.value || "Choisir un fichier"}
                onClick={async () => {
                  const p = await onPickFile?.();
                  if (p) set(i, { value: p });
                }}
              >
                📄 {r.value ? r.value.split(/[\\/]/).pop() : "Choisir un fichier…"}
              </button>
            ) : (
              <VarInput
                value={r.value}
                onChange={(v) => set(i, { value: v })}
                scope={scope}
                colon={colon}
                placeholder={valuePlaceholder}
              />
            )}
            {files && (
              <select
                className="http-kv-type"
                value={r.file ? "file" : "text"}
                onChange={(e) => set(i, { file: e.target.value === "file", value: "" })}
                title="Type du champ"
              >
                <option value="text">Texte</option>
                <option value="file">Fichier</option>
              </select>
            )}
            <button
              className="tab-close http-kv-del"
              style={ghost ? { visibility: "hidden" } : undefined}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
              title="Supprimer la ligne"
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}

interface AuthEditorProps {
  auth: HttpAuth;
  onChange: (a: HttpAuth) => void;
  scope: VarScope;
  /** Libellé de l'auth héritée (null = pas d'option « hériter »). */
  inheritLabel: string | null;
}

export function AuthEditor({ auth, onChange, scope, inheritLabel }: AuthEditorProps) {
  return (
    <div className="http-auth">
      <label className="http-form-row">
        <span>Type</span>
        <select value={auth.type} onChange={(e) => onChange({ ...auth, type: e.target.value as HttpAuth["type"] })}>
          {inheritLabel != null && <option value="inherit">Héritée de la collection</option>}
          <option value="none">Aucune</option>
          <option value="bearer">Bearer token</option>
          <option value="basic">Basic (utilisateur / mot de passe)</option>
        </select>
      </label>
      {auth.type === "inherit" && <p className="muted http-hint">{inheritLabel}</p>}
      {auth.type === "bearer" && (
        <label className="http-form-row">
          <span>Token</span>
          <VarInput
            value={auth.token ?? ""}
            onChange={(v) => onChange({ ...auth, token: v })}
            scope={scope}
            colon="value"
            placeholder="{{token}} ou valeur"
          />
        </label>
      )}
      {auth.type === "basic" && (
        <>
          <label className="http-form-row">
            <span>Utilisateur</span>
            <VarInput value={auth.username ?? ""} onChange={(v) => onChange({ ...auth, username: v })} scope={scope} colon="value" />
          </label>
          <label className="http-form-row">
            <span>Mot de passe</span>
            <VarInput
              value={auth.password ?? ""}
              onChange={(v) => onChange({ ...auth, password: v })}
              scope={scope}
              colon="value"
            />
          </label>
        </>
      )}
      {(auth.type === "bearer" || auth.type === "basic") && (
        <p className="muted http-hint">
          Ajoute l'en-tête <code>Authorization</code> à l'envoi (sauf s'il est déjà saisi dans les en-têtes).
        </p>
      )}
    </div>
  );
}

/** Pastille colorée de méthode HTTP. */
export function MethodBadge({ method }: { method: string }) {
  return <span className={"http-method m-" + method.toLowerCase()}>{method === "DELETE" ? "DEL" : method === "OPTIONS" ? "OPT" : method}</span>;
}
