import { memo, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useSplit } from "../../useSplit";
import { findVars, withParams, withUrl, type VarScope } from "../../http/model";
import { parseCurl, prettyJson } from "../../http/curl";
import { HTTP_METHODS, type BodyMode, type HttpCollection, type HttpMethod, type HttpRequestDef, type HttpResponseData } from "../../http/types";
import { AuthEditor, KvTable, VarInput, type VarFocus } from "./HttpFields";
import { HttpResponseView } from "./HttpResponseView";
import { CodeArea } from "./VarText";

type Sub = "params" | "headers" | "body" | "auth" | "vars" | "extract";

interface Props {
  draft: HttpRequestDef;
  onChange: (r: HttpRequestDef) => void;
  scope: VarScope;
  collection?: HttpCollection;
  sending: boolean;
  resp?: HttpResponseData;
  error?: string;
  missing?: string[];
  extracted?: { vars: Record<string, string>; target: string | null };
  extractFailed?: string[];
  onSend: () => void;
  onSave: () => void;
  onCopyCurl: () => void;
  dirty: boolean;
  saved: boolean;
  /** Ctrl+clic sur une variable de la requête : ouvre l'onglet Variables dessus. */
  focusVar?: VarFocus;
}

const BODY_MODES: { mode: BodyMode; label: string }[] = [
  { mode: "none", label: "Aucun" },
  { mode: "json", label: "JSON" },
  { mode: "text", label: "Texte" },
  { mode: "form", label: "x-www-form-urlencoded" },
  { mode: "multipart", label: "multipart/form-data" },
];

const pickFile = async () => {
  const p = await open({ multiple: false, directory: false });
  return typeof p === "string" ? p : null;
};

