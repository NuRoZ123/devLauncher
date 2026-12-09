import { useState } from "react";
import type { ActionDef } from "../types";
import { ColorPicker } from "./ColorPicker";
import { EditField, ListRow, Switch } from "./SettingsUI";

interface Props {
  actions: ActionDef[];
  colors: Record<string, string>;
  onChange: (next: ActionDef[]) => void;
  onColor: (id: string, color: string) => void;
}

/** Pastille de couleur d'une action (gris si aucune couleur). */
function ColorDot({ color }: { color?: string }) {
  return <span className="plist-dot" style={{ background: color ?? "var(--border)" }} />;
}

/**
 * Actions personnalisées : une ligne lisible par action (nom + commande),
 * un clic déplie l'édition (nom, commande, couleur, visibilité, suppression).
 */
export function CustomActionManager({ actions, colors, onChange, onColor }: Props) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [command, setCommand] = useState("");

  function add() {
    const l = label.trim();
    const c = command.trim();
    if (!l || !c) return;
    onChange([...actions, { id: `custom-${Date.now()}`, label: l, command: c, kind: "bash" }]);
    setLabel("");
    setCommand("");
    setAdding(false);
  }

  function update(id: string, patch: Partial<ActionDef>) {
    onChange(actions.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }

  const newForm = (
    <div className="plist-editor plist-new">
      <EditField label="Nom">
        <input autoFocus value={label} placeholder="ex. Lint" onChange={(e) => setLabel(e.target.value)} />
      </EditField>
      <EditField label="Commande">
        <input
          className="plist-mono-input"
          value={command}
          placeholder="ex. npm run lint"
          spellCheck={false}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
            if (e.key === "Escape") setAdding(false);
          }}
        />
      </EditField>
      <div className="plist-editor-actions">
        <button className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>
          Annuler
        </button>
        <button className="btn btn-primary btn-sm" disabled={!label.trim() || !command.trim()} onClick={add}>
          Ajouter
        </button>
      </div>
    </div>
  );

  return (
    <>
      <div className="psources-toolbar">
        <button className="btn btn-primary" disabled={adding} onClick={() => setAdding(true)}>
          + Nouvelle action
        </button>
      </div>
      <div className="prefs-card">
        <div className="plist">
          {adding && newForm}
          {actions.length === 0 && !adding && (
            <p className="plist-empty">
              Aucune action personnalisée. Elles apparaîtront dans le menu Actions et dans les séquences.
            </p>
          )}

          {actions.map((a) => (
            <ListRow
              key={a.id}
              leading={<ColorDot color={colors[a.id]} />}
              title={
                <>
                  <span style={colors[a.id] ? { color: colors[a.id] } : undefined}>{a.label || "Sans nom"}</span>
                  {a.hidden && <span className="plist-tag">séquences seulement</span>}
                </>
              }
              subtitle={<span className="plist-mono">$ {a.command}</span>}
              open={openId === a.id}
              onToggle={() => setOpenId((o) => (o === a.id ? null : a.id))}
              editor={
                <>
                  <div className="plist-fields-row">
                    <EditField label="Couleur">
                      <ColorPicker value={colors[a.id]} onChange={(c) => onColor(a.id, c)} />
                    </EditField>
                    <EditField label="Nom">
                      <input value={a.label} onChange={(e) => update(a.id, { label: e.target.value })} />
                    </EditField>
                  </div>
                  <EditField label="Commande">
                    <input
                      className="plist-mono-input"
                      value={a.command}
                      spellCheck={false}
                      onChange={(e) => update(a.id, { command: e.target.value })}
                    />
                  </EditField>
                  <label className="plist-switch-line">
                    <span>Afficher dans le menu Actions des projets</span>
                    <Switch checked={!a.hidden} onChange={(v) => update(a.id, { hidden: !v })} />
                  </label>
                  <div className="plist-editor-actions">
                    <button
                      className="btn btn-ghost btn-sm menu-danger"
                      onClick={() => onChange(actions.filter((x) => x.id !== a.id))}
                    >
                      Supprimer l'action
                    </button>
                  </div>
                </>
              }
            />
          ))}
        </div>
      </div>
    </>
  );
}
