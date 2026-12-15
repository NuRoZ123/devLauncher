import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, pickFolder } from "../api";
import { samePath } from "../paths";
import { canHavePort, detectedPort, isDefaultServiceUrl, parsePort, serviceUrlFor } from "../serviceUrl";
import type { Project, ProjectKind, ProjectSource, ServiceUrl } from "../types";
import { EditField, IconButton, Segmented, SettingsIcon, Switch } from "./SettingsUI";

const KINDS: ProjectKind[] = ["service", "front", "package", "fullstack"];
const KIND_LABEL: Record<ProjectKind, string> = {
  service: "Service",
  front: "Front",
  package: "Package",
  fullstack: "Full-stack",
};
const KIND_COLOR: Record<ProjectKind, string> = {
  service: "#6aa0ff",
  front: "#c08cff",
  package: "#4fd6a3",
  fullstack: "#e6a94b",
};
/** Icône par type : seul un dossier parent porte une icône de dossier. */
const KIND_ICON: Record<ProjectKind | "ignored", string> = {
  service: "server",
  front: "appWindow",
  package: "box",
  fullstack: "layers",
  ignored: "ban",
};
const PARENT_COLOR = "#e3b341";
const KIND_OPTIONS = KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }));

interface Props {
  sources: ProjectSource[];
  onChange: (sources: ProjectSource[]) => void;
  /** Projets scannés : permettent de régler l'URL d'un service / front depuis l'arbre. */
  projects?: Project[];
  urls?: Record<string, ServiceUrl>;
  onUrlChange?: (pid: string, v: ServiceUrl, debounce?: boolean) => void;
  /** Commande de démarrage par défaut, et exceptions par projet (id → commande). */
  startCommand?: string;
  commandOverrides?: Record<string, string>;
  /** `null` = retire l'exception (le projet revient à la commande par défaut). */
  onCommandChange?: (pid: string, cmd: string | null, debounce?: boolean) => void;
  onCommandBlur?: () => void;
  /** Services déclarés sans base, et services dont la connexion BDD est configurée. */
  dbDisabled?: Record<string, boolean>;
  dbConfigured?: (pid: string) => boolean;
  onDbToggle?: (pid: string, enabled: boolean) => void;
  /** Si fourni, un clic sur un projet scanné ouvre sa fiche complète au lieu du panneau. */
  onOpenProject?: (p: Project) => void;
}

