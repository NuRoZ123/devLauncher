import { useState } from "react";

/** Liste éditable de motifs de branches : puces supprimables + saisie d'un nouveau motif. */
export function BranchPatternList({
  value,
  defaults,
  onChange,
}: {
  value: string[];
  defaults: string[];
  onChange: (next: string[]) => void;
}) {
  const [input, setInput] = useState("");
  const candidate = input.trim();
  const duplicate = value.some((v) => v.toLowerCase() === candidate.toLowerCase());
  const isDefault = value.length === defaults.length && value.every((v, i) => v === defaults[i]);

  const add = () => {
    if (!candidate || duplicate) return;
    onChange([...value, candidate]);
    setInput("");
  };

  return (
    <div className="pattern-list">
      <div className="pattern-chips">
        {value.length === 0 && <span className="muted">Aucune branche protégée.</span>}
        {value.map((p) => (
          <span key={p} className="chip pattern-chip">
            <code>{p}</code>
            <button
              type="button"
              className="pattern-chip-x"
              title={`Retirer « ${p} »`}
              onClick={() => onChange(value.filter((v) => v !== p))}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <div className="pattern-add">
        <input
          value={input}
          placeholder="Nouvelle branche ou motif (ex. hotfix/*)"
          spellCheck={false}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="btn" disabled={!candidate || duplicate} onClick={add}>
          Ajouter
        </button>
        {!isDefault && (
          <button type="button" className="btn btn-ghost" onClick={() => onChange([...defaults])}>
            Valeurs par défaut
          </button>
        )}
      </div>
      {duplicate && <small className="muted">« {candidate} » est déjà dans la liste.</small>}
    </div>
  );
}
