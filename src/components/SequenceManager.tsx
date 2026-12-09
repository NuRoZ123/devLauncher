import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { arrayMove } from "@dnd-kit/sortable";
import type { ActionDef, Project, ProjectKind, Sequence } from "../types";
import { isSequenceValid, resolveStep, seqRef } from "../sequences";
import { ColorPicker } from "./ColorPicker";
import { EditField, ListRow } from "./SettingsUI";
import { SortableItem, SortableList } from "./SortableList";

interface Props {
  sequences: Sequence[];
  mode: "project" | "general";
  projects: Project[];
  actions: ActionDef[];
  onChange: (next: Sequence[]) => void;
}

const KIND_LABEL: Record<ProjectKind, string> = {
  service: "service",
  front: "front",
  package: "package",
  fullstack: "full-stack",
};

export function SequenceManager({ sequences, mode, projects, actions, onChange }: Props) {
  const [newName, setNewName] = useState("");
  const isGeneral = mode === "general";
  const list = sequences.filter((s) => !!s.global === isGeneral);
  // Séquences (par projet) référençables comme étape d'une séquence générale.
  const refSequences = sequences.filter((s) => !s.global);

  function update(id: string, patch: Partial<Sequence>) {
    onChange(sequences.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }

  function addSequence() {
    const name = newName.trim();
    if (!name) return;
    const seq: Sequence = {
      id: `seq-${Date.now()}`,
      name,
      actionIds: [],
      global: isGeneral,
      ...(isGeneral ? { targets: [] } : {}),
    };
    onChange([...sequences, seq]);
    setNewName("");
    setAdding(false);
    setOpenId(seq.id);
  }

  // Identifiants stables des étapes (une même action peut figurer deux fois) :
  // ils suivent chaque étape quand on la déplace, sinon les contenus s'échangent
  // entre positions fixes et l'animation de dépôt « clignote ».
  const stepKeysRef = useRef<Record<string, string[]>>({});
  const keySeq = useRef(0);
  const newKey = () => `step-${keySeq.current++}`;
  function stepKeys(seq: Sequence): string[] {
    let k = stepKeysRef.current[seq.id];
    if (!k || k.length !== seq.actionIds.length) {
      // Changement venu d'ailleurs (ou premier rendu) : nouvelles clés.
      k = seq.actionIds.map(newKey);
      stepKeysRef.current[seq.id] = k;
    }
    return k;
  }

  /** Réordonne les étapes d'une séquence (glisser-déposer). */
  function moveStep(seq: Sequence, from: number, to: number) {
    stepKeysRef.current[seq.id] = arrayMove(stepKeys(seq), from, to);
    update(seq.id, { actionIds: arrayMove(seq.actionIds, from, to) });
  }

  function addStep(seq: Sequence, ref: string) {
    stepKeysRef.current[seq.id] = [...stepKeys(seq), newKey()];
    update(seq.id, { actionIds: [...seq.actionIds, ref] });
  }

  function removeStep(seq: Sequence, i: number) {
    stepKeysRef.current[seq.id] = stepKeys(seq).filter((_, k) => k !== i);
    update(seq.id, { actionIds: seq.actionIds.filter((_, k) => k !== i) });
  }

  /** Réordonne les séquences affichées (indices dans `list`), en place dans le tableau complet. */
  function moveSequence(from: number, to: number) {
    const a = sequences.indexOf(list[from]);
    const b = sequences.indexOf(list[to]);
    if (a !== -1 && b !== -1) onChange(arrayMove(sequences, a, b));
  }

  function toggleTarget(seq: Sequence, pid: string) {
    const t = new Set(seq.targets ?? []);
    if (t.has(pid)) t.delete(pid);
    else t.add(pid);
    update(seq.id, { targets: [...t] });
  }

  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  function summary(s: Sequence) {
    if (s.actionIds.length === 0) return "Aucune étape";
    const labels = s.actionIds.map((r) => resolveStep(r, actions, sequences).label);
    const steps = labels.length > 4 ? [...labels.slice(0, 4), "…"] : labels;
    return steps.join("  →  ");
  }

  function editor(s: Sequence) {
    const allChecked = (s.targets?.length ?? 0) === projects.length && projects.length > 0;
    const stepIds = stepKeys(s);
    return (
      <>
        <div className="plist-fields-row">
          <EditField label="Couleur">
            <ColorPicker value={s.color} onChange={(c) => update(s.id, { color: c || undefined })} />
          </EditField>
          <EditField label="Nom">
            <input value={s.name} onChange={(e) => update(s.id, { name: e.target.value })} />
          </EditField>
        </div>

        <div className="plist-field">
          <span>Étapes</span>
          <div className="seq-steps">
            <SortableList ids={stepIds} onMove={(from, to) => moveStep(s, from, to)}>
              {s.actionIds.map((ref, i) => {
                const step = resolveStep(ref, actions, sequences);
                return (
                  <SortableItem key={stepIds[i]} id={stepIds[i]}>
                    {(handle) => (
                      <div className={"seq-step" + (step.valid ? "" : " seq-step-invalid")}>
                        {handle}
                        <span className="seq-step-num">{i + 1}</span>
                        <span className="seq-step-label" style={{ color: step.valid ? step.color : undefined }}>
                          {step.kind === "sequence" && <span className="seq-step-ico">⛓ </span>}
                          {step.label}
                          {!step.valid && (
                            <span className="seq-step-warn">
                              {" "}
                              — {step.kind === "sequence" ? "séquence" : "action"} supprimée
                            </span>
                          )}
                        </span>
                        <button
                          className="icon-btn"
                          title="Retirer l'étape"
                          onClick={() => removeStep(s, i)}
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </SortableItem>
                );
              })}
            </SortableList>
            <StepPicker
              actions={actions}
              sequences={isGeneral ? refSequences : []}
              onPick={(ref) => addStep(s, ref)}
            />
          </div>
        </div>

        {isGeneral && (
          <div className="plist-field">
            <span className="seq-targets-label">
              Projets cibles
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => update(s.id, { targets: allChecked ? [] : projects.map((p) => p.id) })}
              >
                {allChecked ? "Tout décocher" : "Tout cocher"}
              </button>
            </span>
            {projects.length === 0 ? (
              <p className="plist-hint">Aucun projet (scannez d'abord).</p>
            ) : (
              <div className="target-chips">
                {projects.map((p) => {
                  const on = s.targets?.includes(p.id) ?? false;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={"target-chip" + (on ? " on" : "")}
                      title={KIND_LABEL[p.kind]}
                      onClick={() => toggleTarget(s, p.id)}
                    >
                      {on ? "✓ " : ""}
                      {p.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="plist-editor-actions">
          <button
            className="btn btn-ghost btn-sm menu-danger"
            onClick={() => onChange(sequences.filter((x) => x.id !== s.id))}
          >
            Supprimer la séquence
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="psources-toolbar">
        <button className="btn btn-primary" disabled={adding} onClick={() => setAdding(true)}>
          + Nouvelle séquence
        </button>
      </div>
      <div className="prefs-card">
        <div className="plist">
          {adding && (
            <div className="plist-editor plist-new">
              <EditField label={isGeneral ? "Nom de la séquence générale" : "Nom de la séquence"}>
                <input
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addSequence();
                    if (e.key === "Escape") setAdding(false);
                  }}
                />
              </EditField>
              <div className="plist-editor-actions">
                <button className="btn btn-ghost btn-sm" onClick={() => setAdding(false)}>
                  Annuler
                </button>
                <button className="btn btn-primary btn-sm" disabled={!newName.trim()} onClick={addSequence}>
                  Créer
                </button>
              </div>
            </div>
          )}
          {list.length === 0 && !adding && <p className="plist-empty">Aucune séquence ici.</p>}

          <SortableList ids={list.map((s) => s.id)} onMove={moveSequence}>
            {list.map((s) => {
              const valid = isSequenceValid(s, actions, sequences);
              const n = s.actionIds.length;
              return (
                <SortableItem key={s.id} id={s.id} className="plist-sortable">
                  {(handle) => (
                    <ListRow
                      leading={
                        <span className="plist-handle-dot">
                          {handle}
                          <span className="plist-dot" style={{ background: s.color ?? "var(--border)" }} />
                        </span>
                      }
                      title={
                        <>
                          <span style={s.color ? { color: s.color } : undefined}>{s.name || "Sans nom"}</span>
                          <span className="plist-tag">
                            {n} étape{n > 1 ? "s" : ""}
                          </span>
                          {isGeneral && (
                            <span className="plist-tag">
                              {s.targets?.length ?? 0} cible{(s.targets?.length ?? 0) > 1 ? "s" : ""}
                            </span>
                          )}
                          {!valid && (
                            <span
                              className="plist-tag warn"
                              title="Une action ou séquence de cette séquence a été supprimée"
                            >
                              ⚠ invalide
                            </span>
                          )}
                        </>
                      }
                      subtitle={summary(s)}
                      open={openId === s.id}
                      onToggle={() => setOpenId((o) => (o === s.id ? null : s.id))}
                      editor={editor(s)}
                    />
                  )}
                </SortableItem>
              );
            })}
          </SortableList>
        </div>
      </div>
    </>
  );
}

/**
 * Bouton « + Ajouter une étape » ouvrant un menu au style de l'appli (au lieu
 * d'une liste déroulante native), avec recherche. Positionné en `fixed` : la
 * carte parente coupe ce qui dépasse.
 */
function StepPicker({
  actions,
  sequences,
  onPick,
}: {
  actions: ActionDef[];
  sequences: Sequence[];
  onPick: (ref: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  // Place le menu sous le bouton, ou au-dessus s'il manque de place en bas.
  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    if (below >= 260 || below >= above) setPos({ left: r.left, top: r.bottom + 5, maxHeight: Math.min(380, below) });
    else setPos({ left: r.left, bottom: window.innerHeight - r.top + 5, maxHeight: Math.min(380, above) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onScroll = (e: Event) => {
      if (!popRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  const fActions = actions.filter((a) => a.label.toLowerCase().includes(q));
  const fSeqs = sequences.filter((x) => x.name.toLowerCase().includes(q));
  const pick = (ref: string) => {
    onPick(ref);
    setOpen(false);
    setQuery("");
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={"seq-addstep-btn" + (open ? " open" : "")}
        onClick={() => setOpen((o) => !o)}
      >
        + Ajouter une étape
      </button>
      {open && pos && (
        <div
          ref={popRef}
          className="dropdown-menu step-picker"
          style={{
            position: "fixed",
            left: pos.left,
            right: "auto",
            top: pos.top ?? "auto",
            bottom: pos.bottom ?? "auto",
            maxHeight: pos.maxHeight,
          }}
        >
          <input
            autoFocus
            className="step-picker-search"
            placeholder="Rechercher une action…"
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (fActions[0]) pick(fActions[0].id);
                else if (fSeqs[0]) pick(seqRef(fSeqs[0].id));
              }
            }}
          />
          <div className="step-picker-list">
            {fActions.length > 0 && <div className="menu-label">Actions</div>}
            {fActions.map((a) => (
              <button
                key={a.id}
                className="menu-item"
                style={a.color ? ({ "--item-color": a.color } as React.CSSProperties) : undefined}
                onClick={() => pick(a.id)}
              >
                {a.label}
              </button>
            ))}
            {fSeqs.length > 0 && <div className="menu-label">Séquences</div>}
            {fSeqs.map((x) => (
              <button
                key={x.id}
                className="menu-item"
                style={x.color ? ({ "--item-color": x.color } as React.CSSProperties) : undefined}
                onClick={() => pick(seqRef(x.id))}
              >
                ⛓ {x.name}
              </button>
            ))}
            {fActions.length === 0 && fSeqs.length === 0 && <div className="step-picker-empty">Aucun résultat</div>}
          </div>
        </div>
      )}
    </>
  );
}
