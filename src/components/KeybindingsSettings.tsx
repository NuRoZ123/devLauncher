import { useEffect, useMemo, useState } from "react";
import {
  comboFromEvent,
  comboKeys,
  isReserved,
  RESERVED,
  setCapturing,
  type Bindable,
} from "../keybindings";
import type { Project, ProjectKind } from "../types";
import { MethodBadge } from "./http/HttpFields";
import { Segmented, SettingsIcon } from "./SettingsUI";

type Scope = "general" | "sequences" | "projects" | "requests" | "reserved";

const KIND_ICON: Record<ProjectKind, string> = {
  service: "server",
  front: "appWindow",
  package: "box",
  fullstack: "layers",
};
const KIND_COLOR: Record<ProjectKind, string> = {
  service: "#6aa0ff",
  front: "#c08cff",
  package: "#4fd6a3",
  fullstack: "#e6a94b",
};

interface Props {
  bindables: Bindable[];
  /** Projets (pour l'icône de type dans la liste). */
  projects?: Project[];
  /** id d'action → combinaison. */
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  /** Requêtes du client API connues : sinon leurs raccourcis ne sont pas dits obsolètes. */
  requestsLoaded?: boolean;
}

function Keys({ combo }: { combo: string }) {
  return (
    <span className="kb-keys">
      {comboKeys(combo).map((k, i) => (
        <kbd key={i} className="kb-key">
          {k}
        </kbd>
      ))}
    </span>
  );
}

