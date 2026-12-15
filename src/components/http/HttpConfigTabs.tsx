import type { Project } from "../../types";
import { countRequests, newEnvironment, type VarScope } from "../../http/model";
import type { HttpCollection, HttpEnvironment } from "../../http/types";
import { AuthEditor, KvTable, type VarFocus } from "./HttpFields";

interface CollectionProps {
  collection: HttpCollection;
  onChange: (c: HttpCollection) => void;
  /** Services liables (avec un port). */
  services: Project[];
  /** URL automatique {{baseUrl}} si un service est lié. */
  baseUrl: string | null;
  scope: VarScope;
  focus?: VarFocus;
}

/** Onglet « Paramètres de la collection » : nom, service lié, variables, auth. */
export function HttpCollectionTab({ collection: c, onChange, services, baseUrl, scope, focus }: CollectionProps) {
  return (
    <div className="http-config">
      <div className="http-config-section">
        <label className="http-form-row">
          <span>Nom</span>
          <input value={c.name} onChange={(e) => onChange({ ...c, name: e.target.value })} />
        </label>
        <label className="http-form-row">
          <span>Service lié</span>
          <select
            value={c.serviceId ?? ""}
            onChange={(e) => onChange({ ...c, serviceId: e.target.value || undefined })}
          >
            <option value="">Aucun</option>
            {services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.port != null ? ` (:${s.port})` : ""}
              </option>
            ))}
            {c.serviceId && !services.some((s) => s.id === c.serviceId) && (
              <option value={c.serviceId}>{c.serviceId} (introuvable)</option>
            )}
          </select>
        </label>
        <p className="muted http-hint">
          {c.serviceId ? (
            baseUrl ? (
              <>
                <code>{"{{baseUrl}}"}</code> = <code>{baseUrl}</code> — suit le port du service
                (clic droit sur la puce du port pour changer le port ou http/https).
              </>
            ) : (
              <>Le service lié n'a pas de port (réglable dans sa fiche) : <code>{"{{baseUrl}}"}</code> est indisponible.</>
            )
          ) : (
            <>
              Lier un service ajoute la variable automatique <code>{"{{baseUrl}}"}</code> (son URL locale).
            </>
          )}
        </p>
        <p className="muted http-hint">{countRequests(c.items)} requête(s).</p>
      </div>

      <div className="http-config-section">
        <h4>Variables de la collection</h4>
        <p className="muted http-hint">
          Utilisables avec <code>{"{{nom}}"}</code> ou <code>:nom</code>. Elles passent avant celles de l'environnement, et après
          celles de la requête.
        </p>
        <KvTable
          rows={c.variables}
          onChange={(variables) => onChange({ ...c, variables })}
          scope={scope}
          keyPlaceholder="Variable"
          focus={focus}
        />
      </div>

      <div className="http-config-section">
        <h4>Auth par défaut</h4>
        <p className="muted http-hint">Utilisée par les requêtes dont l'auth est « Héritée de la collection ».</p>
        <AuthEditor
          auth={c.auth.type === "inherit" ? { type: "none" } : c.auth}
          onChange={(auth) => onChange({ ...c, auth })}
          scope={scope}
          inheritLabel={null}
        />
      </div>
    </div>
  );
}

interface EnvProps {
  environments: HttpEnvironment[];
  selectedId: string | null;
  activeId?: string;
  onSelect: (id: string) => void;
  onChange: (envs: HttpEnvironment[]) => void;
  onActivate: (id: string | undefined) => void;
  scope: VarScope;
  focus?: VarFocus;
}

/** Onglet « Environnements » : liste à gauche, variables de l'environnement choisi à droite. */
export function HttpEnvironmentsTab({ environments, selectedId, activeId, onSelect, onChange, onActivate, scope, focus }: EnvProps) {
  const sel = environments.find((e) => e.id === selectedId) ?? environments[0];
  const patch = (e: HttpEnvironment) => onChange(environments.map((x) => (x.id === e.id ? e : x)));
  return (
    <div className="http-envs">
      <aside className="http-envs-list">
        {environments.map((e) => (
          <button
            key={e.id}
            className={"dbws-table" + (e.id === sel?.id ? " on" : "")}
            onClick={() => onSelect(e.id)}
          >
            <span className={"http-env-dot" + (e.id === activeId ? " on" : "")} title={e.id === activeId ? "Actif" : ""} />
            <span className="db-table-name">{e.name || "(sans nom)"}</span>
          </button>
        ))}
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => {
            const e = newEnvironment(environments.length ? "Nouvel environnement" : "local");
            onChange([...environments, e]);
            onSelect(e.id);
          }}
        >
          ＋ Environnement
        </button>
      </aside>
      {sel ? (
        <div className="http-config">
          <div className="http-config-section">
            <label className="http-form-row">
              <span>Nom</span>
              <input value={sel.name} onChange={(e) => patch({ ...sel, name: e.target.value })} />
            </label>
            <div className="http-env-actions">
              {sel.id === activeId ? (
                <button className="btn btn-sm" onClick={() => onActivate(undefined)}>
                  Désactiver
                </button>
              ) : (
                <button className="btn btn-primary btn-sm" onClick={() => onActivate(sel.id)}>
                  Utiliser cet environnement
                </button>
              )}
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  const copy = { ...newEnvironment(`${sel.name} (copie)`), variables: sel.variables.map((v) => ({ ...v })) };
                  onChange([...environments, copy]);
                  onSelect(copy.id);
                }}
              >
                Dupliquer
              </button>
              <button
                className="btn btn-ghost btn-sm http-danger"
                onClick={() => {
                  if (!confirm(`Supprimer l'environnement « ${sel.name} » ?`)) return;
                  if (sel.id === activeId) onActivate(undefined);
                  onChange(environments.filter((x) => x.id !== sel.id));
                }}
              >
                Supprimer
              </button>
            </div>
          </div>
          <div className="http-config-section">
            <h4>Variables</h4>
            <p className="muted http-hint">
              Utilisées quand l'environnement est actif, si ni la requête ni la collection ne définissent la même
              variable. Les extractions de réponse y sont écrites.
            </p>
            <KvTable
              key={sel.id}
              focus={sel.id === activeId ? focus : undefined}
              rows={sel.variables}
              onChange={(variables) => patch({ ...sel, variables })}
              scope={scope}
              keyPlaceholder="Variable"
            />
          </div>
        </div>
      ) : (
        <div className="empty">
          Aucun environnement. Créez-en un (local, recette…) pour regrouper des variables et basculer de l'un à
          l'autre depuis l'en-tête.
        </div>
      )}
    </div>
  );
}