function genId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `src-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Nom de dossier (dernier segment du chemin), séparateurs Windows ou POSIX. */
function basename(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

const joinPath = (dir: string, name: string) => dir.replace(/[\\/]+$/, "") + "\\" + name;

/** Élément sélectionné dans l'arbre. */
type Sel =
  | { kind: "source"; srcId: string }
  | { kind: "child"; srcId: string; child: string }
  | { kind: "sub"; srcId: string; projectId: string };

const selKey = (s: Sel | null) =>
  !s ? "" : s.kind === "source" ? `s:${s.srcId}` : s.kind === "child" ? `c:${s.srcId}:${s.child}` : `p:${s.srcId}:${s.projectId}`;

/**
 * Sources de projets présentées comme un explorateur de fichiers : dossiers parents
 * dépliables, projets en feuilles. Un clic sur un élément ouvre ses réglages
 * (type, commande de démarrage, URL locale, base de données) dans le panneau de droite.
 * Réutilisé à la première configuration (Setup) et dans les Réglages.
 */
export function ProjectSources({
  sources,
  onChange,
  projects = [],
  urls = {},
  onUrlChange,
  startCommand = "",
  commandOverrides = {},
  onCommandChange,
  onCommandBlur,
  dbDisabled = {},
  dbConfigured,
  onDbToggle,
  onOpenProject,
}: Props) {
  // Sous-dossiers détectés, par id de source « parent » (undefined = pas encore chargé).
  const [subdirs, setSubdirs] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  // Dossiers repliés (tout est déplié par défaut).
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState<Sel | null>(null);

  const loadSubdirs = useCallback(async (src: ProjectSource) => {
    setLoading((l) => ({ ...l, [src.id]: true }));
    try {
      const names = await api.listSubdirs(src.path);
      setSubdirs((s) => ({ ...s, [src.id]: names }));
    } catch {
      setSubdirs((s) => ({ ...s, [src.id]: [] }));
    } finally {
      setLoading((l) => ({ ...l, [src.id]: false }));
    }
  }, []);

  // Charge les sous-dossiers de chaque source parent pas encore analysée.
  useEffect(() => {
    for (const src of sources) {
      if (src.mode === "parent" && subdirs[src.id] === undefined && !loading[src.id]) {
        void loadSubdirs(src);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources]);

  // La sélection disparaît si sa source a été retirée.
  useEffect(() => {
    if (sel && !sources.some((s) => s.id === sel.srcId)) setSel(null);
  }, [sources, sel]);

  const update = (id: string, patch: Partial<ProjectSource>) =>
    onChange(sources.map((s) => (s.id === id ? { ...s, ...patch } : s)));

  const remove = (id: string) => onChange(sources.filter((s) => s.id !== id));

  const addSingle = async () => {
    const p = await pickFolder("Choisir un projet");
    if (!p) return;
    const id = genId();
    onChange([...sources, { id, path: p, mode: "single", type: "service" }]);
    setSel({ kind: "source", srcId: id });
  };

  const addParent = async () => {
    const p = await pickFolder("Choisir un dossier parent");
    if (!p) return;
    const id = genId();
    onChange([...sources, { id, path: p, mode: "parent", defaultType: "service", overrides: {} }]);
    setSel({ kind: "source", srcId: id });
  };

  // "" = suit le type par défaut (pas d'exception) ; sinon type précis ou "ignored".
  const setChildType = (src: ProjectSource, child: string, value: ProjectKind | "ignored" | "") => {
    const overrides = { ...(src.overrides ?? {}) };
    if (value === "") delete overrides[child];
    else overrides[child] = value;
    update(src.id, { overrides });
  };

  const toggle = (id: string) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const projectAt = (path: string) => projects.find((p) => samePath(p.path, path));
  const childKind = (src: ProjectSource, child: string): ProjectKind | "ignored" =>
    src.overrides?.[child] ?? src.defaultType ?? "service";

  // ------------------------------------------------------------------ Arbre

  /** Projet scanné correspondant à un élément de l'arbre (hors parent full-stack). */
  function projectOf(me: Sel): Project | undefined {
    const src = sources.find((x) => x.id === me.srcId);
    if (!src) return undefined;
    let p: Project | undefined;
    if (me.kind === "source") p = src.mode === "single" ? projectAt(src.path) : undefined;
    else if (me.kind === "child") p = childKind(src, me.child) === "ignored" ? undefined : projectAt(joinPath(src.path, me.child));
    else p = projects.find((x) => x.id === me.projectId);
    return p && p.kind !== "fullstack" ? p : undefined;
  }

  /** Clic sur un élément : fiche complète pour un projet (si disponible), sinon panneau. */
  function activate(me: Sel) {
    const p = onOpenProject ? projectOf(me) : undefined;
    if (p) onOpenProject!(p);
    // Re-cliquer l'élément sélectionné referme le panneau.
    else setSel((cur) => (selKey(cur) === selKey(me) ? null : me));
  }

  function node({
    key,
    depth,
    sel: me,
    icon,
    color,
    name,
    meta,
    expandable,
    expanded,
    onToggle,
    dim,
  }: {
    key?: string;
    depth: number;
    sel: Sel;
    icon: string;
    color: string;
    name: string;
    meta?: ReactNode;
    expandable?: boolean;
    expanded?: boolean;
    onToggle?: () => void;
    dim?: boolean;
  }) {
    const on = selKey(sel) === selKey(me);
    return (
      <div
        key={key}
        className={"ptree-node" + (on ? " on" : "") + (dim ? " dim" : "")}
        style={{ paddingLeft: 10 + depth * 22 }}
        role="treeitem"
        aria-selected={on}
        aria-expanded={expandable ? expanded : undefined}
        tabIndex={0}
        onClick={() => activate(me)}
        onDoubleClick={() => expandable && onToggle?.()}
        onKeyDown={(e) => {
          if (e.key === "Enter") activate(me);
          if (expandable && e.key === "ArrowRight" && !expanded) onToggle?.();
          if (expandable && e.key === "ArrowLeft" && expanded) onToggle?.();
        }}
      >
        <span
          className={"ptree-caret" + (expandable ? "" : " none") + (expanded ? " open" : "")}
          onClick={(e) => {
            e.stopPropagation();
            onToggle?.();
          }}
        >
          {expandable && <SettingsIcon name="chevron" size={14} />}
        </span>
        <span className="ptree-icon" style={{ color }}>
          <SettingsIcon name={icon} size={16} />
        </span>
        <span className="ptree-name">{name}</span>
        {meta && <span className="ptree-meta">{meta}</span>}
        {onOpenProject && projectOf(me) && (
          <span className="ptree-open" title="Ouvrir la fiche du projet">
            <SettingsIcon name="chevron" size={14} />
          </span>
        )}
      </div>
    );
  }

  const kindMeta = (k: ProjectKind | "ignored", isDefault = false) =>
    k === "ignored" ? (
      <span className="ptree-kind muted">ignoré</span>
    ) : (
      <span className="ptree-kind" style={{ color: KIND_COLOR[k] }}>
        {KIND_LABEL[k]}
        {isDefault ? "" : " •"}
      </span>
    );

  function renderTree() {
    // Dossiers parents d'abord, puis les projets seuls (ordre d'ajout conservé).
    const ordered = [...sources.filter((s) => s.mode === "parent"), ...sources.filter((s) => s.mode !== "parent")];
    return ordered.map((src) => {
      if (src.mode === "single") {
        const kind = src.type ?? "service";
        const p = projectAt(src.path);
        const subs = kind === "fullstack" ? p?.children ?? [] : [];
        const open = !collapsed.has(src.id);
        return (
          <div key={src.id}>
            {node({
              depth: 0,
              sel: { kind: "source", srcId: src.id },
              icon: KIND_ICON[kind],
              color: KIND_COLOR[kind],
              name: basename(src.path),
              meta: kindMeta(kind, true),
              expandable: subs.length > 0,
              expanded: open,
              onToggle: () => toggle(src.id),
            })}
            {open &&
              subs.map((c) =>
                node({
                  key: c.id,
                  depth: 1,
                  sel: { kind: "sub", srcId: src.id, projectId: c.id },
                  icon: KIND_ICON[c.kind],
                  color: KIND_COLOR[c.kind],
                  name: basename(c.path),
                  meta: kindMeta(c.kind, true),
                }),
              )}
          </div>
        );
      }

      const children = subdirs[src.id] ?? [];
      const open = !collapsed.has(src.id);
      const ignored = children.filter((c) => src.overrides?.[c] === "ignored").length;
      return (
        <div key={src.id}>
          {node({
            depth: 0,
            sel: { kind: "source", srcId: src.id },
            icon: open ? "folderOpen" : "folder",
            color: PARENT_COLOR,
            name: basename(src.path),
            meta: (
              <span className="ptree-count">
                {loading[src.id] ? "…" : `${children.length - ignored} projet${children.length - ignored > 1 ? "s" : ""}`}
              </span>
            ),
            expandable: true,
            expanded: open,
            onToggle: () => toggle(src.id),
          })}
          {open && (
            <>
              {!loading[src.id] && children.length === 0 && (
                <div className="ptree-empty" style={{ paddingLeft: 10 + 22 + 22 }}>
                  Aucun sous-dossier
                </div>
              )}
              {children.map((child) => {
                const k = childKind(src, child);
                return node({
                  key: child,
                  depth: 1,
                  sel: { kind: "child", srcId: src.id, child },
                  icon: KIND_ICON[k],
                  color: k === "ignored" ? "var(--muted)" : KIND_COLOR[k],
                  name: child,
                  meta: kindMeta(k, !src.overrides?.[child]),
                  dim: k === "ignored",
                });
              })}
            </>
          )}
        </div>
      );
    });
  }

  // ------------------------------------------------------------------ Détails

  /** Commande de démarrage propre au projet (vide = commande par défaut). */
  function startSection(project?: Project) {
    if (!onCommandChange || !project || project.kind === "package" || project.kind === "fullstack") return null;
    const own = commandOverrides[project.id];
    return (
      <div className="pdetail-section">
        <div className="pdetail-section-title">Démarrage</div>
        <EditField label="Commande de démarrage">
          <input
            className="plist-mono-input"
            value={own ?? ""}
            placeholder={startCommand || "commande par défaut"}
            spellCheck={false}
            onChange={(e) => onCommandChange(project.id, e.target.value === "" ? null : e.target.value, true)}
            onBlur={onCommandBlur}
          />
        </EditField>
        <p className="plist-hint">
          {own !== undefined ? (
            <>
              Commande propre à ce projet.{" "}
              <button className="link-btn" onClick={() => onCommandChange(project.id, null)}>
                Revenir à la commande par défaut
              </button>
            </>
          ) : (
            "Vide : utilise la commande par défaut."
          )}
        </p>
      </div>
    );
  }

  /** Bouton base de données d'un service (masqué si le service n'a pas de base). */
  function dbSection(project?: Project) {
    if (!onDbToggle || !project || project.kind !== "service") return null;
    const enabled = !dbDisabled[project.id];
    return (
      <div className="pdetail-section">
        <div className="pdetail-section-title">Base de données</div>
        <label className="plist-switch-line">
          <span>
            Ce service a une base de données
            {enabled && dbConfigured?.(project.id) && <span className="chip chip-db-ok pdetail-chip">connexion configurée</span>}
          </span>
          <Switch checked={enabled} onChange={(v) => onDbToggle(project.id, v)} />
        </label>
        <p className="plist-hint">Désactivé : le bouton base de données est masqué dans la liste des projets.</p>
      </div>
    );
  }

  /** Réglages d'un projet scanné : démarrage, URL locale, base de données. */
  const projectSections = (project?: Project) => (
    <>
      {startSection(project)}
      {urlSection(project)}
      {dbSection(project)}
    </>
  );

  function urlSection(project?: Project) {
    if (!onUrlChange || !project || !canHavePort(project)) return null;
    const v = urls[project.id] ?? {};
    const detected = detectedPort(project);
    const url = serviceUrlFor(project, v);
    return (
      <div className="pdetail-section">
        <div className="pdetail-section-title">Port et URL locale</div>
        <EditField label={detected != null ? `Port (détecté : ${detected})` : "Port (non détecté)"}>
          <input
            value={v.port ?? ""}
            placeholder={detected != null ? String(detected) : "ex. 3000"}
            inputMode="numeric"
            spellCheck={false}
            onChange={(e) => {
              const s = e.target.value.replace(/\D/g, "");
              const port = parsePort(s);
              if (!s || port != null) onUrlChange(project.id, { ...v, port }, true);
            }}
          />
        </EditField>
        <EditField label="Protocole">
          <Segmented
            value={v.https ? "https" : "http"}
            options={[
              { value: "http", label: "http" },
              { value: "https", label: "https" },
            ]}
            onChange={(s) => onUrlChange(project.id, { ...v, https: s === "https" })}
          />
        </EditField>
        <EditField label={`Chemin après localhost:${v.port ?? detected ?? "…"}`}>
          <input
            value={v.path ?? ""}
            placeholder="/"
            spellCheck={false}
            onChange={(e) => onUrlChange(project.id, { ...v, path: e.target.value }, true)}
          />
        </EditField>
        <div className="pdetail-url">
          <span className="plist-mono" title={url ?? undefined}>
            {url ?? "Aucun port"}
          </span>
          {!isDefaultServiceUrl(v) && (
            <button className="btn btn-ghost btn-sm" onClick={() => onUrlChange(project.id, {})}>
              Réinitialiser
            </button>
          )}
          {url && <IconButton icon="external" title="Ouvrir dans le navigateur" onClick={() => void api.openUrl(url)} />}
        </div>
      </div>
    );
  }

  function header(icon: string, color: string, title: string, path: string) {
    return (
      <div className="pdetail-head">
        <span className="ptree-icon big" style={{ color, background: `color-mix(in srgb, ${color} 16%, transparent)` }}>
          <SettingsIcon name={icon} size={20} />
        </span>
        <div className="pdetail-head-text">
          <div className="pdetail-title">{title}</div>
          <div className="pdetail-path" title={path}>
            {path}
          </div>
        </div>
      </div>
    );
  }

  function renderDetail() {
    const src = sel && sources.find((s) => s.id === sel.srcId);
    // Rien de sélectionné : pas de panneau, l'arbre prend toute la largeur.
    if (!sel || !src) return null;

    if (sel.kind === "source" && src.mode === "single") {
      const kind = src.type ?? "service";
      return (
        <>
          {header(KIND_ICON[kind], KIND_COLOR[kind], basename(src.path), src.path)}
          <div className="pdetail-section">
            <EditField label="Type de projet">
              <Segmented value={kind} options={KIND_OPTIONS} onChange={(v) => update(src.id, { type: v })} />
            </EditField>
            {kind === "fullstack" && (
              <>
                <p className="plist-hint">Sous-dossiers back / front : vide = auto-détection (back, api… / front, web…).</p>
                <div className="plist-fields-2">
                  <EditField label="Back">
                    <input value={src.backDir ?? ""} placeholder="auto" onChange={(e) => update(src.id, { backDir: e.target.value })} />
                  </EditField>
                  <EditField label="Front">
                    <input value={src.frontDir ?? ""} placeholder="auto" onChange={(e) => update(src.id, { frontDir: e.target.value })} />
                  </EditField>
                </div>
              </>
            )}
          </div>
          {projectSections(projectAt(src.path))}
          <div className="pdetail-actions">
            <button className="btn btn-ghost btn-sm menu-danger" onClick={() => remove(src.id)}>
              Retirer ce projet
            </button>
          </div>
        </>
      );
    }

    if (sel.kind === "source") {
      const children = subdirs[src.id] ?? [];
      return (
        <>
          {header("folderOpen", PARENT_COLOR, basename(src.path), src.path)}
          <div className="pdetail-section">
            <EditField label="Type par défaut des sous-dossiers">
              <Segmented
                value={src.defaultType ?? "service"}
                options={KIND_OPTIONS}
                onChange={(v) => update(src.id, { defaultType: v })}
              />
            </EditField>
            <p className="plist-hint">
              {children.length} sous-dossier{children.length > 1 ? "s" : ""} détecté{children.length > 1 ? "s" : ""}. Cliquez-en un
              dans l'arbre pour changer son type ou l'ignorer. Un nouveau sous-dossier apparaît seul au prochain scan.
            </p>
          </div>
          <div className="pdetail-actions">
            <button className="btn btn-ghost btn-sm" onClick={() => loadSubdirs(src)}>
              ↻ Réanalyser
            </button>
            <button className="btn btn-ghost btn-sm menu-danger" onClick={() => remove(src.id)}>
              Retirer ce dossier
            </button>
          </div>
        </>
      );
    }

    if (sel.kind === "child") {
      const own = src.overrides?.[sel.child] ?? "";
      const k = childKind(src, sel.child);
      const def = src.defaultType ?? "service";
      return (
        <>
          {header(KIND_ICON[k], k === "ignored" ? "#6e7a87" : KIND_COLOR[k], sel.child, joinPath(src.path, sel.child))}
          <div className="pdetail-section">
            <EditField label="Type">
              <Segmented
                value={own}
                options={[
                  { value: "", label: `Défaut (${KIND_LABEL[def]})` },
                  ...KIND_OPTIONS,
                  { value: "ignored", label: "Ignoré" },
                ]}
                onChange={(v) => setChildType(src, sel.child, v as ProjectKind | "ignored" | "")}
              />
            </EditField>
          </div>
          {k !== "ignored" && projectSections(projectAt(joinPath(src.path, sel.child)))}
        </>
      );
    }

    // Sous-projet d'un full-stack (back / front) : seule l'URL se règle ici.
    const p = projects.find((x) => x.id === sel.projectId);
    if (!p) return null;
    return (
      <>
        {header(KIND_ICON[p.kind], KIND_COLOR[p.kind], basename(p.path), p.path)}
        <p className="plist-hint pdetail-section">
          Partie {KIND_LABEL[p.kind].toLowerCase()} du projet full-stack « {basename(src.path)} ».
        </p>
        {projectSections(p)}
      </>
    );
  }

  return (
    <div className="psources">
      <div className="psources-toolbar">
        <button className="btn btn-primary" onClick={addSingle}>
          + Ajouter un projet
        </button>
        <button className="btn" onClick={addParent}>
          + Ajouter un dossier parent
        </button>
      </div>

      {sources.length === 0 ? (
        <p className="plist-empty psources-empty">
          Aucun projet pour l'instant. Ajoutez un <b>projet</b> (un dossier = un projet), ou un <b>dossier parent</b> dont
          chaque sous-dossier deviendra un projet.
        </p>
      ) : (
        (() => {
          const detail = renderDetail();
          return (
            <div className={"psources-split" + (detail ? "" : " no-detail")}>
              <div className="ptree" role="tree">
                {renderTree()}
              </div>
              {detail && <aside className="pdetail">{detail}</aside>}
            </div>
          );
        })()
      )}
    </div>
  );
}