// Onglet Réglages → Raccourcis : tableau de toutes les fonctionnalités, façon
// réglages de jeu vidéo. Clic sur la case de touche → appuyer sur la combinaison.
export function KeybindingsSettings({ bindables, projects = [], value, onChange, requestsLoaded = true }: Props) {
  const [query, setQuery] = useState("");
  const [capture, setCapture] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: string; text: string; error?: boolean } | null>(null);
  const [scope, setScope] = useState<Scope>("general");

  const labelOf = (id: string) => {
    const b = bindables.find((x) => x.id === id);
    if (!b) return id;
    return b.group === "app" || b.group === "gseq" ? b.label : `${b.groupLabel} · ${b.label}`;
  };

  // Capture d'une combinaison : écoute en phase de capture pour passer avant
  // tous les autres raccourcis (Échap global compris).
  useEffect(() => {
    if (!capture) return;
    setCapturing(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return setCapture(null);
      if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey) {
        const next = { ...value };
        delete next[capture];
        onChange(next);
        setCapture(null);
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // touche de modification seule : on attend la suite
      if (isReserved(combo)) {
        setNotice({ id: capture, text: `${combo} est réservé par l'application.`, error: true });
        return;
      }
      const next = { ...value };
      const prev = Object.keys(next).find((k) => k !== capture && next[k] === combo);
      if (prev) delete next[prev];
      next[capture] = combo;
      onChange(next);
      setNotice(prev ? { id: capture, text: `${combo} retiré de « ${labelOf(prev)} ».` } : null);
      setCapture(null);
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target as Element).closest?.(".kb-bind.capturing")) setCapture(null);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      setCapturing(false);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [capture, value, onChange]);

  // Raccourcis orphelins (projet ou action supprimés) : signalés pour nettoyage.
  const orphans = Object.keys(value).filter(
    (id) => !bindables.some((b) => b.id === id) && (requestsLoaded || !id.startsWith("http|")),
  );
  const assigned = Object.keys(value).length - orphans.length;

  const q = query.trim().toLowerCase();
  const matches = (b: Bindable) => !q || `${b.groupLabel} ${b.label} ${value[b.id] ?? ""}`.toLowerCase().includes(q);

  const general = bindables.filter((b) => b.group === "app");
  const gseqs = bindables.filter((b) => b.group === "gseq");
  // Projets, dans l'ordre d'apparition, avec leurs raccourcis.
  const projectGroups = useMemo(() => {
    const map = new Map<string, { pid: string; name: string; items: Bindable[] }>();
    for (const b of bindables) {
      if (!b.group.startsWith("p|")) continue;
      const g = map.get(b.group) ?? { pid: b.group.slice(2), name: b.groupLabel, items: [] };
      g.items.push(b);
      map.set(b.group, g);
    }
    return [...map.entries()].map(([key, g]) => ({ key, ...g }));
  }, [bindables]);

  // Requêtes du client API, par collection.
  const requests = bindables.filter((b) => b.group.startsWith("h|"));
  const requestGroups = (items: Bindable[]) =>
    [...new Set(items.map((b) => b.group))].map((g) => {
      const list = items.filter((b) => b.group === g);
      return { key: g, name: list[0].groupLabel, items: list };
    });

  const countOf = (items: Bindable[]) => items.filter((b) => value[b.id]).length;
  const [selProject, setSelProject] = useState<string | null>(null);
  const currentProject = projectGroups.find((g) => g.key === selProject) ?? projectGroups[0];

  function row(b: Bindable, label = b.label) {
    const combo = value[b.id];
    const isCap = capture === b.id;
    return (
      <div className={"kb-row" + (isCap ? " on" : "")} key={b.id}>
        <span className="kb-label">
          {b.method && <MethodBadge method={b.method} />}
          {label}
        </span>
        <button
          className={"kb-bind" + (isCap ? " capturing" : "") + (combo ? "" : " empty")}
          onClick={() => {
            setNotice(null);
            setCapture(isCap ? null : b.id);
          }}
          title="Cliquer puis appuyer sur la combinaison — Échap : annuler, Suppr : effacer"
        >
          {isCap ? <span className="kb-wait">Appuyez sur une touche…</span> : combo ? <Keys combo={combo} /> : "—"}
        </button>
        <button
          className="btn btn-ghost btn-sm kb-clear"
          disabled={!combo}
          title="Effacer ce raccourci"
          onClick={() => {
            const next = { ...value };
            delete next[b.id];
            onChange(next);
          }}
        >
          ×
        </button>
        {notice?.id === b.id && (
          <span className={"kb-notice" + (notice.error ? " error" : "")}>{notice.text}</span>
        )}
      </div>
    );
  }

  /** Carte de raccourcis avec intitulé facultatif. */
  function block(title: string | null, items: Bindable[], empty?: string, key?: string) {
    if (items.length === 0 && !empty) return null;
    return (
      <div className="kb-block" key={key ?? title ?? "block"}>
        {title && <div className="kb-block-title">{title}</div>}
        <div className="kb-card">
          {items.length === 0 ? <div className="kb-empty">{empty}</div> : items.map((b) => row(b))}
        </div>
      </div>
    );
  }

  /** Raccourcis d'un projet rangés par thème (clé après `p|<pid>|`). */
  function projectBlocks(items: Bindable[]) {
    const keyOf = (b: Bindable) => b.id.split("|").slice(2).join("|");
    const launch = items.filter((b) => ["start", "stop", "toggle"].includes(keyOf(b)));
    const actions = items.filter((b) => keyOf(b).startsWith("a|"));
    const seqs = items.filter((b) => keyOf(b).startsWith("s|"));
    const nav = items.filter((b) => !launch.includes(b) && !actions.includes(b) && !seqs.includes(b));
    return (
      <>
        {block("Lancement", launch)}
        {block("Ouvrir", nav)}
        {block("Actions", actions)}
        {block("Séquences", seqs)}
      </>
    );
  }

  const tabs: { value: Scope; label: string }[] = [
    { value: "general", label: `Général${countOf(general) ? ` · ${countOf(general)}` : ""}` },
    { value: "sequences", label: `Séquences${countOf(gseqs) ? ` · ${countOf(gseqs)}` : ""}` },
    {
      value: "projects",
      label: `Projets${countOf(projectGroups.flatMap((g) => g.items)) ? ` · ${countOf(projectGroups.flatMap((g) => g.items))}` : ""}`,
    },
    { value: "requests", label: `Requêtes API${countOf(requests) ? ` · ${countOf(requests)}` : ""}` },
    { value: "reserved", label: "Intégrés" },
  ];

  // Recherche : résultats de toutes les catégories, rangés par section.
  function searchResults() {
    const g = general.filter(matches);
    const sq = gseqs.filter(matches);
    const ps = projectGroups
      .map((pg) => ({ ...pg, items: pg.items.filter(matches) }))
      .filter((pg) => pg.items.length > 0);
    const rq = requestGroups(requests.filter(matches));
    if (g.length + sq.length + ps.length + rq.length === 0) return <div className="kb-empty">Aucune action ne correspond.</div>;
    return (
      <>
        {block("Général", g)}
        {block("Séquences générales", sq)}
        {ps.map((pg) => block(`Projet · ${pg.name}`, pg.items))}
        {rq.map((c) => block(`Requêtes API · ${c.name}`, c.items, undefined, c.key))}
      </>
    );
  }

  return (
    <div className="kb-settings">
      <div className="kb-toolbar">
        <input
          className="kb-search"
          placeholder="Rechercher une action, un projet, une touche…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
        />
        <span className="muted">{assigned} attribué(s)</span>
        {orphans.length > 0 && (
          <button
            className="btn btn-ghost btn-sm"
            title="Retirer les raccourcis dont l'action ou le projet n'existe plus"
            onClick={() => {
              const next = { ...value };
              orphans.forEach((id) => delete next[id]);
              onChange(next);
            }}
          >
            Nettoyer ({orphans.length} obsolète{orphans.length > 1 ? "s" : ""})
          </button>
        )}
        <button
          className="btn btn-ghost btn-sm"
          disabled={Object.keys(value).length === 0}
          onClick={() => {
            if (confirm("Retirer tous les raccourcis personnalisés ?")) onChange({});
          }}
        >
          Tout réinitialiser
        </button>
      </div>

      {q ? (
        searchResults()
      ) : (
        <>
          <Segmented value={scope} options={tabs} onChange={setScope} />

          {scope === "general" && (
            <>
              <p className="kb-intro">Actions de l'application, disponibles partout.</p>
              {block(null, general)}
            </>
          )}

          {scope === "sequences" && (
            <>
              <p className="kb-intro">Séquences générales, jouées sur leurs projets cibles.</p>
              {block(null, gseqs, "Aucune séquence générale. Créez-en dans Réglages → Séquences → Générales.")}
            </>
          )}

          {scope === "projects" &&
            (projectGroups.length === 0 ? (
              <div className="kb-empty">Aucun projet détecté.</div>
            ) : (
              <div className="kb-split">
                <div className="kb-plist">
                  {projectGroups.map((g) => {
                    const kind = projects.find((p) => p.id === g.pid)?.kind ?? "service";
                    const n = countOf(g.items);
                    return (
                      <button
                        key={g.key}
                        className={"kb-pitem" + (currentProject?.key === g.key ? " on" : "")}
                        onClick={() => setSelProject(g.key)}
                      >
                        <span className="kb-picon" style={{ color: KIND_COLOR[kind] }}>
                          <SettingsIcon name={KIND_ICON[kind]} size={15} />
                        </span>
                        <span className="kb-pname">{g.name}</span>
                        {n > 0 && <span className="kb-pcount">{n}</span>}
                      </button>
                    );
                  })}
                </div>
                <div className="kb-pdetail">{currentProject && projectBlocks(currentProject.items)}</div>
              </div>
            ))}

          {scope === "requests" && (
            <>
              <p className="kb-intro">Le raccourci ouvre la requête dans le client API et l'envoie aussitôt.</p>
              {requests.length
                ? requestGroups(requests).map((c) => block(c.name, c.items, undefined, c.key))
                : block(null, [], "Aucune requête enregistrée. Créez-en dans le client API (bouton « ⇄ API » en haut).")}
            </>
          )}

          {scope === "reserved" && (
            <>
              <p className="kb-intro">Raccourcis intégrés à l'application, non modifiables.</p>
              <div className="kb-card">
                {RESERVED.map((r) => (
                  <div className="kb-row kb-reserved" key={r.combo}>
                    <span className="kb-label">{r.label}</span>
                    <span className="kb-bind static">
                      <Keys combo={r.combo} />
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      <p className="muted kb-help">
        Les touches simples (sans Ctrl / Alt / Win) n'agissent pas pendant la saisie dans un champ ; les combinaisons
        avec Ctrl, Alt, Win ou une touche F fonctionnent partout.
      </p>
    </div>
  );
}