/** Zone de texte : Tab insère deux espaces au lieu de quitter le champ. */
function onTabIndent(e: React.KeyboardEvent<HTMLTextAreaElement>, set: (v: string) => void) {
  if (e.key !== "Tab" || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  const ta = e.currentTarget;
  const { selectionStart: s, selectionEnd: end, value } = ta;
  const next = value.slice(0, s) + "  " + value.slice(end);
  set(next);
  requestAnimationFrame(() => ta.setSelectionRange(s + 2, s + 2));
}

export const HttpRequestEditor = memo(function HttpRequestEditor(p: Props) {
  const { draft: r, onChange, scope } = p;
  const [sub, setSub] = useState<Sub>("params");
  useEffect(() => {
    if (p.focusVar) setSub("vars");
  }, [p.focusVar]);
  const split = useSplit("http-req-resp", 48, 15, 85, "y");

  const count = (l: { enabled: boolean; key: string }[]) => l.filter((x) => x.enabled && x.key).length;
  const jsonError =
    r.bodyMode === "json" && r.bodyRaw.trim() && !findVars(r.bodyRaw, scope, "value").length
      ? (() => {
          try {
            JSON.parse(r.bodyRaw);
            return null;
          } catch (e) {
            return String((e as Error).message);
          }
        })()
      : null;

  const subs: { id: Sub; label: string; n?: number }[] = [
    { id: "params", label: "Params", n: count(r.params) },
    { id: "headers", label: "En-têtes", n: count(r.headers) },
    { id: "body", label: "Body", n: r.bodyMode !== "none" ? 1 : 0 },
    { id: "auth", label: "Auth" },
    { id: "vars", label: "Variables", n: count(r.variables ?? []) },
    { id: "extract", label: "Extraire", n: count(r.extract.map((x) => ({ enabled: x.enabled, key: x.variable }))) },
  ];

  const inheritLabel = p.collection
    ? `Auth de la collection « ${p.collection.name} » : ${
        p.collection.auth.type === "bearer" ? "Bearer token" : p.collection.auth.type === "basic" ? "Basic" : "aucune"
      }.`
    : "Requête hors collection : aucune auth héritée.";

  return (
    <div className="http-editor">
      <div className="http-urlbar">
        <select
          className={"http-method-select m-" + r.method.toLowerCase()}
          value={r.method}
          onChange={(e) => onChange({ ...r, method: e.target.value as HttpMethod })}
        >
          {HTTP_METHODS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <VarInput
          className="http-url"
          value={r.url}
          onChange={(v) => {
            // Coller une commande cURL dans la barre d'URL la convertit (comme Postman).
            if (/^\s*curl(\.exe)?\s/i.test(v)) {
              try {
                const c = parseCurl(v);
                return onChange({ ...c, id: r.id, name: r.name, extract: r.extract, variables: r.variables });
              } catch {
                /* pas une commande exploitable : saisie normale */
              }
            }
            onChange(withUrl(r, v));
          }}
          scope={scope}
          colon="url"
          placeholder="{{baseUrl}}/api/ressource ou https://…"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.ctrlKey) p.onSend();
          }}
        />
        <button className="btn btn-primary http-send" onClick={p.onSend} disabled={p.sending || !r.url.trim()}>
          {p.sending ? <span className="spinner spinner-xs" /> : "Envoyer"}
        </button>
        <button
          className="btn btn-ghost"
          onClick={p.onSave}
          disabled={p.saved && !p.dirty}
          title={p.saved ? "Enregistrer (Ctrl+S)" : "Enregistrer dans une collection (Ctrl+S)"}
        >
          {p.saved ? "Enregistrer" : "Enregistrer…"}
        </button>
        <button className="btn btn-ghost" onClick={p.onCopyCurl} title="Copier en commande cURL (variables résolues)">
          cURL
        </button>
      </div>

      <div className="http-split" ref={split.ref}>
        <div className="http-req-pane" style={{ height: `${split.pct}%` }}>
          <div className="dbsub-tabs http-subtabs">
            {subs.map((s) => (
              <button key={s.id} className={"dbsub-tab" + (sub === s.id ? " on" : "")} onClick={() => setSub(s.id)}>
                {s.label}
                {!!s.n && <span className="http-count">{s.n}</span>}
              </button>
            ))}
          </div>
          <div className="http-sub-body">
            {sub === "params" && (
              <KvTable rows={r.params} onChange={(rows) => onChange(withParams(r, rows))} scope={scope} colon="url" />
            )}
            {sub === "headers" && (
              <KvTable
                rows={r.headers}
                onChange={(rows) => onChange({ ...r, headers: rows })}
                scope={scope}
                colon="value"
                keyPlaceholder="En-tête"
              />
            )}
            {sub === "body" && (
              <div className="http-body-editor">
                <div className="http-body-modes">
                  {BODY_MODES.map((m) => (
                    <label key={m.mode} className="http-radio">
                      <input
                        type="radio"
                        checked={r.bodyMode === m.mode}
                        onChange={() => onChange({ ...r, bodyMode: m.mode })}
                      />
                      {m.label}
                    </label>
                  ))}
                  {r.bodyMode === "json" && (
                    <button
                      className="btn btn-ghost btn-sm http-body-fmt"
                      onClick={() => onChange({ ...r, bodyRaw: prettyJson(r.bodyRaw) })}
                      disabled={!!jsonError}
                    >
                      Formater
                    </button>
                  )}
                </div>
                {(r.bodyMode === "json" || r.bodyMode === "text") && (
                  <>
                    <CodeArea
                      json={r.bodyMode === "json"}
                      scope={scope}
                      value={r.bodyRaw}
                      placeholder={r.bodyMode === "json" ? '{\n  "cle": "{{variable}}"\n}' : ""}
                      onChange={(v) => onChange({ ...r, bodyRaw: v })}
                      onKeyDown={(e) => onTabIndent(e, (v) => onChange({ ...r, bodyRaw: v }))}
                    />
                    {jsonError && <div className="http-notice warn">JSON invalide : {jsonError}</div>}
                  </>
                )}
                {r.bodyMode === "form" && (
                  <KvTable rows={r.form} onChange={(rows) => onChange({ ...r, form: rows })} scope={scope} colon="value" />
                )}
                {r.bodyMode === "multipart" && (
                  <KvTable
                    rows={r.multipart}
                    onChange={(rows) => onChange({ ...r, multipart: rows })}
                    scope={scope}
                    colon="value"
                    files
                    onPickFile={pickFile}
                  />
                )}
                {r.bodyMode === "none" && <p className="muted http-hint">Cette requête n'envoie pas de corps.</p>}
              </div>
            )}
            {sub === "auth" && (
              <AuthEditor
                auth={r.auth}
                onChange={(auth) => onChange({ ...r, auth })}
                scope={scope}
                inheritLabel={inheritLabel}
              />
            )}
            {sub === "vars" && (
              <div>
                <p className="muted http-hint">
                  Propres à cette requête, utilisables avec <code>{"{{nom}}"}</code> ou <code>:nom</code>. Si une variable existe à plusieurs
                  endroits, l'ordre est : requête, puis collection, puis environnement actif.
                </p>
                <KvTable
                  rows={r.variables ?? []}
                  onChange={(variables) => onChange({ ...r, variables })}
                  scope={scope}
                  keyPlaceholder="Variable"
                  focus={p.focusVar}
                />
              </div>
            )}
            {sub === "extract" && (
              <div>
                <p className="muted http-hint">
                  Après une réponse 2xx, copie une valeur dans une variable, réutilisable partout avec{" "}
                  <code>{"{{nom}}"}</code> ou <code>:nom</code>. Chemin JSON depuis la racine du corps (<code>access_token</code>, <code>user.id</code>, <code>items[0].id</code>)
                  ou en-tête (<code>header.Location</code>). Écrite dans l'environnement actif, ou dans la
                  collection si elle y est déjà définie ou si aucun environnement n'est actif.
                </p>
                <div className="http-kv">
                  {[...r.extract, { path: "", variable: "", enabled: true }].map((x, i) => {
                    const ghost = i === r.extract.length;
                    const set = (patch: Partial<typeof x>) =>
                      onChange({
                        ...r,
                        extract: ghost
                          ? [...r.extract, { ...x, ...patch }]
                          : r.extract.map((y, j) => (j === i ? { ...y, ...patch } : y)),
                      });
                    return (
                      <div key={i} className={"http-kv-row" + (ghost ? " ghost" : "") + (!x.enabled ? " off" : "")}>
                        <input
                          type="checkbox"
                          checked={x.enabled}
                          disabled={ghost}
                          onChange={(e) => set({ enabled: e.target.checked })}
                        />
                        <input
                          spellCheck={false}
                          value={x.path}
                          placeholder="Chemin (access_token)"
                          onChange={(e) => set({ path: e.target.value })}
                        />
                        <span className="http-arrow">→</span>
                        <input
                          spellCheck={false}
                          value={x.variable}
                          placeholder="Variable (token)"
                          onChange={(e) => set({ variable: e.target.value })}
                        />
                        <button
                          className="tab-close http-kv-del"
                          style={ghost ? { visibility: "hidden" } : undefined}
                          onClick={() => onChange({ ...r, extract: r.extract.filter((_, j) => j !== i) })}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="http-split-bar" onMouseDown={split.onMouseDown} />
        <div className="http-resp-pane">
          <HttpResponseView
            resp={p.resp}
            error={p.error}
            sending={p.sending}
            missing={p.missing}
            extracted={p.extracted}
            extractFailed={p.extractFailed}
          />
        </div>
      </div>
    </div>
  );
});
