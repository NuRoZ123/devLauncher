import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, autostart, onLogs, onStatus, pickBashExe } from "./api";
import { BranchModal, type BranchModalState } from "./components/BranchModal";
import { Console } from "./components/Console";
import { ColorPicker } from "./components/ColorPicker";
import { CustomActionManager } from "./components/CustomActionManager";
import { DbConnectionModal, type DbModalState } from "./components/DbConnectionModal";
import { DbWorkspaceView, type DbWsState } from "./components/DbWorkspaceView";
import { DbTableDataView, type DbDataState } from "./components/DbTableDataView";
import { DbTableSchemaView, type DbSchemaState } from "./components/DbTableSchemaView";
import { DbRelationsView, type DbGraphState } from "./components/DbRelationsView";
import { DbSqlView } from "./components/DbSqlView";
import { EnvModal, type EnvModalState } from "./components/EnvModal";
import { GitChangesView } from "./components/GitChangesView";
import { GitPathInput, GitPathModal } from "./components/GitPathField";
import { splitCounts } from "./changelists";
import { stampJobs } from "./jobTime";
import { fetchRepo, isFetching } from "./gitFetch";
import { PackageLinkModal, type LinkModalState } from "./components/PackageLinkModal";
import { ProjectDetail } from "./components/ProjectDetail";
import { ProjectRow } from "./components/ProjectRow";
import { ProjectSources } from "./components/ProjectSources";
import { RepoLinkModal } from "./components/RepoLinkModal";
import { ScriptArgsModal } from "./components/ScriptArgsModal";
import { SequenceManager } from "./components/SequenceManager";
import { Setup } from "./components/Setup";
import { StartCommandModal } from "./components/StartCommandModal";
import { TaskQueue } from "./components/TaskQueue";
import {
  actionAllowed,
  BUILTIN_ACTIONS,
  CORE_ACTIONS,
  seedActions,
  DEFAULT_GIT_BASH,
  DEFAULT_SEQUENCES,
  START_COMMAND_PLACEHOLDER,
} from "./constants";
import { GeneralSequenceModal } from "./components/GeneralSequenceModal";
import { checkForUpdate, type UpdateAsset, type UpdateInfo } from "./update";
import { expandActions, isSequenceValid } from "./sequences";
import {
  buildBindables,
  comboFromEvent,
  comboKeys,
  isCapturing,
  isStrongCombo,
  isTypingTarget,
  type BindTarget,
} from "./keybindings";
import { getMotionDuration, setMotionDuration, MOTION_DEFAULT_MS, MOTION_MAX_MS } from "./motion";
import { DEFAULT_PROTECTED_BRANCHES } from "./protectedBranches";
import { BranchPatternList } from "./components/BranchPatternList";
import { KeybindingsSettings } from "./components/KeybindingsSettings";
import { IconBubble, Segmented, SettingRow, SettingsGroup, SettingsIcon, SwitchRow } from "./components/SettingsUI";
import {
  resolveLayout,
  createFolder as createFolderLayout,
  deleteFolder as deleteFolderLayout,
  renameFolder as renameFolderLayout,
  setFolderColor as setFolderColorLayout,
  toggleFolderCollapsed,
  folderKey,
  folderIdOf,
  isFolderKey,
  FOLDER_PREFIX,
  type LayoutNode,
  type LayoutState,
} from "./layout";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
  pointerWithin,
  closestCorners,
  type CollisionDetection,
  type DragStartEvent,
  type DragOverEvent,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  sortableKeyboardCoordinates,
  arrayMove,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { parseEnv } from "./env";
import { hasServiceUrl, isDefaultServiceUrl, serviceUrlFor, withPort } from "./serviceUrl";
import { basename, dirname, samePath } from "./paths";
import { StatsToasts, StatsView, TrophyButton } from "./components/StatsView";
import { HttpWorkspace } from "./components/http/HttpWorkspace";
import { httpApi } from "./http/api";
import { listRequests, normalizeStore, type RequestRef } from "./http/model";
import type { HttpStore } from "./http/types";
import { setNotify, track as trackStats, useStats } from "./stats";
import { getHScrollSettings, setHScrollSettings, HSCROLL_STEP_MAX, HSCROLL_STEP_MIN } from "./wheel";
import type {
  ActionDef,
  Config,
  DbConnection,
  DbGraphLayout,
  DbRowUpdate,
  DbSchemaChange,
  GitInfo,
  JobOutcome,
  JobStatus,
  LogLine,
  PortInfo,
  Project,
  ProjectFolder,
  ProjectKind,
  ProjectSource,
  QJob,
  Sequence,
  ServiceDep,
  TestResult,
  ServiceUrl,
} from "./types";

type StepToken = { cancelled: boolean; runId: string };
/** `logTo` : console qui reçoit la sortie (défaut : « Commandes » du projet). */
type StepPlan = { action: ActionDef; branch?: string; logTo?: string };

/** Sous-onglet d'une table : ses lignes, sa structure, ou ses relations. */
const EMPTY_SERVICE_URLS: Record<string, ServiceUrl> = {};
const EMPTY_DB_GRAPH: DbGraphState = {
  tables: [],
  relations: [],
  loading: false,
  loaded: false,
};

type DbTabView = "data" | "schema" | "relations";

/** Un onglet de table : ses données + son historique de navigation (FK). */
type DbTab = {
  id: string;
  data: DbDataState;
  navStack: { state: DbDataState; scrollTop: number }[];
  /** Sous-onglet affiché (données / structure). */
  view: DbTabView;
  /** Structure de la table, chargée à la première ouverture du sous-onglet. */
  schema: DbSchemaState;
};

// Résout un mapping BDD (clés .env) vers ses valeurs concrètes. Le port par
// défaut dépend du pilote quand la clé est absente/vide.
function resolveDbValues(conn: DbConnection, env: Record<string, string>) {
  const val = (k: string) => (k ? env[k] ?? "" : "");
  const portRaw = val(conn.portKey).trim();
  const port = portRaw
    ? Number.parseInt(portRaw, 10)
    : conn.driver === "postgres"
      ? 5432
      : 3306;
  return {
    host: val(conn.hostKey),
    port,
    user: val(conn.userKey),
    password: val(conn.passwordKey),
    database: val(conn.databaseKey),
    portRaw,
    portValid: !(Number.isNaN(port) || port <= 0 || port > 65535),
  };
}

const uid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

// Clé de rendu stable attribuée à chaque ligne de log à la réception :
// permet de mémoïser les lignes de la console (pas de re-parse ANSI ni de
// re-rendu des lignes déjà affichées).
let logSeq = 0;
const tagKey = (l: LogLine): LogLine => {
  l.key = ++logSeq;
  return l;
};

const MAX_LINES = 5000;

// ----- Consoles d'un projet -----
// « Lancement » a pour clé de log l'id du projet (sortie du service, côté Rust) ;
// les consoles libres ajoutent un suffixe : « Commandes » = `${id}#cmd`, les
// suivantes `${id}#c-<uid>`. Les actions et commandes tapées n'écrivent jamais
// dans « Lancement ».
const CONSOLE_SUFFIX = /#c(md|-[0-9a-z]+)$/;
const cmdKey = (pid: string) => `${pid}#cmd`;
/** Id du projet d'une clé de console (« Lancement » : la clé elle-même). */
const consoleBase = (key: string) => key.replace(CONSOLE_SUFFIX, "");
type SubConsole = { key: string; name: string };
const SUBS_KEY = "dl.subConsoles";
function loadSubConsoles(): Record<string, SubConsole[]> {
  try {
    const v = JSON.parse(localStorage.getItem(SUBS_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
// Rafraîchissement auto de l'état git : lecture locale (fichiers, ↑) fréquente,
// fetch distant (↓ à récupérer) espacé pour ne pas solliciter le serveur.
const GIT_LOCAL_MS = 10_000;
const GIT_FETCH_MS = 5 * 60_000;
const GIT_FIRST_FETCH_MS = 30_000;
// Identité stable pour « aucune exception » (évite de relancer le scan pour rien).
const NO_OVERRIDES: Record<string, string> = {};
const NO_COLORS: Record<string, string> = {};
const NO_LINKS: Record<string, string> = {};
const NO_SOURCES: ProjectSource[] = [];
const KIND_ORDER: ProjectKind[] = ["fullstack", "service", "front", "package"];

const KIND_TITLE: Record<ProjectKind, string> = {
  fullstack: "Full-stack",
  service: "Services",
  front: "Front",
  package: "Packages",
};

/**
 * Ré-applique la commande de démarrage effective d'un projet *et de ses
 * sous-projets* (fullstack) : l'exception du projet si elle existe, sinon la
 * commande par défaut. Le scan résout déjà cette commande, mais son résultat
 * date du dernier scan : la ré-appliquer ici garantit qu'une modification de
 * commande est prise en compte immédiatement (le scan ne sert plus qu'à savoir
 * *si* un projet est démarrable). `start_command: null` (package, parent
 * fullstack : rien à lancer) est préservé tel quel.
 */
function withCommands(p: Project, def: string, overrides: Record<string, string>): Project {
  const cmd = (overrides[p.id] ?? "").trim() || def;
  return {
    ...p,
    start_command: p.start_command == null || !cmd ? p.start_command : cmd,
    children: p.children?.map((c) => withCommands(c, def, overrides)),
  };
}

/**
 * Valeur écrite dans le `package.json` d'un service pour pointer vers un package
 * local : le chemin **absolu** du dossier du package, tel que le scan l'a trouvé,
 * au format `file:` de npm.
 *
 * Absolu et non plus `../../packages/<nom>` : depuis les sources configurables,
 * les projets ne vivent plus dans une arborescence figée (un package et un
 * service peuvent être dans deux dossiers sans rapport, voire sur deux disques),
 * et un chemin relatif écrit en dur y pointait dans le vide.
 *
 * Les séparateurs sont normalisés en « / » : npm les accepte sous Windows, et ça
 * évite d'avoir des « \ » à échapper dans le JSON.
 */
function localLinkValue(pkgPath: string): string {
  return "file:" + pkgPath.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Réduit une liste de projets aux références de services attendues par `package_links`. */
function servicesForLinks(list: Project[]): { id: string; name: string; path: string }[] {
  return list
    .filter((p) => p.kind === "service")
    .map((p) => ({ id: p.id, name: p.name, path: p.path }));
}

// ----- Glisser-déposer du tableau de bord (dnd-kit) -----
// Id du conteneur racine (dépose « hors dossier »).
const ROOT = "root";
// Structure de travail pendant un glissement : la racine (ids de projets libres +
// clés de dossiers) et, par dossier, ses ids de projets membres.
type Struct = { root: string[]; folders: Record<string, string[]> };

/** Struct à partir de l'arbre résolu (config → vue courante), récursif. */
function structFrom(nodes: LayoutNode[]): Struct {
  const folders: Record<string, string[]> = {};
  const walk = (list: LayoutNode[]): string[] =>
    list.map((n) => {
      if (n.type === "folder") {
        folders[n.folder.id] = walk(n.children);
        return folderKey(n.folder.id);
      }
      return n.project.id;
    });
  return { root: walk(nodes), folders };
}

/** Ids composant le sous-arbre d'un dossier (lui-même + descendants), pour
 *  interdire de déposer un dossier dans lui-même ou l'un de ses descendants. */
function subtreeKeys(s: Struct, folderId: string, acc: Set<string>): void {
  acc.add(folderId); // id de conteneur
  acc.add(FOLDER_PREFIX + folderId); // clé triable
  for (const k of s.folders[folderId] ?? []) {
    acc.add(k);
    if (k.startsWith(FOLDER_PREFIX)) subtreeKeys(s, k.slice(FOLDER_PREFIX.length), acc);
  }
}

/** Reconstitue l'état persistable (dossiers + layout) depuis une struct. */
function stateFromStruct(s: Struct, foldersMeta: ProjectFolder[]): LayoutState {
  const folders = foldersMeta.map((f) => ({ ...f, projectIds: s.folders[f.id] ?? f.projectIds }));
  return { folders, layout: s.root };
}

/** Élément triable générique (render-prop) : porte la logique dnd-kit, laisse le
 *  rendu à l'appelant qui branche `setNodeRef`, `style` et la poignée `handle`. */
function Sortable({
  id,
  children,
}: {
  id: string;
  children: (p: {
    setNodeRef: (el: HTMLElement | null) => void;
    style: React.CSSProperties;
    isDragging: boolean;
    handle: Record<string, unknown>;
  }) => React.ReactNode;
}) {
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({ id });
  const style: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : undefined,
  };
  return <>{children({ setNodeRef, style, isDragging, handle: { ...attributes, ...listeners } })}</>;
}

/** Zone de dépôt générique (render-prop). */
function Droppable({
  id,
  children,
}: {
  id: string;
  children: (p: { setNodeRef: (el: HTMLElement | null) => void; isOver: boolean }) => React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return <>{children({ setNodeRef, isOver })}</>;
}

export default function App() {
  const [config, setConfig] = useState<Config | null>(null);
  // Miroir de `config` pour les callbacks async (évite de les recréer, et lit
  // toujours la dernière config lors d'un test BDD asynchrone).
  const configRef = useRef<Config | null>(null);
  configRef.current = config;
  // Config incomplète chargée du disque (ex. commande de démarrage manquante) :
  // sert à pré-remplir l'écran Setup et à conserver séquences/actions existantes.
  const [partialConfig, setPartialConfig] = useState<Config | null>(null);
  const [ready, setReady] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  /** Téléchargement de l'installeur : nom en cours, chemin final, ou erreur. */
  const [dl, setDl] = useState<{ busy?: string; done?: string; error?: string }>({});
  const [view, setView] = useState<"dashboard" | "settings" | "stats">("dashboard");
  // Page de détail d'un projet : suivi par chemin (stable même si le type/id change).
  const [detailPath, setDetailPath] = useState<string | null>(null);
  // Fiche projet ouverte depuis les Réglages : le retour y ramène.
  const [detailFromSettings, setDetailFromSettings] = useState(false);
  const closeDetail = useCallback(() => {
    setDetailPath(null);
    setDetailFromSettings((from) => {
      if (from) setView("settings");
      return false;
    });
  }, []);
  // Page des modifications git d'un projet (clic sur la pastille « non commité »).
  const [gitChangesPath, setGitChangesPath] = useState<string | null>(null);

  // Commande de démarrage par défaut + exceptions par projet (déclarées ici :
  // elles servent dès la résolution des commandes des projets, juste dessous).
  const startCmd = config?.start_command ?? "";
  const cmdOverrides = config?.command_overrides ?? NO_OVERRIDES;
  // Port / URL locale réglés par projet (le port saisi prime sur le port détecté).
  const serviceUrls = config?.service_urls ?? EMPTY_SERVICE_URLS;

  // Projets tels que renvoyés par le dernier scan.
  const [scanned, setScanned] = useState<Project[]>([]);
  // Projets exploités par l'interface : ceux du scan, mais avec la commande de
  // démarrage ré-résolue depuis la config courante (exception du projet, sinon
  // commande par défaut). Sans ça, une commande modifiée n'était appliquée qu'au
  // scan suivant : le clic sur « Démarrer » relançait l'ancienne commande.
  const projects = useMemo(
    () => scanned.map((p) => withPort(withCommands(p, startCmd, cmdOverrides), serviceUrls)),
    [scanned, startCmd, cmdOverrides, serviceUrls],
  );
  // Projets « à plat » : projets top-level + sous-projets des fullstack. Sert à
  // tout le suivi indexé par id (démarrage, ports, actions, consoles, séquences),
  // tandis que `projects` reste la liste top-level pour le regroupement/rendu.
  const allProjects = useMemo(
    () => projects.flatMap((p) => (p.children?.length ? [p, ...p.children] : [p])),
    [projects],
  );
  // ----- Glisser-déposer (dnd-kit) & dossiers virtuels -----
  // Élément en cours de déplacement (id de projet ou "folder:<id>"), pour l'overlay.
  const [activeDrag, setActiveDrag] = useState<string | null>(null);
  // Structure transitoire pendant un glissement (conteneurs → ids), mise à jour en
  // direct par dnd-kit ; null hors glissement (on rend alors depuis la config).
  const [dragStruct, setDragStruct] = useState<Struct | null>(null);
  const dragStructRef = useRef<Struct | null>(null);
  // Dossier dont on édite le nom en place (null = aucun), + saisie courante.
  const [editingFolder, setEditingFolder] = useState<string | null>(null);
  const [folderNameDraft, setFolderNameDraft] = useState("");
  // Menu contextuel d'un dossier (clic droit sur l'entête) : renommer/couleur/supprimer.
  const [folderMenu, setFolderMenu] = useState<{ id: string; x: number; y: number } | null>(null);

  // État déplié des projets fullstack (par id), session uniquement.
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const toggleExpanded = useCallback((p: Project) => {
    setExpandedRows((prev) => {
      const n = new Set(prev);
      if (n.has(p.id)) n.delete(p.id);
      else n.add(p.id);
      return n;
    });
  }, []);
  const [gitMap, setGitMap] = useState<Record<string, GitInfo>>({});
  const [portInfo, setPortInfo] = useState<Record<string, PortInfo>>({});
  const [pkgLinks, setPkgLinks] = useState<Record<string, { linked: number; present: number }>>(
    {},
  );
  const [linkVersion, setLinkVersion] = useState(0);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  const [jobs, setJobsRaw] = useState<QJob[]>([]);
  // Toute mise à jour de la file passe par stampJobs : chaque tâche / étape est
  // horodatée à son démarrage et à sa fin (durée affichée dans le panneau).
  const setJobs = useCallback(
    (fn: (js: QJob[]) => QJob[]) => setJobsRaw((prev) => stampJobs(fn(prev))),
    [],
  );
  const [jobsOpen, setJobsOpen] = useState(false);
  const jobsRef = useRef<QJob[]>([]);
  const tokensRef = useRef<Map<string, StepToken>>(new Map());
  const jobCancelRef = useRef<Set<string>>(new Set());
  const projectChains = useRef<Map<string, Promise<void>>>(new Map());
  useEffect(() => {
    jobsRef.current = jobs;
  }, [jobs]);

  // Trace une opération non annulable (scan, libération de port…) dans la file.
  const track = useCallback(
    async <T,>(title: string, projectName: string, run: () => Promise<T>): Promise<T> => {
      const job: QJob = {
        id: uid(),
        title,
        projectId: "",
        projectName,
        steps: [{ id: uid(), label: title, status: "running" }],
        status: "running",
        cancellable: false,
      };
      setJobs((js) => [job, ...js]);
      const finish = (st: JobStatus) =>
        setJobs((js) =>
          js.map((j) =>
            j.id === job.id
              ? { ...j, status: st, steps: j.steps.map((s) => ({ ...s, status: st })) }
              : j,
          ),
        );
      try {
        const r = await run();
        finish("done");
        return r;
      } catch (e) {
        finish("failed");
        throw e;
      }
    },
    [],
  );
  const [running, setRunning] = useState<Set<string>>(new Set());
  // Statistiques : temps de service par projet, nombre de projets (badge).
  useEffect(() => trackStats.setRunning([...running]), [running]);
  useEffect(() => trackStats.setProjectCount(projects.length), [projects.length]);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const [logs, setLogs] = useState<Record<string, LogLine[]>>({});
  const [activeConsole, setActiveConsole] = useState<string | null>(null);
  const activeConsoleRef = useRef(activeConsole);
  activeConsoleRef.current = activeConsole;
  const [openTabs, setOpenTabs] = useState<Set<string>>(new Set());
  const [closedTabs, setClosedTabs] = useState<Set<string>>(new Set());
  const [tabOrder, setTabOrder] = useState<string[]>([]);
  // Consoles libres par projet (noms et ordre mémorisés, pas leur contenu) et
  // console affichée dans chaque onglet de projet.
  const [subConsoles, setSubConsoles] = useState<Record<string, SubConsole[]>>(loadSubConsoles);
  const [activeSub, setActiveSub] = useState<Record<string, string>>({});
  // Exécutions en cours par console libre (runId → console + jeton d'annulation),
  // et leur nombre par console pour l'affichage.
  const consoleRuns = useRef(new Map<string, { key: string; token?: StepToken }>());
  const [busyConsoles, setBusyConsoles] = useState<Record<string, number>>({});
  // Consoles fermées : leurs derniers logs (fin d'une tâche coupée) sont ignorés,
  // sinon la console réapparaîtrait aussitôt.
  const closedConsoleKeys = useRef(new Set<string>());
  // Console libre dont la fermeture attend confirmation (une tâche y tourne).
  const [closeAsk, setCloseAsk] = useState<{ key: string; name: string } | null>(null);

  // ----- Fermeture de la fenêtre (croix) : confirmation si quelque chose tourne -----
  // Tâches = jobs en cours / en attente, commandes libres en console, opérations
  // en cours sur un projet (liaison…). Services = processus démarrés.
  const quitInfo = {
    tasks:
      jobs.filter((j) => j.status === "running" || j.status === "pending").length +
      Object.values(busyConsoles).reduce((n, c) => n + (c > 0 ? c : 0), 0) +
      Object.values(busy).filter(Boolean).length,
    services: running.size,
  };
  const quitInfoRef = useRef(quitInfo);
  quitInfoRef.current = quitInfo;
  const [quitAsk, setQuitAsk] = useState<{ tasks: number; services: number } | null>(null);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    const win = getCurrentWindow();
    void win
      .onCloseRequested((e) => {
        const info = quitInfoRef.current;
        if (info.tasks === 0 && info.services === 0) return; // fermeture normale
        e.preventDefault();
        setQuitAsk({ ...info });
      })
      .then((u) => {
        if (disposed) u();
        else unlisten = u;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  const confirmQuit = () => {
    setQuitAsk(null);
    // destroy() ne repasse pas par onCloseRequested ; l'arrêt des services est
    // fait côté Rust à la sortie (RunEvent::Exit).
    void getCurrentWindow().destroy();
  };

  useEffect(() => {
    try {
      localStorage.setItem(SUBS_KEY, JSON.stringify(subConsoles));
    } catch {
      /* stockage indisponible : consoles non mémorisées */
    }
  }, [subConsoles]);
  const logBuf = useRef<LogLine[]>([]);

  const [linkModal, setLinkModal] = useState<LinkModalState | null>(null);
  const [linkBusy, setLinkBusy] = useState<string | null>(null);
  const linkModalRef = useRef<LinkModalState | null>(null);
  useEffect(() => {
    linkModalRef.current = linkModal;
  }, [linkModal]);

  const [generalSeq, setGeneralSeq] = useState<Sequence | null>(null);
  const [seqMenuOpen, setSeqMenuOpen] = useState(false);

  const [splitPct, setSplitPct] = useState<number>(() => {
    const v = Number(localStorage.getItem("dl.splitPct"));
    return v >= 25 && v <= 78 ? v : 54;
  });
  const mainRef = useRef<HTMLDivElement>(null);
  const draggingSplit = useRef(false);
  // Liste des projets repliée : la console occupe toute la largeur (mémorisé).
  const [projectsHidden, setProjectsHidden] = useState(() => {
    try {
      return localStorage.getItem("dl.projectsHidden") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("dl.projectsHidden", projectsHidden ? "1" : "0");
    } catch {
      /* stockage indisponible : état non mémorisé */
    }
  }, [projectsHidden]);

  // Repli progressif des lignes de projet selon la largeur du volet. La mesure est
  // recalculée à chaque changement de `splitPct` (glissement du splitter → re-rendu
  // React garanti) et via ResizeObserver + resize fenêtre en filet. L'état n'est mis
  // à jour qu'au franchissement d'un palier (pas de re-rendu à chaque pixel).
  // Seuils sur clientWidth (padding inclus). Facilement ajustables.
  const projectsRef = useRef<HTMLElement>(null);
  const [rowLayout, setRowLayout] = useState({ dense: false, hidePort: false, fold: false });
  const measurePanel = useCallback(() => {
    const el = projectsRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const next = { dense: w < 560, hidePort: w < 520, fold: w < 480 };
    setRowLayout((prev) =>
      prev.dense === next.dense && prev.hidePort === next.hidePort && prev.fold === next.fold
        ? prev
        : next,
    );
  }, []);
  // Mesure directe après chaque re-rendu déclenché par le splitter, l'arrivée des
  // projets ou un changement de vue (le volet se (re)monte). useLayoutEffect : avant
  // peinture, pas de scintillement.
  useLayoutEffect(() => {
    measurePanel();
  }, [measurePanel, splitPct, view, detailPath, projects.length, projectsHidden]);
  useEffect(() => {
    const el = projectsRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => measurePanel());
    ro.observe(el);
    window.addEventListener("resize", measurePanel);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measurePanel);
    };
  }, [measurePanel, view, detailPath]);

  // Mémorise la largeur du panneau (persistée entre les sessions).
  useEffect(() => {
    localStorage.setItem("dl.splitPct", String(splitPct));
  }, [splitPct]);

  const [branchModal, setBranchModal] = useState<BranchModalState | null>(null);
  const branchResolver = useRef<
    ((r: { branch: string; isNew: boolean } | null) => void) | null
  >(null);

  const [envModal, setEnvModal] = useState<EnvModalState | null>(null);
  const [dbModal, setDbModal] = useState<DbModalState | null>(null);
  const [dbTesting, setDbTesting] = useState<Set<string>>(new Set());
  // Espaces de travail BDD ouverts en parallèle, indexés par id de projet.
  // Les onglets sont à plat (chaque onglet porte son projectId) et TOUS restent
  // montés : basculer d'une base à l'autre ne perd donc aucune saisie en cours.
  const [dbWsMap, setDbWsMap] = useState<Record<string, DbWsState>>({});
  const dbWsMapRef = useRef<Record<string, DbWsState>>({});
  dbWsMapRef.current = dbWsMap;
  /** Base actuellement affichée (null = aucune / tableau de bord). */
  const [activeDbId, setActiveDbId] = useState<string | null>(null);
  const activeDbIdRef = useRef<string | null>(null);
  activeDbIdRef.current = activeDbId;
  // Réduit (masqué) mais toujours monté : rend le tableau de bord et sa console
  // accessibles sans perdre les onglets ni les saisies en cours de la BDD.
  const [dbWsHidden, setDbWsHidden] = useState(false);
  // ----- Client API (façon Postman) : monté une fois ouvert, réductible comme la BDD -----
  const [httpOpen, setHttpOpen] = useState(false);
  const [httpHidden, setHttpHidden] = useState(false);
  const [httpDirty, setHttpDirty] = useState(0);
  /** Requête à envoyer, demandée par un raccourci clavier. */
  const [httpRun, setHttpRun] = useState<{ reqId: string; n: number } | null>(null);
  const clearHttpRun = useCallback(() => setHttpRun(null), []);
  /** Requêtes enregistrées (raccourcis) ; null tant que http.json n'est pas lu. */
  const [httpReqs, setHttpReqs] = useState<RequestRef[] | null>(null);
  const onHttpStore = useCallback((s: HttpStore) => {
    const next = listRequests(s);
    // Même liste (ex. body modifié) : pas de nouveau rendu de l'application.
    setHttpReqs((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, []);
  useEffect(() => {
    httpApi
      .loadStore()
      .then((raw) => onHttpStore(normalizeStore(raw)))
      .catch(() => {}); // illisible : signalé à l'ouverture du client API
  }, [onHttpStore]);
  /** Ouvre (ou ré-affiche) le client API. */
  const openHttp = useCallback(() => {
    setHttpOpen(true);
    setHttpHidden(false);
    setDbWsHidden(true);
  }, []);
  /** Colonnes déjà lues, par « projet:table » (listes déroulantes de structure). */
  const colCacheRef = useRef<Map<string, string[]>>(new Map());
  /** Graphe des clés étrangères par base. */
  const [dbGraphMap, setDbGraphMap] = useState<Record<string, DbGraphState>>({});
  /** true = l'onglet « Schéma de la base » est affiché, par base. */
  const [dbGraphOpenMap, setDbGraphOpenMap] = useState<Record<string, boolean>>({});
  /** true = l'onglet « SQL » (interpréteur brut) est affiché, par base. */
  const [dbSqlOpenMap, setDbSqlOpenMap] = useState<Record<string, boolean>>({});
  const [dbTabs, setDbTabs] = useState<DbTab[]>([]);
  // Miroir de `dbTabs` : lit l'état courant hors du cycle de rendu (chargement
  // de la structure déclenché juste après un setDbTabs).
  const dbTabsRef = useRef<DbTab[]>([]);
  dbTabsRef.current = dbTabs;
  /** Onglet actif par base. */
  const [dbActiveTabMap, setDbActiveTabMap] = useState<Record<string, string | null>>({});
  /** Modifications en attente par onglet (pastille sur l'onglet). */
  const [dbDirty, setDbDirty] = useState<Record<string, number>>({});

  // ----- Espace actif dérivé + écritures ciblées -----
  const dbWs = activeDbId ? dbWsMap[activeDbId] ?? null : null;
  const dbGraph = (activeDbId ? dbGraphMap[activeDbId] : undefined) ?? EMPTY_DB_GRAPH;
  const dbGraphOpen = activeDbId ? dbGraphOpenMap[activeDbId] ?? false : false;
  const dbActiveTab = activeDbId ? dbActiveTabMap[activeDbId] ?? null : null;
  /** Espace actif lu de façon synchrone (hors cycle de rendu). */
  const activeWs = () =>
    activeDbIdRef.current ? dbWsMapRef.current[activeDbIdRef.current] ?? null : null;
  const patchWs = (pid: string, fn: (s: DbWsState) => DbWsState) =>
    setDbWsMap((m) => (m[pid] ? { ...m, [pid]: fn(m[pid]) } : m));
  const setDbGraph = (
    updater: DbGraphState | ((g: DbGraphState) => DbGraphState),
    pid = activeDbIdRef.current,
  ) => {
    if (!pid) return;
    setDbGraphMap((m) => {
      const cur = m[pid] ?? EMPTY_DB_GRAPH;
      return { ...m, [pid]: typeof updater === "function" ? updater(cur) : updater };
    });
  };
  const setDbGraphOpen = (v: boolean, pid = activeDbIdRef.current) => {
    if (!pid) return;
    setDbGraphOpenMap((m) => ({ ...m, [pid]: v }));
    if (v) setDbSqlOpenMap((m) => ({ ...m, [pid]: false }));
  };
  const setDbSqlOpen = (v: boolean, pid = activeDbIdRef.current) => {
    if (!pid) return;
    setDbSqlOpenMap((m) => ({ ...m, [pid]: v }));
    if (v) setDbGraphOpenMap((m) => ({ ...m, [pid]: false }));
  };
  const setDbActiveTab = (id: string | null, pid = activeDbIdRef.current) => {
    if (!pid) return;
    setDbActiveTabMap((m) => ({ ...m, [pid]: id }));
  };
  // Verrou synchrone : empêche plusieurs chargements de page concurrents
  // (les événements de scroll arrivent plus vite que la mise à jour d'état).
  const loadingMoreRef = useRef(false);
  // Incrémenté à chaque chargement complet (pas lors d'un ajout de page).
  const dbLoadSeq = useRef(0);

  // Échap ferme l'overlay le plus haut : BDD → tâches → réglages.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // BDD ouverte et visible : Échap la réduit (conserve onglets + saisies).
      if (httpOpen && !httpHidden) setHttpHidden(true);
      else if (dbWs && !dbWsHidden) setDbWsHidden(true);
      else if (jobsOpen) setJobsOpen(false);
      else if (view !== "dashboard") setView("dashboard");
      else if (gitChangesPath) setGitChangesPath(null);
      else if (detailPath) closeDetail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [httpOpen, httpHidden, dbWs, dbWsHidden, jobsOpen, view, detailPath, gitChangesPath, closeDetail]);

  // Repli copier/couper : dans la WebView, Ctrl/Cmd+C ne recopie pas toujours le
  // contenu d'un champ. On force l'action via execCommand (idempotent : si la
  // copie native fonctionne aussi, elle porte sur la même sélection).
  useEffect(() => {
    const onCopyKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== "c" && k !== "x") return;
      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        const field = el as HTMLInputElement | HTMLTextAreaElement;
        const { selectionStart: s, selectionEnd: en } = field;
        if (s == null || en == null || s === en) return; // rien de sélectionné
        try {
          document.execCommand(k === "x" ? "cut" : "copy");
        } catch {
          /* ignore */
        }
      } else if (k === "c") {
        // Hors champ : copier la sélection de texte (ex. sortie de console).
        const sel = window.getSelection();
        if (sel && sel.toString()) {
          try {
            document.execCommand("copy");
          } catch {
            /* ignore */
          }
        }
      }
    };
    window.addEventListener("keydown", onCopyKey);
    return () => window.removeEventListener("keydown", onCopyKey);
  }, []);

  const bash = config?.git_bash_path ?? DEFAULT_GIT_BASH;
  // git.exe appelé directement par les fonctions git (repli : git du PATH tant
  // que l'utilisateur ne l'a pas renseigné).
  const gitExe = config?.git_path?.trim() || "git";
  // Invite à renseigner git.exe (utilisateurs existants), masquable pour la session.
  const [gitAskDismissed, setGitAskDismissed] = useState(false);
  const sources = config?.sources ?? NO_SOURCES;
  const projectLinks = config?.project_links ?? NO_LINKS;
  const sequences = config?.sequences ?? [];
  const customActions = config?.custom_actions ?? [];
  const actionColors = config?.action_colors ?? NO_COLORS;
  const allActions = useMemo(
    () => [...BUILTIN_ACTIONS, ...customActions].map((a) => ({ ...a, color: actionColors[a.id] })),
    [customActions, actionColors],
  );
  const resolveAction = useCallback(
    (id: string) => allActions.find((a) => a.id === id),
    [allActions],
  );

  // ----- Chargement initial de la config -----
  useEffect(() => {
    api.loadConfig().then((c) => {
      // La commande de démarrage fait partie de la config minimale : si elle
      // manque (ancienne config), on repasse par l'écran Setup pré-rempli.
      if (c && c.start_command) {
        // Les actions par défaut ne sont semées qu'une seule fois : après quoi
        // le drapeau est persisté, et les suppressions de l'utilisateur tiennent.
        const alreadySeeded = c.actions_seeded ?? false;
        // Spread d'abord : préserve tout champ non listé ici (ex. db_layouts),
        // qui serait sinon perdu au démarrage puis effacé à la 1re écriture.
        const next: Config = {
          ...c,
          sources: c.sources ?? [],
          git_bash_path: c.git_bash_path || DEFAULT_GIT_BASH,
          start_command: c.start_command,
          command_overrides: c.command_overrides ?? NO_OVERRIDES,
          project_links: c.project_links ?? {},
          sequences: c.sequences?.length ? c.sequences : DEFAULT_SEQUENCES,
          custom_actions: alreadySeeded ? (c.custom_actions ?? []) : seedActions(c.custom_actions ?? []),
          action_colors: c.action_colors ?? {},
          actions_seeded: true,
          db_connections: c.db_connections ?? {},
          db_row_limit: c.db_row_limit ?? 200,
          db_disabled: c.db_disabled ?? {},
        };
        setConfig(next);
        // Fige le semis d'actions dès le 1er lancement.
        if (!alreadySeeded) void api.saveConfig(next);
      } else if (c) {
        setPartialConfig(c);
      }
      setReady(true);
    });
  }, []);

  // ----- Vérification d'une nouvelle version (GitHub) : au démarrage + toutes les 6 h -----
  useEffect(() => {
    const run = () => checkForUpdate().then((u) => u && setUpdate(u)).catch(() => {});
    run();
    const iv = setInterval(run, 6 * 60 * 60 * 1000);
    return () => clearInterval(iv);
  }, []);

  // ----- Logs (bufferisés puis flush périodique) -----
  useEffect(() => {
    const unBatch = onLogs((arr) => {
      for (const l of arr) logBuf.current.push(tagKey(l));
    });
    const iv = setInterval(() => {
      if (!logBuf.current.length) return;
      const batch = logBuf.current;
      logBuf.current = [];
      setLogs((prev) => {
        const next = { ...prev };
        // copie de chaque tampon au plus UNE fois par flush (et non par ligne)
        const touched = new Set<string>();
        for (const l of batch) {
          if (closedConsoleKeys.current.has(l.target)) continue;
          if (!touched.has(l.target)) {
            next[l.target] = next[l.target] ? next[l.target].slice() : [];
            touched.add(l.target);
          }
          next[l.target].push(l);
        }
        for (const t of touched) {
          const arr = next[t];
          if (arr.length > MAX_LINES) arr.splice(0, arr.length - MAX_LINES);
        }
        return next;
      });
    }, 150);
    return () => {
      unBatch.then((u) => u());
      clearInterval(iv);
    };
  }, []);

  // ----- Statut des process -----
  useEffect(() => {
    const un = onStatus((s) => {
      setRunning((prev) => {
        const n = new Set(prev);
        if (s.running) n.add(s.id);
        else n.delete(s.id);
        return n;
      });
    });
    return () => {
      un.then((u) => u());
    };
  }, []);

  // ----- Splitter (redimensionnement projets / console) -----
  useEffect(() => {
    function move(e: MouseEvent) {
      if (!draggingSplit.current || !mainRef.current) return;
      const rect = mainRef.current.getBoundingClientRect();
      let pct = ((e.clientX - rect.left) / rect.width) * 100;
      pct = Math.max(25, Math.min(78, pct));
      setSplitPct(pct);
    }
    function up() {
      if (!draggingSplit.current) return;
      draggingSplit.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  function startSplit(e: React.MouseEvent) {
    e.preventDefault();
    draggingSplit.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  // ----- Git info -----
  const refreshGitFor = useCallback(
    async (p: Project) => {
      try {
        const g = await api.gitInfo(gitExe, p.path);
        // État inchangé (cas courant du rafraîchissement auto) : pas de re-rendu.
        setGitMap((m) => (JSON.stringify(m[p.id]) === JSON.stringify(g) ? m : { ...m, [p.id]: g }));
      } catch {
        /* ignore */
      }
    },
    [gitExe],
  );

  // ----- Scan -----
  // Un scan est coûteux (git par projet) : on interdit les scans concurrents.
  // scanPendingRef mémorise qu'une modification est arrivée pendant un scan pour
  // le rejouer une seule fois à la fin (coalescing) ; rescanRef pointe toujours
  // vers la dernière version de `rescan` (donc l'état le plus récent).
  const scanBusyRef = useRef(false);
  const scanPendingRef = useRef(false);
  const rescanRef = useRef<() => void>(() => {});
  const rescan = useCallback(async () => {
    // Un scan tourne déjà : on note qu'il faudra le refaire, sans lancer en //.
    if (scanBusyRef.current) {
      scanPendingRef.current = true;
      return;
    }
    setScanError(null);
    if (!sources.length) {
      setScanned([]);
      return;
    }
    scanBusyRef.current = true;
    setScanning(true);
    try {
      await track("Scan des projets", "", async () => {
        const list = await api.scanProjects(sources, startCmd, cmdOverrides);
        setScanned(list);
        setGitMap({}); // recharge l'état git
        const ids = await api.runningIds();
        setRunning(new Set(ids));
        const hists = await Promise.all(ids.map((id) => api.getLogs(id)));
        setLogs((prev) => {
          const next = { ...prev };
          ids.forEach((id, i) => {
            if (hists[i].length) next[id] = hists[i].map(tagKey);
          });
          return next;
        });
        // la tâche reste « en cours » tant que les branches ne sont pas chargées
        await Promise.all(list.map((p) => refreshGitFor(p)));
      });
    } catch (e) {
      setScanError(String(e));
    } finally {
      setScanning(false);
      scanBusyRef.current = false;
      // Une modification est survenue pendant le scan : on rejoue une fois, avec
      // la dernière version de rescan (donc les dernières sources).
      if (scanPendingRef.current) {
        scanPendingRef.current = false;
        rescanRef.current();
      }
    }
  }, [sources, startCmd, cmdOverrides, refreshGitFor, track]);

  // rescanRef suit toujours la dernière closure de rescan (pour le re-jeu ci-dessus).
  useEffect(() => {
    rescanRef.current = rescan;
  }, [rescan]);

  // Ne rescanne que si une valeur pertinente au scan change réellement. On compare
  // le *contenu* des sources / overrides (et non la référence, reconstruite à chaque
  // save) : sinon toute sauvegarde de réglage (couleurs, actions…) relançait un scan.
  // Debounce : plusieurs modifications rapprochées (typage de sous-dossiers, ajouts)
  // ne déclenchent qu'un seul scan une fois la salve terminée.
  useEffect(() => {
    if (!config) return;
    const t = setTimeout(() => rescanRef.current(), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    JSON.stringify(config?.sources ?? []),
    config?.git_bash_path,
    config?.git_path,
    config?.start_command,
    JSON.stringify(config?.command_overrides ?? {}),
  ]);

  // ----- Rafraîchissement automatique de l'état git -----
  // Local (fichiers modifiés, ↑ à pousser) : fréquent, ne lit que le dépôt.
  // Distant (↓ à récupérer) : `git fetch` bien plus espacé, il interroge le
  // serveur (GitLab…). Rien ne tourne fenêtre masquée ; au retour sur la
  // fenêtre, relecture locale immédiate (et fetch s'il est dû).
  const scannedRef = useRef(scanned);
  scannedRef.current = scanned;
  const gitAutoBusy = useRef(false);
  const lastFetchAt = useRef(0);
  useEffect(() => {
    let alive = true;
    const local = async () => {
      if (gitAutoBusy.current || scanBusyRef.current || document.hidden) return;
      gitAutoBusy.current = true;
      try {
        await Promise.all(scannedRef.current.map((p) => refreshGitFor(p)));
      } finally {
        gitAutoBusy.current = false;
      }
    };
    const remote = async () => {
      if (document.hidden || scanBusyRef.current) return;
      if (Date.now() - lastFetchAt.current < GIT_FETCH_MS) return;
      lastFetchAt.current = Date.now();
      // Un dépôt peut porter plusieurs projets : un seul fetch par dossier.
      // Fetchs séquentiels pour ne pas ouvrir N connexions au serveur d'un coup.
      const seen = new Set<string>();
      for (const p of scannedRef.current) {
        if (!alive) return;
        if (seen.has(p.path) || isFetching(p.path)) continue;
        seen.add(p.path);
        try {
          await fetchRepo(gitExe, p.path);
        } catch {
          /* hors ligne, pas de remote… : on réessaiera au prochain tour */
        }
        if (alive) await refreshGitFor(p);
      }
    };
    // Premier fetch peu après le démarrage (le scan initial a la priorité).
    lastFetchAt.current = Date.now() - GIT_FETCH_MS + GIT_FIRST_FETCH_MS;
    const ivLocal = setInterval(local, GIT_LOCAL_MS);
    const ivRemote = setInterval(remote, 30_000);
    const onFocus = () => {
      void local();
      void remote();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      clearInterval(ivLocal);
      clearInterval(ivRemote);
      window.removeEventListener("focus", onFocus);
    };
  }, [gitExe, refreshGitFor]);

  // ----- Vérification des ports (polling régulier via netstat -ano) -----
  const portsBusy = useRef(false);
  const refreshPorts = useCallback(async () => {
    if (portsBusy.current) return; // pas d'empilement si le backend est lent
    const ports = [...new Set(allProjects.filter((p) => p.port != null).map((p) => p.port!))];
    if (!ports.length) {
      setPortInfo({});
      return;
    }
    portsBusy.current = true;
    try {
      const infos = await api.portsStatus(ports);
      const byPort = new Map(infos.map((i) => [i.port, i]));
      const next: Record<string, PortInfo> = {};
      for (const p of allProjects) {
        if (p.port != null) {
          const info = byPort.get(p.port);
          if (info) next[p.id] = info;
        }
      }
      setPortInfo(next);
    } catch {
      /* ignore */
    } finally {
      portsBusy.current = false;
    }
  }, [allProjects]);

  useEffect(() => {
    refreshPorts();
    const iv = setInterval(refreshPorts, 4000);
    return () => clearInterval(iv);
  }, [refreshPorts, running]);

  const onFreePort = useCallback(
    async (p: Project) => {
      if (p.port == null) return;
      setBusyFor(p.id, "Libération du port");
      try {
        await track(`Libérer le port ${p.port}`, p.name, () => api.freePort(p.port!));
      } catch (e) {
        console.error(e);
      } finally {
        setBusyFor(p.id, null);
        refreshPorts();
      }
    },
    [refreshPorts, track],
  );

  // ----- État de liaison des packages (combien de services les utilisent / lient) -----
  const refreshPkgLinks = useCallback(
    async (list: Project[]) => {
      const pkgs = list.filter((p) => p.kind === "package");
      if (!pkgs.length) {
        setPkgLinks({});
        return;
      }
      const services = servicesForLinks(list);
      const result: Record<string, { linked: number; present: number }> = {};
      await Promise.all(
        pkgs.map(async (p) => {
          try {
            const meta = await api.readPackageJson(p.path);
            const links = await api.packageLinks(services, meta.name);
            const present = links.filter((s) => s.present);
            result[p.id] = {
              present: present.length,
              linked: present.filter((s) => s.linked).length,
            };
          } catch {
            result[p.id] = { present: 0, linked: 0 };
          }
        }),
      );
      setPkgLinks(result);
    },
    [],
  );

  useEffect(() => {
    refreshPkgLinks(allProjects);
  }, [allProjects, linkVersion, refreshPkgLinks]);

  // Services dont le port est occupé par un process qui n'est PAS le nôtre.
  const orphanPorts = useMemo(
    () =>
      allProjects.filter((p) => {
        const i = portInfo[p.id];
        return p.port != null && !!i?.in_use && !i.owned && !running.has(p.id);
      }),
    [allProjects, portInfo, running],
  );

  const freeAllPorts = useCallback(async () => {
    await track("Libérer tous les ports", "", async () => {
      for (const p of orphanPorts) {
        if (p.port == null) continue;
        setBusyFor(p.id, "Libération du port");
        try {
          await api.freePort(p.port);
        } catch (e) {
          console.error(e);
        } finally {
          setBusyFor(p.id, null);
        }
      }
    });
    refreshPorts();
  }, [orphanPorts, refreshPorts, track]);

  // ----- Busy -----
  const setBusyFor = (id: string, label: string | null) =>
    setBusy((b) => {
      const n = { ...b };
      if (label) n[id] = label;
      else delete n[id];
      return n;
    });

  // ----- Modal de branche (renvoie une promesse) -----
  const askBranch = useCallback(
    (p: Project): Promise<{ branch: string; isNew: boolean } | null> => {
      setBranchModal({
        projectId: p.id,
        projectName: p.name,
        current: gitMap[p.id]?.branch ?? "—",
        branches: [],
        loading: true,
      });
      api
        .listBranches(gitExe, p.path)
        .then((bs) =>
          setBranchModal((m) =>
            m && m.projectId === p.id ? { ...m, branches: bs, loading: false } : m,
          ),
        )
        .catch(() =>
          setBranchModal((m) => (m && m.projectId === p.id ? { ...m, loading: false } : m)),
        );
      return new Promise<{ branch: string; isNew: boolean } | null>((resolve) => {
        branchResolver.current = resolve;
      });
    },
    [gitExe, gitMap],
  );

  function closeBranch(result: { branch: string; isNew: boolean } | null) {
    branchResolver.current?.(result);
    branchResolver.current = null;
    setBranchModal(null);
  }

  // Déclare une console libre (sans effet pour « Lancement » ou si elle existe).
  const ensureSub = useCallback((key: string) => {
    const base = consoleBase(key);
    if (base === key) return;
    setSubConsoles((m) => {
      const list = m[base] ?? [];
      if (list.some((c) => c.key === key)) return m;
      const name = key === cmdKey(base) ? "Commandes" : `Console ${list.length + 1}`;
      return { ...m, [base]: [...list, { key, name }] };
    });
  }, []);

  // ----- Console : ouvrir / épingler un onglet -----
  // `key` : « Lancement » (id du projet) ou une console libre du projet.
  const openConsole = useCallback((key: string) => {
    const id = consoleBase(key);
    closedConsoleKeys.current.delete(key);
    ensureSub(key);
    setActiveSub((m) => (m[id] === key ? m : { ...m, [id]: key }));
    // ré-affiche un onglet qu'on aurait fermé
    setClosedTabs((s) => {
      if (!s.has(id)) return s;
      const n = new Set(s);
      n.delete(id);
      return n;
    });
    setOpenTabs((s) => {
      if (s.has(id)) return s;
      const n = new Set(s);
      n.add(id);
      return n;
    });
    setActiveConsole(id);
  }, [ensureSub]);

  // Console où écrit une commande lancée par le programme (action, séquence,
  // démarrage…) : l'onglet est créé / ré-affiché mais SANS changer la console ni
  // le sous-onglet affichés — sinon l'affichage saute à chaque étape d'une
  // séquence pendant qu'on lit ou écrit ailleurs. Seule exception : aucune
  // console n'est affichée, on montre alors celle-ci.
  const revealConsole = useCallback((key: string) => {
    const id = consoleBase(key);
    closedConsoleKeys.current.delete(key);
    ensureSub(key);
    setClosedTabs((s) => {
      if (!s.has(id)) return s;
      const n = new Set(s);
      n.delete(id);
      return n;
    });
    setOpenTabs((s) => {
      if (s.has(id)) return s;
      const n = new Set(s);
      n.add(id);
      return n;
    });
    if (!activeConsoleRef.current) {
      setActiveSub((m) => (m[id] === key ? m : { ...m, [id]: key }));
      setActiveConsole(id);
    }
  }, [ensureSub]);

  // Nouvelle console libre dans un projet, affichée aussitôt.
  const addSubConsole = useCallback(
    (pid: string) => {
      const list = subConsoles[pid] ?? [];
      const key = list.some((c) => c.key === cmdKey(pid)) ? `${pid}#c-${uid()}` : cmdKey(pid);
      openConsole(key);
    },
    [subConsoles, openConsole],
  );
  // Ferme une console libre : son contenu est effacé, l'onglet revient à « Lancement ».
  const closeSubConsole = useCallback((key: string, force = false) => {
    const base = consoleBase(key);
    if (base === key) return;
    if (!force && busyConsoles[key]) {
      const name = subConsoles[base]?.find((c) => c.key === key)?.name ?? "Commandes";
      setCloseAsk({ key, name });
      return;
    }
    // Coupe ce qui tourne encore dans la console (l'étape passe « annulée » dans les tâches).
    for (const [runId, r] of consoleRuns.current) {
      if (r.key !== key) continue;
      if (r.token) r.token.cancelled = true;
      api.cancelAction(runId);
    }
    closedConsoleKeys.current.add(key);
    setSubConsoles((m) => ({ ...m, [base]: (m[base] ?? []).filter((c) => c.key !== key) }));
    setActiveSub((m) => (m[base] === key ? { ...m, [base]: base } : m));
    api.clearLogs(key);
    setLogs((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, [busyConsoles, subConsoles]);
  const renameSubConsole = useCallback((key: string, name: string) => {
    const base = consoleBase(key);
    setSubConsoles((m) => ({
      ...m,
      [base]: (m[base] ?? []).map((c) => (c.key === key ? { ...c, name } : c)),
    }));
  }, []);

  // Masque un onglet (sans toucher aux logs) : il réapparaît via « Console ».
  const closeConsole = useCallback((id: string) => {
    setClosedTabs((s) => {
      const n = new Set(s);
      n.add(id);
      return n;
    });
    setOpenTabs((s) => {
      if (!s.has(id)) return s;
      const n = new Set(s);
      n.delete(id);
      return n;
    });
  }, []);

  // ----- Actions -----
  const startProject = useCallback(
    async (p: Project) => {
      if (!p.start_command) return; // projet non démarrable : rien à lancer
      // La commande est relue dans la config *au moment du lancement* : une
      // exception modifiée juste avant le clic (page de détail, modal) est prise
      // en compte même si `p` provient encore du rendu précédent.
      const cfg = configRef.current;
      const command =
        (cfg?.command_overrides?.[p.id] ?? "").trim() || cfg?.start_command || p.start_command;
      revealConsole(p.id);
      try {
        await api.startService(p.id, p.path, command, bash, p.port);
      } catch (e) {
        console.error(e);
      }
    },
    [bash, revealConsole],
  );

  const stopProject = useCallback(async (p: Project) => {
    try {
      await api.stopService(p.id);
    } catch (e) {
      console.error(e);
    }
  }, []);

  // Écrit une ligne directement dans la console d'un projet (pour les actions
  // qui ne passent pas par un process : liaison de package).
  const pushLocal = useCallback(
    (target: string, line: string, stream: "out" | "err" | "sys" = "sys") => {
      logBuf.current.push(tagKey({ target, line, stream, ts: Date.now() }));
    },
    [],
  );

  // Après (dé)liaison d'un package dans un service : on arrête le service s'il
  // tournait, on retire le package de node_modules, npm install, puis on relance.
  const postLink = useCallback(
    async (svcId: string, svcPath: string, depName: string, token?: StepToken) => {
      const project = allProjects.find((p) => p.id === svcId);
      const wasRunning = running.has(svcId);
      const rid = () => token?.runId ?? uid();
      const out = cmdKey(svcId);
      revealConsole(out);
      setBusyFor(svcId, "MAJ du lien…");
      try {
        if (token?.cancelled) return;
        if (wasRunning) {
          pushLocal(out, "■ arrêt avant mise à jour du lien", "sys");
          await api.stopService(svcId);
        }
        if (token?.cancelled) return;
        // Supprime uniquement CE package dans node_modules, où qu'il soit :
        //  - à la racine       node_modules/<nom>
        //  - dans un sous-dossier (scoped, ou autre)  node_modules/*/<nom>
        //  - copies imbriquées (hoisting)  */node_modules/<nom>
        // On ne supprime que de VRAIS packages (présence d'un package.json) ou
        // un lien symbolique déjà posé — jamais un dossier homonyme quelconque.
        // rm -rf gère aussi bien un dossier réel qu'un symlink. Ensuite npm
        // install réinstalle en lien symbolique (package.json -> chemin local).
        const base = depName.split("/").pop() ?? depName;
        const rmCmd =
          `name="${depName}"; base="${base}"; ` +
          `{ printf '%s\\n' "node_modules/$name"; ` +
          `find node_modules -mindepth 2 -maxdepth 2 -name "$base" ! -path "*/.bin/*" 2>/dev/null; ` +
          `find node_modules -path "*/node_modules/$name" -prune 2>/dev/null; } ` +
          `| sort -u | while IFS= read -r d; do ` +
          `[ -n "$d" ] || continue; ` +
          `if [ -L "$d" ] || [ -f "$d/package.json" ]; then echo "suppression: $d"; rm -rf "$d"; fi; ` +
          `done`;
        await api.runAction(rid(), out, svcPath, rmCmd, bash);
        if (token?.cancelled) return;
        await api.runAction(rid(), out, svcPath, "npm install", bash);
        if (token?.cancelled) return;
        if (wasRunning && project?.start_command) {
          pushLocal(out, "▶ redémarrage", "sys");
          await api.startService(svcId, svcPath, project.start_command, bash, project.port);
        }
      } catch (e) {
        pushLocal(out, `✖ ${e}`, "err");
      } finally {
        setBusyFor(svcId, null);
      }
    },
    [bash, allProjects, running, revealConsole, pushLocal],
  );

  // Lie (chemin local) ou restaure (version) le package dans tous les services
  // qui le déclarent. Renvoie un code (0 = succès).
  const runPackageDep = useCallback(
    async (p: Project, link: boolean, token?: StepToken, out = cmdKey(p.id)): Promise<number> => {
      try {
        const meta = await api.readPackageJson(p.path);
        const value = link ? localLinkValue(p.path) : meta.version;
        const services = await api.packageLinks(servicesForLinks(allProjects), meta.name);
        const present = services.filter((s) => s.present);
        pushLocal(out, `$ ${link ? "Lier" : "Restaurer"} ${meta.name} → ${value}`, "sys");
        if (!present.length) {
          pushLocal(out, `Aucun service n'utilise ${meta.name} — rien à faire.`, "sys");
          return 0;
        }
        for (const s of present) {
          if (token?.cancelled) break;
          try {
            await api.setDepVersion(s.path, meta.name, value);
            pushLocal(out, `✔ ${s.name} — reinstallation…`, "out");
            await postLink(s.id, s.path, meta.name, token);
          } catch (e) {
            pushLocal(out, `✖ ${s.name} : ${e}`, "err");
          }
        }
        pushLocal(out, `✔ terminé (${present.length} service${present.length > 1 ? "s" : ""})`, "sys");
        setLinkVersion((v) => v + 1);
        return token?.cancelled ? 1 : 0;
      } catch (e) {
        pushLocal(out, `✖ ${e}`, "err");
        return 1;
      }
    },
    [allProjects, pushLocal, postLink],
  );

  // Exécute une action (bash, démarrage/arrêt, tests, ou opération de package).
  const executeAction = useCallback(
    async (
      p: Project,
      a: ActionDef,
      branch?: string,
      token?: StepToken,
      out = cmdKey(p.id),
    ): Promise<number> => {
      const runId = token?.runId ?? uid();
      if (a.kind === "start") {
        await startProject(p);
        return 0;
      }
      if (a.kind === "stop") {
        if (running.has(p.id)) await stopProject(p);
        return 0;
      }
      if (a.kind === "restart") {
        if (running.has(p.id)) await stopProject(p);
        await startProject(p);
        return 0;
      }
      // Tout sauf le démarrage / l'arrêt du service : console « Commandes » (ou celle demandée).
      revealConsole(out);
      const run = async (): Promise<number> => {
        if (a.kind === "link") return runPackageDep(p, true, token, out);
        if (a.kind === "restore") return runPackageDep(p, false, token, out);
        if (a.kind === "test") {
          try {
            const res = await api.runTests(runId, out, p.path, a.command || "npm run test:sq", bash);
            setTestResults((m) => ({ ...m, [p.id]: res }));
            return res.failed > 0 ? 1 : 0;
          } catch (e) {
            console.error(e);
            return 1;
          }
        }
        const cmd = a.command.replace("{branch}", branch ?? "");
        return api.runAction(runId, out, p.path, cmd, bash);
      };
      // Suivi par console : fermer la console demande confirmation puis coupe la tâche.
      consoleRuns.current.set(runId, { key: out, token });
      setBusyConsoles((m) => ({ ...m, [out]: (m[out] ?? 0) + 1 }));
      try {
        return await run();
      } finally {
        consoleRuns.current.delete(runId);
        setBusyConsoles((m) => {
          const n = (m[out] ?? 1) - 1;
          const next = { ...m };
          if (n > 0) next[out] = n;
          else delete next[out];
          return next;
        });
      }
    },
    [bash, running, revealConsole, startProject, stopProject, runPackageDep],
  );

  // ----- File d'exécution (jobs) -----
  function patchStep(jobId: string, stepId: string, status: JobStatus) {
    setJobs((js) =>
      js.map((j) =>
        j.id === jobId
          ? { ...j, steps: j.steps.map((s) => (s.id === stepId ? { ...s, status } : s)) }
          : j,
      ),
    );
  }
  function patchJob(jobId: string, status: JobStatus) {
    setJobs((js) => js.map((j) => (j.id === jobId ? { ...j, status } : j)));
  }
  function createJob(title: string, project: Project, plan: StepPlan[]): QJob {
    const steps = plan.map((s) => {
      const id = uid();
      tokensRef.current.set(id, { cancelled: false, runId: uid() });
      return { id, label: s.action.label, status: "pending" as JobStatus };
    });
    return {
      id: uid(),
      title,
      projectId: project.id,
      projectName: project.name,
      steps,
      status: "pending",
      cancellable: true,
    };
  }

  const processJob = useCallback(
    async (job: QJob, project: Project, plan: StepPlan[]): Promise<JobOutcome> => {
      if (jobCancelRef.current.has(job.id)) {
        job.steps.forEach((s) => patchStep(job.id, s.id, "cancelled"));
        patchJob(job.id, "cancelled");
        jobCancelRef.current.delete(job.id);
        return "cancelled";
      }
      patchJob(job.id, "running");
      setBusyFor(project.id, job.title);
      let failed = false;
      let cancelled = false;
      for (let i = 0; i < plan.length; i++) {
        const step = job.steps[i];
        const token = tokensRef.current.get(step.id)!;
        if (token.cancelled) {
          patchStep(job.id, step.id, "cancelled");
          cancelled = true;
          continue;
        }
        patchStep(job.id, step.id, "running");
        let code = 1;
        try {
          code = await executeAction(project, plan[i].action, plan[i].branch, token, plan[i].logTo);
        } catch (e) {
          console.error(e);
          code = 1;
        }
        if (token.cancelled) {
          patchStep(job.id, step.id, "cancelled");
          cancelled = true;
          for (let k = i + 1; k < job.steps.length; k++) {
            const t = tokensRef.current.get(job.steps[k].id);
            if (t) t.cancelled = true;
            patchStep(job.id, job.steps[k].id, "cancelled");
          }
          break;
        }
        if (code !== 0) {
          patchStep(job.id, step.id, "failed");
          failed = true;
          for (let k = i + 1; k < job.steps.length; k++) {
            patchStep(job.id, job.steps[k].id, "cancelled");
          }
          break;
        }
        patchStep(job.id, step.id, "done");
      }
      setBusyFor(project.id, null);
      refreshGitFor(project);
      const outcome: JobOutcome = cancelled ? "cancelled" : failed ? "failed" : "done";
      patchJob(job.id, outcome);
      job.steps.forEach((s) => tokensRef.current.delete(s.id));
      jobCancelRef.current.delete(job.id);
      return outcome;
    },
    [executeAction, refreshGitFor],
  );

  // Enchaîne les jobs d'un même projet (file d'attente par projet) : si une
  // action tourne déjà, la nouvelle attend la fin de la précédente.
  const chain = useCallback(
    (job: QJob, project: Project, plan: StepPlan[]): Promise<JobOutcome> => {
      const prev = projectChains.current.get(project.id) ?? Promise.resolve();
      // Le résultat (fait / échec / annulé) remonte à l'appelant (ex. page git).
      const next = prev.then(() => processJob(job, project, plan)).catch((): JobOutcome => "failed");
      projectChains.current.set(project.id, next.then(() => undefined));
      return next;
    },
    [processJob],
  );

  const runActionOn = useCallback(
    (p: Project, a: ActionDef, branch?: string, logTo?: string) => {
      const plan: StepPlan[] = [{ action: a, branch, logTo }];
      const job = createJob(a.label, p, plan);
      setJobs((js) => [job, ...js]);
      return chain(job, p, plan);
    },
    [chain],
  );

  const runSequenceOn = useCallback(
    async (p: Project, seq: Sequence) => {
      if (!isSequenceValid(seq, allActions, sequences)) return; // séquence invalide : on ne joue pas
      const plan: StepPlan[] = [];
      for (const a of expandActions(seq, allActions, sequences)) {
        if (!actionAllowed(a, p)) continue;
        if (a.needsBranch) {
          const b = await askBranch(p);
          if (!b) continue;
          // Nouvelle branche → création (-b) au lieu d'un simple checkout.
          const action =
            b.isNew && a.command.includes("git checkout {branch}")
              ? { ...a, command: a.command.replace("git checkout {branch}", "git checkout -b {branch}") }
              : a;
          plan.push({ action, branch: b.branch });
        } else {
          plan.push({ action: a });
        }
      }
      if (!plan.length) return;
      const job = createJob(`Séquence « ${seq.name} »`, p, plan);
      setJobs((js) => [job, ...js]);
      await chain(job, p, plan);
    },
    [askBranch, chain, allActions, sequences],
  );

  const cancelStep = useCallback((jobId: string, stepId: string) => {
    const token = tokensRef.current.get(stepId);
    if (token) {
      token.cancelled = true;
      api.cancelAction(token.runId);
    }
    setJobs((js) =>
      js.map((j) =>
        j.id === jobId
          ? {
              ...j,
              steps: j.steps.map((s) =>
                s.id === stepId && (s.status === "running" || s.status === "pending")
                  ? { ...s, status: "cancelled" }
                  : s,
              ),
            }
          : j,
      ),
    );
  }, []);

  const cancelJob = useCallback((jobId: string) => {
    jobCancelRef.current.add(jobId);
    const job = jobsRef.current.find((j) => j.id === jobId);
    job?.steps.forEach((s) => {
      const t = tokensRef.current.get(s.id);
      if (t && (s.status === "running" || s.status === "pending")) {
        t.cancelled = true;
        api.cancelAction(t.runId);
      }
    });
    setJobs((js) =>
      js.map((j) =>
        j.id === jobId
          ? {
              ...j,
              status: "cancelled",
              steps: j.steps.map((s) =>
                s.status === "done" || s.status === "failed" ? s : { ...s, status: "cancelled" },
              ),
            }
          : j,
      ),
    );
  }, []);

  const clearJobs = useCallback(() => {
    setJobs((js) => js.filter((j) => j.status === "running" || j.status === "pending"));
  }, []);

  // Handlers stables passés aux lignes de projets (nécessaire pour que leur
  // mémoïsation tienne : une arrow inline casserait React.memo).
  const onStartRow = useCallback(
    (p: Project) => {
      const a = resolveAction("start");
      if (a) runActionOn(p, a);
    },
    [resolveAction, runActionOn],
  );
  const onStopRow = useCallback(
    (p: Project) => {
      const a = resolveAction("stop");
      if (a) runActionOn(p, a);
    },
    [resolveAction, runActionOn],
  );
  // Ligne fullstack : démarre / arrête tous ses sous-projets d'un coup, en
  // passant par le même chemin qu'un clic sur chaque ligne (action « start » /
  // « stop » résolue, console ouverte, file d'attente).
  const onStartGroup = useCallback(
    (p: Project) => {
      (p.children ?? [])
        .filter((c) => c.start_command && !running.has(c.id) && !busy[c.id])
        .forEach((c) => onStartRow(c));
    },
    [running, busy, onStartRow],
  );
  const onStopGroup = useCallback(
    (p: Project) => {
      (p.children ?? []).filter((c) => running.has(c.id)).forEach((c) => onStopRow(c));
    },
    [running, onStopRow],
  );
  const onRunTestsRow = useCallback(
    (p: Project) => {
      const a = resolveAction("test");
      if (a) runActionOn(p, a);
    },
    [resolveAction, runActionOn],
  );
  const onOpenConsoleRow = useCallback((p: Project) => openConsole(p.id), [openConsole]);

  // Commande saisie manuellement dans la console d'un projet.
  const runCommandIn = useCallback(
    (target: string, command: string) => {
      const base = consoleBase(target);
      const p = allProjects.find((pr) => pr.id === base);
      if (!p) return;
      // Saisie depuis « Lancement » : la commande part dans « Commandes ».
      const out = target === base ? cmdKey(base) : target;
      runActionOn(p, { id: `cmd-${uid()}`, label: command, command, kind: "bash" }, undefined, out);
    },
    [allProjects, runActionOn],
  );

  const checkout = useCallback(
    async (p: Project) => {
      const res = await askBranch(p);
      if (!res || res.branch === gitMap[p.id]?.branch) return null;
      // Nouvelle branche → création (-b) ; sinon bascule simple (git crée le
      // tracking local d'une branche distante au besoin).
      const command = res.isNew ? "git checkout -b {branch}" : "git checkout {branch}";
      const status = await runActionOn(
        p,
        { id: "checkout", label: "Changer de branche", command },
        res.branch,
      );
      // Résultat renvoyé à l'appelant (la page git l'affiche).
      return { branch: res.branch, isNew: res.isNew, status };
    },
    [askBranch, gitMap, runActionOn],
  );

  // ----- Édition du fichier .env -----
  const openEnv = useCallback(
    (p: Project) => {
      setEnvModal({
        projectId: p.id,
        projectName: p.name,
        path: p.path,
        original: "",
        running: running.has(p.id),
        loading: true,
        saving: false,
      });
      api
        .readEnv(p.path)
        .then((content) =>
          setEnvModal((m) =>
            m && m.projectId === p.id ? { ...m, original: content, loading: false } : m,
          ),
        )
        .catch((e) =>
          setEnvModal((m) =>
            m && m.projectId === p.id
              ? { ...m, loading: false, error: String(e) }
              : m,
          ),
        );
    },
    [running],
  );

  const saveEnv = useCallback(
    async (content: string) => {
      const m = envModal;
      if (!m) return;
      const p = allProjects.find((x) => x.id === m.projectId);
      if (!p) return;
      const changed = content !== m.original;
      setEnvModal((cur) => (cur ? { ...cur, saving: true, error: undefined } : cur));
      try {
        await api.saveEnv(p.path, content);
        // Redémarrage uniquement si le contenu a réellement changé et que le
        // service tourne (même logique que l'action « Redémarrer »).
        if (changed && running.has(p.id) && p.start_command) {
          pushLocal(p.id, "▶ .env modifié — redémarrage du service", "sys");
          await stopProject(p);
          await startProject(p);
        }
        setEnvModal(null);
      } catch (e) {
        setEnvModal((cur) => (cur ? { ...cur, saving: false, error: String(e) } : cur));
      }
    },
    [envModal, allProjects, running, pushLocal, stopProject, startProject],
  );

  // ----- Liaison package <-> service -----
  const openPackageLinks = useCallback(
    async (p: Project) => {
      setLinkModal({
        pkg: p,
        depName: "",
        version: "",
        linkValue: localLinkValue(p.path),
        services: [],
        loading: true,
      });
      try {
        const meta = await api.readPackageJson(p.path);
        const services = await api.packageLinks(servicesForLinks(allProjects), meta.name);
        setLinkModal((m) =>
          m && m.pkg.id === p.id
            ? { ...m, depName: meta.name, version: meta.version, services, loading: false }
            : m,
        );
      } catch (e) {
        setLinkModal((m) =>
          m && m.pkg.id === p.id ? { ...m, loading: false, error: String(e) } : m,
        );
      }
    },
    [allProjects],
  );

  const applyLink = useCallback(
    async (svc: ServiceDep, link: boolean) => {
      const m = linkModalRef.current;
      if (!m) return;
      const value = link ? localLinkValue(m.pkg.path) : m.version;
      setLinkBusy(svc.id);
      try {
        await api.setDepVersion(svc.path, m.depName, value);
        await postLink(svc.id, svc.path, m.depName);
        const services = await api.packageLinks(servicesForLinks(allProjects), m.depName);
        setLinkModal((cur) => (cur && cur.pkg.id === m.pkg.id ? { ...cur, services } : cur));
        setLinkVersion((v) => v + 1);
      } catch (e) {
        setLinkModal((cur) => (cur ? { ...cur, error: String(e) } : cur));
      } finally {
        setLinkBusy(null);
      }
    },
    [allProjects, postLink],
  );

  // ----- Séquences générales (multi-services) -----
  const runGeneralSequence = useCallback(
    async (seq: Sequence, targetIds: string[], branch: string) => {
      if (!isSequenceValid(seq, allActions, sequences)) return; // séquence invalide : on ne joue pas
      const expanded = expandActions(seq, allActions, sequences);
      const targets = allProjects.filter((p) => targetIds.includes(p.id));
      const built = targets
        .map((p) => {
          const plan: StepPlan[] = [];
          for (const a of expanded) {
            if (!actionAllowed(a, p)) continue;
            if (a.needsBranch && !branch) continue;
            plan.push({ action: a, branch: a.needsBranch ? branch : undefined });
          }
          return { job: createJob(`Séquence « ${seq.name} »`, p, plan), project: p, plan };
        })
        .filter((b) => b.plan.length > 0);
      if (!built.length) return;
      setJobs((js) => [...built.map((b) => b.job), ...js]);
      // chaque projet s'exécute dans sa propre file (en parallèle entre projets)
      built.forEach((b) => chain(b.job, b.project, b.plan));
    },
    [allProjects, chain, allActions, sequences],
  );

  // ----- Actions globales -----
  const startAll = useCallback(() => {
    allProjects
      .filter((p) => p.start_command && !running.has(p.id) && !busy[p.id])
      .forEach((p) => startProject(p));
  }, [allProjects, running, busy, startProject]);

  const stopAll = useCallback(() => {
    allProjects.filter((p) => running.has(p.id)).forEach((p) => stopProject(p));
  }, [allProjects, running, stopProject]);

  const restartAll = useCallback(() => {
    const a = resolveAction("restart");
    if (!a) return;
    allProjects
      .filter((p) => p.start_command && running.has(p.id))
      .forEach((p) => runActionOn(p, a));
  }, [allProjects, running, runActionOn, resolveAction]);

  // ----- Config -----
  const persist = useCallback(async (next: Config) => {
    setConfig(next);
    await api.saveConfig(next);
  }, []);

  // ----- Connexion base de données -----
  const openDb = useCallback(
    (p: Project) => {
      setDbModal({
        projectId: p.id,
        projectName: p.name,
        env: {},
        keys: [],
        saved: config?.db_connections?.[p.id] ?? null,
        loading: true,
      });
      api
        .readEnv(p.path)
        .then((content) => {
          const env = parseEnv(content);
          setDbModal((m) =>
            m && m.projectId === p.id
              ? { ...m, env, keys: Object.keys(env), loading: false }
              : m,
          );
        })
        .catch((e) =>
          setDbModal((m) =>
            m && m.projectId === p.id ? { ...m, loading: false, error: String(e) } : m,
          ),
        );
    },
    [config],
  );

  // Résout les valeurs (clés .env → valeurs) et teste la connexion côté Rust.
  const resolveAndTest = useCallback(
    async (
      conn: DbConnection,
      env: Record<string, string>,
    ): Promise<{ ok: boolean; message: string }> => {
      const v = resolveDbValues(conn, env);
      if (!v.portValid) {
        return { ok: false, message: `Port invalide : « ${v.portRaw} »` };
      }
      try {
        const version = await api.dbConnect(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
        );
        return { ok: true, message: version };
      } catch (e) {
        return { ok: false, message: String(e) };
      }
    },
    [],
  );

  // Persiste le mapping (sans identifiants) avec le drapeau `verified` : c'est
  // lui qui pilote la couleur du bouton BDD.
  const saveDbConn = useCallback(
    async (projectId: string, conn: DbConnection, ok: boolean) => {
      const cfg = configRef.current;
      if (!cfg) return;
      const saved: DbConnection = { ...conn, verified: ok };
      await persist({
        ...cfg,
        db_connections: { ...cfg.db_connections, [projectId]: saved },
      });
    },
    [persist],
  );

  // Enregistre le mapping puis teste la connexion (depuis la modale).
  const dbConnect = useCallback(
    async (conn: DbConnection): Promise<{ ok: boolean; message: string }> => {
      const m = dbModal;
      if (!m) return { ok: false, message: "Fenêtre fermée." };
      const result = await resolveAndTest(conn, m.env);
      await saveDbConn(m.projectId, conn, result.ok);
      setDbModal((cur) => (cur ? { ...cur, saved: { ...conn, verified: result.ok } } : cur));
      // La modale se ferme en cas de succès : on trace le résultat côté service.
      pushLocal(
        m.projectId,
        result.ok ? `✓ BDD connectée — ${result.message}` : `✗ BDD : ${result.message}`,
        "sys",
      );
      return result;
    },
    [dbModal, resolveAndTest, saveDbConn, pushLocal],
  );

  // Re-teste la connexion enregistrée directement depuis le bouton BDD de la
  // ligne (relit le .env pour résoudre les valeurs). Affiche un loader et met à
  // jour l'état vérifié/non-vérifié selon le résultat.
  const retestDb = useCallback(
    async (p: Project) => {
      const conn = configRef.current?.db_connections?.[p.id];
      if (!conn || dbTesting.has(p.id)) return;
      setDbTesting((s) => new Set(s).add(p.id));
      try {
        const content = await api.readEnv(p.path).catch(() => "");
        const result = await resolveAndTest(conn, parseEnv(content));
        await saveDbConn(p.id, conn, result.ok);
        pushLocal(
          p.id,
          result.ok ? `✓ BDD connectée — ${result.message}` : `✗ BDD : ${result.message}`,
          "sys",
        );
      } finally {
        setDbTesting((s) => {
          const n = new Set(s);
          n.delete(p.id);
          return n;
        });
      }
    },
    [dbTesting, resolveAndTest, saveDbConn, pushLocal],
  );

  // ----- Espace de travail BDD : liste des tables + onglets -----

  /** Ouvre l'espace de travail d'un service : connexion + liste des tables. */
  const openDbWorkspace = useCallback(
    async (p: Project) => {
      const conn = configRef.current?.db_connections?.[p.id];
      if (!conn) return;
      // Espace déjà ouvert pour ce projet : on l'active simplement au lieu de
      // tout reconstruire — les onglets et saisies en cours sont préservés.
      setHttpHidden(true);
      if (dbWsMapRef.current[p.id]) {
        setActiveDbId(p.id);
        setDbWsHidden(false);
        return;
      }
      setActiveDbId(p.id);
      setDbWsHidden(false);
      setDbWsMap((m) => ({
        ...m,
        [p.id]: {
          projectId: p.id,
          projectName: p.name,
          driver: conn.driver,
          database: "",
          tables: [],
          loading: true,
        },
      }));
      setDbActiveTabMap((m) => ({ ...m, [p.id]: null }));
      setDbGraphMap((m) => ({ ...m, [p.id]: EMPTY_DB_GRAPH }));
      setDbGraphOpenMap((m) => ({ ...m, [p.id]: false }));
      setDbSqlOpenMap((m) => ({ ...m, [p.id]: false }));
      graphAskedRef.current.delete(p.id);
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      // Diagnostic : trace la cible réellement résolue (clé base → valeur), pour
      // lever toute ambiguïté quand plusieurs services partagent un serveur.
      pushLocal(
        p.id,
        `🗄 Connexion ${p.name} → ${v.host}:${v.port}/${v.database || "(vide)"} ` +
          `[base via ${conn.databaseKey || "?"}]`,
        "sys",
      );
      const patch = (fn: (s: DbWsState) => DbWsState) => patchWs(p.id, fn);
      if (!v.portValid) {
        patch((s) => ({ ...s, loading: false, error: `Port invalide : « ${v.portRaw} »` }));
        await saveDbConn(p.id, conn, false);
        return;
      }
      try {
        const tables = await api.dbTables(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
        );
        patch((s) => ({ ...s, database: v.database, tables, loading: false }));
        await saveDbConn(p.id, conn, true);
      } catch (e) {
        patch((s) => ({ ...s, loading: false, error: String(e) }));
        await saveDbConn(p.id, conn, false);
      }
    },
    [saveDbConn, pushLocal],
  );

  /** Identifiants BDD d'un projet résolus depuis son .env (rejette sinon). */
  const dbCreds = useCallback(
    async (pid: string) => {
      const conn = configRef.current?.db_connections?.[pid];
      const p = allProjects.find((x) => x.id === pid);
      if (!conn || !p) throw new Error("Connexion introuvable");
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) throw new Error(`Port invalide : « ${v.portRaw} »`);
      return [conn.driver, v.host, v.port, v.user, v.password, v.database] as const;
    },
    [allProjects],
  );

  /** Exécute un script SQL brut sur la base d'un projet. */
  const runDbSql = useCallback(
    async (pid: string, sql: string) => api.dbQuery(...(await dbCreds(pid)), sql),
    [dbCreds],
  );

  /** Enregistre les cellules modifiées depuis un résultat SQL. */
  const applySqlEdits = useCallback(
    async (pid: string, table: string, columns: string[], updates: DbRowUpdate[]) => {
      const res = await api.dbApplyChanges(...(await dbCreds(pid)), table, columns, [], updates, []);
      pushLocal(pid, `💾 ${table} (SQL) : ${res.updated} ligne(s) modifiée(s)`, "sys");
      return res.updated;
    },
    [dbCreds, pushLocal],
  );

  /** Recharge la liste des tables sans toucher aux onglets ouverts. */
  const refreshWsTables = useCallback(async () => {
    const ws = activeWs();
    if (!ws) return;
    const pid = ws.projectId;
    const conn = configRef.current?.db_connections?.[pid];
    const p = allProjects.find((x) => x.id === pid);
    if (!conn || !p) return;
    patchWs(pid, (s) => ({ ...s, loading: true, error: undefined }));
    const content = await api.readEnv(p.path).catch(() => "");
    const v = resolveDbValues(conn, parseEnv(content));
    if (!v.portValid) {
      patchWs(pid, (s) => ({ ...s, loading: false, error: `Port invalide : « ${v.portRaw} »` }));
      return;
    }
    try {
      const tables = await api.dbTables(conn.driver, v.host, v.port, v.user, v.password, v.database);
      patchWs(pid, (s) => ({ ...s, database: v.database, tables, loading: false }));
    } catch (e) {
      patchWs(pid, (s) => ({ ...s, loading: false, error: String(e) }));
    }
  }, [allProjects]);

  /** Charge (ou recharge) un onglet : page 0, avec limite et filtre donnés. */
  const loadTab = useCallback(
    async (
      tabId: string,
      projectId: string,
      table: string,
      limit: number,
      filter: string,
      orderBy: string | null = null,
      orderDir: "asc" | "desc" = "asc",
    ) => {
      const conn = configRef.current?.db_connections?.[projectId];
      const p = allProjects.find((x) => x.id === projectId);
      if (!conn || !p) return;
      const loadId = ++dbLoadSeq.current;
      setDbTabs((ts) =>
        ts.map((t) =>
          t.id !== tabId
            ? t
            : {
                ...t,
                data: {
                  ...t.data,
                  projectId,
                  projectName: p.name,
                  driver: conn.driver,
                  table,
                  // Conserve l'affichage si on recharge la même table.
                  columns: t.data.table === table ? t.data.columns : [],
                  types: t.data.table === table ? t.data.types : [],
                  editors: t.data.table === table ? t.data.editors : [],
                  enums: t.data.table === table ? t.data.enums : [],
                  required: t.data.table === table ? t.data.required : [],
                  fks: t.data.table === table ? t.data.fks : [],
                  rows: t.data.table === table ? t.data.rows : [],
                  loadId,
                  limit,
                  filter,
                  orderBy,
                  orderDir,
                  loading: true,
                  hasMore: false,
                  loadingMore: false,
                  restoreScroll: undefined,
                  error: undefined,
                },
              },
        ),
      );
      // N'applique le résultat que si l'onglet n'a pas été rechargé entre-temps.
      const applyFresh = (fn: (d: DbDataState) => DbDataState) =>
        setDbTabs((ts) =>
          ts.map((t) =>
            t.id === tabId && t.data.loadId === loadId ? { ...t, data: fn(t.data) } : t,
          ),
        );
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) {
        applyFresh((d) => ({ ...d, loading: false, error: `Port invalide : « ${v.portRaw} »` }));
        return;
      }
      try {
        const data = await api.dbTableRows(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          table,
          limit,
          0,
          filter,
          orderBy ?? undefined,
          orderDir,
        );
        applyFresh((d) => ({
          ...d,
          database: v.database,
          columns: data.columns,
          types: data.types,
          editors: data.editors,
          enums: data.enums,
          required: data.required,
          fks: data.fks,
          rows: data.rows,
          loading: false,
          hasMore: data.rows.length >= limit,
        }));
      } catch (e) {
        applyFresh((d) => ({ ...d, loading: false, error: String(e) }));
      }
    },
    [allProjects],
  );

  /** Ouvre une table dans un onglet (ou réactive l'onglet existant). */
  const openTableTab = useCallback(
    (table: string) => {
      const ws = dbWs;
      if (!ws) return;
      // Ouvrir une table quitte le schéma général (clic sur une boîte) et le SQL.
      setDbGraphOpen(false);
      setDbSqlOpen(false);
      const existing = dbTabs.find(
        (t) => t.data.projectId === ws.projectId && t.data.table === table,
      );
      if (existing) {
        setDbActiveTab(existing.id);
        return;
      }
      const id = uid();
      const limit = configRef.current?.db_row_limit ?? 200;
      const data: DbDataState = {
        projectId: ws.projectId,
        projectName: ws.projectName,
        driver: ws.driver,
        database: ws.database,
        table,
        columns: [],
        types: [],
        editors: [],
        enums: [],
        required: [],
        fks: [],
        rows: [],
        loadId: 0,
        limit,
        filter: "",
        orderBy: null,
        orderDir: "asc",
        loading: true,
        hasMore: false,
        loadingMore: false,
      };
      setDbTabs((ts) => [
        ...ts,
        { id, data, navStack: [], view: "data", schema: { table: "", loading: false } },
      ]);
      setDbActiveTab(id);
      void loadTab(id, ws.projectId, table, limit, "");
    },
    [dbWs, dbTabs, loadTab],
  );

  /** Charge la structure de la table affichée dans un onglet. */
  const loadTabSchema = useCallback(
    async (tabId: string) => {
      const tab = dbTabsRef.current.find((t) => t.id === tabId);
      if (!tab) return;
      const { projectId, table } = tab.data;
      const conn = configRef.current?.db_connections?.[projectId];
      const p = allProjects.find((x) => x.id === projectId);
      if (!conn || !p || !table) return;
      // `schema.table` identifie le chargement en cours : un second chargement
      // (autre table) le remplace et rend obsolètes les patchs du premier.
      const patch = (fn: (s: DbSchemaState) => DbSchemaState) =>
        setDbTabs((ts) =>
          ts.map((t) =>
            t.id === tabId && t.schema.table === table ? { ...t, schema: fn(t.schema) } : t,
          ),
        );
      setDbTabs((ts) =>
        ts.map((t) => (t.id === tabId ? { ...t, schema: { table, loading: true } } : t)),
      );
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) {
        patch((s) => ({ ...s, loading: false, error: `Port invalide : « ${v.portRaw} »` }));
        return;
      }
      try {
        const info = await api.dbTableSchema(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          table,
        );
        patch((s) => ({ ...s, info, loading: false }));
      } catch (e) {
        patch((s) => ({ ...s, loading: false, error: String(e) }));
      }
    },
    [allProjects],
  );

  /** Charge le graphe des clés étrangères de la base (une seule lecture, quel
   *  que soit le nombre de vues qui l'affichent). */
  const loadDbGraph = useCallback(async () => {
    const ws = activeWs();
    if (!ws) return;
    const pid = ws.projectId;
    const conn = configRef.current?.db_connections?.[pid];
    const p = allProjects.find((x) => x.id === pid);
    if (!conn || !p) return;
    setDbGraph((g) => ({ ...g, loading: true, error: undefined }), pid);
    const content = await api.readEnv(p.path).catch(() => "");
    const v = resolveDbValues(conn, parseEnv(content));
    if (!v.portValid) {
      setDbGraph((g) => ({ ...g, loading: false, error: `Port invalide : « ${v.portRaw} »` }), pid);
      return;
    }
    try {
      const data = await api.dbGraph(
        conn.driver,
        v.host,
        v.port,
        v.user,
        v.password,
        v.database,
      );
      setDbGraph({ ...data, loading: false, loaded: true }, pid);
    } catch (e) {
      setDbGraph((g) => ({ ...g, loading: false, error: String(e) }), pid);
    }
  }, [allProjects]);

  /** Enregistre la disposition du schéma d'un projet (positions + courbures). */
  const saveGraphLayout = useCallback(
    (projectId: string, layout: DbGraphLayout) => {
      const cfg = configRef.current;
      if (!cfg) return;
      void persist({
        ...cfg,
        db_layouts: { ...(cfg.db_layouts ?? {}), [projectId]: layout },
      });
    },
    [persist],
  );

  /** Charge le graphe à la première demande seulement (le ref évite un second
   *  chargement lorsque plusieurs vues s'affichent dans le même rendu). */
  const graphAskedRef = useRef<Set<string>>(new Set());
  const ensureDbGraph = useCallback(() => {
    const pid = activeDbIdRef.current;
    if (!pid || graphAskedRef.current.has(pid)) return;
    graphAskedRef.current.add(pid);
    void loadDbGraph();
  }, [loadDbGraph]);

  /** Colonnes d'une table, pour les listes déroulantes de l'onglet Structure.
   *  Mémorisées par « projet:table » et vidées au changement d'espace de travail. */
  const loadTableColumns = useCallback(
    async (target: string): Promise<string[]> => {
      const ws = activeWs();
      if (!ws) return [];
      const cacheKey = `${ws.projectId}:${target}`;
      const hit = colCacheRef.current.get(cacheKey);
      if (hit) return hit;
      const conn = configRef.current?.db_connections?.[ws.projectId];
      const p = allProjects.find((x) => x.id === ws.projectId);
      if (!conn || !p) return [];
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) return [];
      try {
        const cols = await api.dbTableColumns(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          target,
        );
        colCacheRef.current.set(cacheKey, cols);
        return cols;
      } catch {
        return [];
      }
    },
    [allProjects],
  );

  /** Applique les modifications de structure d'un onglet (ALTER TABLE). */
  const applyTabSchema = useCallback(
    async (
      tabId: string,
      changes: DbSchemaChange[],
    ): Promise<{ ok: boolean; message: string }> => {
      const tab = dbTabsRef.current.find((t) => t.id === tabId);
      if (!tab) return { ok: false, message: "Onglet fermé." };
      const { projectId, table, limit, filter } = tab.data;
      const conn = configRef.current?.db_connections?.[projectId];
      const p = allProjects.find((x) => x.id === projectId);
      if (!conn || !p) return { ok: false, message: "Service introuvable." };
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) return { ok: false, message: `Port invalide : « ${v.portRaw} »` };
      try {
        const res = await api.dbAlterTable(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          table,
          changes,
        );
        const summary = `${res.added} ajoutée(s), ${res.modified} modifiée(s), ${res.dropped} supprimée(s)`;
        pushLocal(projectId, `🧬 ${table} : ${summary}`, "sys");
        for (const s of res.statements) pushLocal(projectId, `   ${s}`, "sys");
        // Les colonnes ont changé : le cache des listes déroulantes (de cette
        // base) est périmé.
        for (const k of [...colCacheRef.current.keys()])
          if (k.startsWith(`${projectId}:`)) colCacheRef.current.delete(k);
        // Une contrainte a pu créer ou supprimer une clé étrangère.
        if (graphAskedRef.current.has(projectId)) void loadDbGraph();
        // Les colonnes ont changé : structure *et* données doivent être relues.
        await loadTabSchema(tabId);
        void loadTab(tabId, projectId, table, limit, filter);
        return { ok: true, message: summary };
      } catch (e) {
        return { ok: false, message: String(e) };
      }
    },
    [allProjects, loadTabSchema, loadTab, pushLocal, loadDbGraph],
  );

  /** Bascule entre les sous-onglets d'une table ; charge la structure au besoin. */
  const setTabView = useCallback(
    (tabId: string, view: DbTabView) => {
      setDbTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, view } : t)));
      if (view === "relations") {
        ensureDbGraph();
        return;
      }
      if (view !== "schema") return;
      const tab = dbTabsRef.current.find((t) => t.id === tabId);
      // Structure absente ou obsolète (la table a changé en suivant une FK).
      if (tab && !tab.schema.loading && tab.schema.table !== tab.data.table) {
        void loadTabSchema(tabId);
      }
    },
    [loadTabSchema, ensureDbGraph],
  );

  const closeDbTab = useCallback(
    (id: string) => {
      const tab = dbTabs.find((t) => t.id === id);
      const pid = tab?.data.projectId;
      // Onglet suivant choisi parmi ceux de la MÊME base.
      const sameProject = dbTabs.filter((t) => t.data.projectId === pid);
      const idx = sameProject.findIndex((t) => t.id === id);
      const remaining = sameProject.filter((t) => t.id !== id);
      setDbTabs((ts) => ts.filter((t) => t.id !== id));
      if (pid && dbActiveTabMap[pid] === id) {
        setDbActiveTab(remaining[Math.min(idx, remaining.length - 1)]?.id ?? null, pid);
      }
      setDbDirty((d) => {
        const n = { ...d };
        delete n[id];
        return n;
      });
    },
    [dbTabs, dbActiveTabMap],
  );

  /** Active (affiche) une base déjà ouverte. */
  const focusDbWorkspace = useCallback((pid: string) => {
    setActiveDbId(pid);
    setDbWsHidden(false);
    setHttpHidden(true);
  }, []);

  /** Ferme entièrement une base (onglets + état) ; active une autre s'il reste. */
  const closeDbWorkspace = useCallback((pid: string) => {
    const closedIds = new Set(
      dbTabsRef.current.filter((t) => t.data.projectId === pid).map((t) => t.id),
    );
    setDbTabs((ts) => ts.filter((t) => t.data.projectId !== pid));
    setDbDirty((d) => {
      const n = { ...d };
      for (const k of Object.keys(n)) if (closedIds.has(k)) delete n[k];
      return n;
    });
    setDbWsMap((m) => {
      const n = { ...m };
      delete n[pid];
      return n;
    });
    setDbActiveTabMap((m) => {
      const n = { ...m };
      delete n[pid];
      return n;
    });
    setDbGraphMap((m) => {
      const n = { ...m };
      delete n[pid];
      return n;
    });
    setDbGraphOpenMap((m) => {
      const n = { ...m };
      delete n[pid];
      return n;
    });
    setDbSqlOpenMap((m) => {
      const n = { ...m };
      delete n[pid];
      return n;
    });
    graphAskedRef.current.delete(pid);
    for (const k of [...colCacheRef.current.keys()])
      if (k.startsWith(`${pid}:`)) colCacheRef.current.delete(k);
    setActiveDbId((cur) => {
      if (cur !== pid) return cur;
      const rest = Object.keys(dbWsMapRef.current).filter((x) => x !== pid);
      return rest[0] ?? null;
    });
  }, []);

  /** Scroll infini : ajoute la page suivante (OFFSET) aux lignes de l'onglet. */
  const loadMoreTab = useCallback(
    async (tabId: string) => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      const d = tab.data;
      if (d.loading || d.loadingMore || !d.hasMore || loadingMoreRef.current) return;
      const conn = configRef.current?.db_connections?.[d.projectId];
      const p = allProjects.find((x) => x.id === d.projectId);
      if (!conn || !p) return;
      loadingMoreRef.current = true;
      const { table, filter, limit, loadId, orderBy, orderDir } = d;
      const offset = d.rows.length;
      setDbTabs((ts) =>
        ts.map((t) => (t.id === tabId ? { ...t, data: { ...t.data, loadingMore: true } } : t)),
      );
      // Garde anti-course : même onglet, même chargement, même nombre de lignes.
      const applyFresh = (fn: (x: DbDataState) => DbDataState) =>
        setDbTabs((ts) =>
          ts.map((t) =>
            t.id === tabId && t.data.loadId === loadId && t.data.rows.length === offset
              ? { ...t, data: fn(t.data) }
              : t,
          ),
        );
      try {
        const content = await api.readEnv(p.path).catch(() => "");
        const v = resolveDbValues(conn, parseEnv(content));
        if (!v.portValid) {
          applyFresh((x) => ({ ...x, loadingMore: false }));
          return;
        }
        const data = await api.dbTableRows(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          table,
          limit,
          offset,
          filter,
          orderBy ?? undefined,
          orderDir,
        );
        applyFresh((x) => ({
          ...x,
          rows: [...x.rows, ...data.rows],
          loadingMore: false,
          hasMore: data.rows.length >= limit,
        }));
      } catch (e) {
        applyFresh((x) => ({ ...x, loadingMore: false, error: String(e) }));
      } finally {
        loadingMoreRef.current = false;
      }
    },
    [dbTabs, allProjects],
  );

  /** Change la taille de page (persistée en config) et recharge l'onglet. */
  const changeTabLimit = useCallback(
    (tabId: string, limit: number) => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      const cfg = configRef.current;
      if (cfg && cfg.db_row_limit !== limit) void persist({ ...cfg, db_row_limit: limit });
      const d = tab.data;
      void loadTab(tabId, d.projectId, d.table, limit, d.filter, d.orderBy, d.orderDir);
    },
    [dbTabs, persist, loadTab],
  );

  const changeTabFilter = useCallback(
    (tabId: string, filter: string) => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      const d = tab.data;
      void loadTab(tabId, d.projectId, d.table, d.limit, filter, d.orderBy, d.orderDir);
    },
    [dbTabs, loadTab],
  );

  /** Change le tri (ORDER BY côté serveur) et recharge l'onglet depuis la page 0. */
  const changeTabSort = useCallback(
    (tabId: string, orderBy: string | null, orderDir: "asc" | "desc") => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      const d = tab.data;
      void loadTab(tabId, d.projectId, d.table, d.limit, d.filter, orderBy, orderDir);
    },
    [dbTabs, loadTab],
  );

  const refreshTab = useCallback(
    (tabId: string) => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      const d = tab.data;
      void loadTab(tabId, d.projectId, d.table, d.limit, d.filter, d.orderBy, d.orderDir);
    },
    [dbTabs, loadTab],
  );

  /** Suit une clé étrangère dans l'onglet : empile la vue puis charge la cible. */
  const navigateTabFk = useCallback(
    (tabId: string, targetTable: string, filter: string, scrollTop: number) => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return;
      setDbTabs((ts) =>
        ts.map((t) =>
          t.id === tabId ? { ...t, navStack: [...t.navStack, { state: t.data, scrollTop }] } : t,
        ),
      );
      void loadTab(
        tabId,
        tab.data.projectId,
        targetTable,
        configRef.current?.db_row_limit ?? 200,
        filter,
      );
    },
    [dbTabs, loadTab],
  );

  /** Retour : restaure la vue précédente de l'onglet (lignes + scroll). */
  const goBackTab = useCallback((tabId: string) => {
    setDbTabs((ts) =>
      ts.map((t) => {
        if (t.id !== tabId || t.navStack.length === 0) return t;
        const snap = t.navStack[t.navStack.length - 1];
        return {
          ...t,
          data: { ...snap.state, restoreScroll: { top: snap.scrollTop, token: Date.now() } },
          navStack: t.navStack.slice(0, -1),
        };
      }),
    );
  }, []);

  /** Applique en une transaction les changements en attente d'un onglet. */
  const applyTabChanges = useCallback(
    async (
      tabId: string,
      inserts: { column: string; value: string | null }[][],
      updates: DbRowUpdate[],
      deletes: (string | null)[][],
    ): Promise<{ ok: boolean; message: string }> => {
      const tab = dbTabs.find((t) => t.id === tabId);
      if (!tab) return { ok: false, message: "Onglet fermé." };
      const cur = tab.data;
      if (inserts.length === 0 && updates.length === 0 && deletes.length === 0)
        return { ok: true, message: "Rien à enregistrer." };
      const conn = configRef.current?.db_connections?.[cur.projectId];
      const p = allProjects.find((x) => x.id === cur.projectId);
      if (!conn || !p) return { ok: false, message: "Service introuvable." };
      const content = await api.readEnv(p.path).catch(() => "");
      const v = resolveDbValues(conn, parseEnv(content));
      if (!v.portValid) return { ok: false, message: `Port invalide : « ${v.portRaw} »` };
      try {
        const res = await api.dbApplyChanges(
          conn.driver,
          v.host,
          v.port,
          v.user,
          v.password,
          v.database,
          cur.table,
          cur.columns,
          inserts,
          updates,
          deletes,
        );
        const summary = `${res.inserted} ajoutée(s), ${res.updated} modifiée(s), ${res.deleted} supprimée(s)`;
        pushLocal(cur.projectId, `💾 ${cur.table} : ${summary}`, "sys");
        await loadTab(tabId, cur.projectId, cur.table, cur.limit, cur.filter);
        return { ok: true, message: summary };
      } catch (e) {
        return { ok: false, message: String(e) };
      }
    },
    [dbTabs, allProjects, loadTab, pushLocal],
  );
  const onSetupSubmit = useCallback(
    async (srcs: ProjectSource[], b: string, g: string, cmd: string) => {
      // Conserve les séquences / actions d'une éventuelle config incomplète
      // (cas d'une ancienne config sans commande de démarrage).
      await persist({
        ...partialConfig,
        sources: srcs,
        git_bash_path: b,
        git_path: g,
        start_command: cmd,
        command_overrides: partialConfig?.command_overrides ?? {},
        project_links: partialConfig?.project_links ?? {},
        sequences: partialConfig?.sequences?.length ? partialConfig.sequences : DEFAULT_SEQUENCES,
        custom_actions: seedActions(partialConfig?.custom_actions ?? []),
        action_colors: partialConfig?.action_colors ?? {},
        actions_seeded: true,
        db_connections: partialConfig?.db_connections ?? {},
        db_row_limit: partialConfig?.db_row_limit ?? 200,
        db_disabled: partialConfig?.db_disabled ?? {},
      });
      setPartialConfig(null);
    },
    [persist, partialConfig],
  );

  // ----- Commande de démarrage (modal, ouverte par clic droit) -----
  // project = null : édition de la commande par défaut ; sinon, édition de
  // l'exception propre à ce projet.
  const [cmdModal, setCmdModal] = useState<{ project: Project | null } | null>(null);
  const openStartCommand = useCallback(() => setCmdModal({ project: null }), []);
  const openProjectCommand = useCallback((p: Project) => setCmdModal({ project: p }), []);
  const saveStartCommand = useCallback(
    async (cmd: string | null) => {
      const m = cmdModal;
      setCmdModal(null);
      if (!config || !m) return;
      // Le rescan (déclenché par le changement de config) applique la nouvelle
      // commande aux projets ; ceux déjà lancés la prendront au redémarrage.
      if (m.project) {
        const next = { ...(config.command_overrides ?? {}) };
        if (cmd == null) {
          if (!(m.project.id in next)) return;
          delete next[m.project.id];
        } else {
          if (next[m.project.id] === cmd) return;
          next[m.project.id] = cmd;
        }
        await persist({ ...config, command_overrides: next });
      } else {
        if (cmd == null || cmd === config.start_command) return;
        await persist({ ...config, start_command: cmd });
      }
    },
    [cmdModal, config, persist],
  );

  // ----- Lien de dépôt (ouverture + édition) -----
  // Lien effectif d'un projet : override manuel (config), sinon URL détectée (git).
  const repoLinkFor = useCallback(
    (p: Project) => projectLinks[p.id] || gitMap[p.id]?.repo_url || "",
    [projectLinks, gitMap],
  );
  const [repoModal, setRepoModal] = useState<{ project: Project } | null>(null);
  const openUrl = useCallback((url: string) => {
    if (url) void api.openUrl(url);
  }, []);
  const editRepo = useCallback((p: Project) => setRepoModal({ project: p }), []);
  const saveRepoLink = useCallback(
    async (url: string | null) => {
      const m = repoModal;
      setRepoModal(null);
      if (!config || !m) return;
      const next = { ...(config.project_links ?? {}) };
      if (url == null) {
        if (!(m.project.id in next)) return;
        delete next[m.project.id]; // revient à la détection auto
      } else {
        if (next[m.project.id] === url) return;
        next[m.project.id] = url;
      }
      // project_links ne fait pas partie des déclencheurs de scan : pas de rescan.
      await persist({ ...config, project_links: next });
    },
    [repoModal, config, persist],
  );

  // ----- Page de détail d'un projet -----
  const openDetail = useCallback((p: Project) => setDetailPath(p.path), []);

  // ----- Page des modifications git -----
  const openGitChanges = useCallback((p: Project) => setGitChangesPath(p.path), []);

  // Change le type d'un projet : met à jour sa source ET migre les réglages
  // indexés par id (id = "<kind>:<name>", donc l'id change avec le type).
  const changeProjectType = useCallback(
    async (p: Project, kind: ProjectKind) => {
      if (!config || p.kind === kind) return;
      const oldId = p.id;
      const newId = `${kind}:${p.name}`;
      const nextSources = (config.sources ?? []).map((s) => {
        if (s.mode === "single" && samePath(s.path, p.path)) return { ...s, type: kind };
        if (s.mode === "parent" && samePath(s.path, dirname(p.path))) {
          return { ...s, overrides: { ...(s.overrides ?? {}), [basename(p.path)]: kind } };
        }
        return s;
      });
      const renameKey = <T,>(m: Record<string, T> | undefined): Record<string, T> => {
        const next = { ...(m ?? {}) };
        if (oldId in next) {
          next[newId] = next[oldId];
          delete next[oldId];
        }
        return next;
      };
      await persist({
        ...config,
        sources: nextSources,
        command_overrides: renameKey(config.command_overrides),
        project_links: renameKey(config.project_links),
        repo_actions_hidden: renameKey(config.repo_actions_hidden),
        db_connections: renameKey(config.db_connections),
        db_disabled: renameKey(config.db_disabled),
        db_layouts: renameKey(config.db_layouts),
        service_urls: renameKey(config.service_urls),
      });
    },
    [config, persist],
  );

  const setProjectCommand = useCallback(
    async (p: Project, cmd: string | null) => {
      if (!config) return;
      const next = { ...(config.command_overrides ?? {}) };
      if (cmd == null) {
        if (!(p.id in next)) return;
        delete next[p.id];
      } else {
        if (next[p.id] === cmd) return;
        next[p.id] = cmd;
      }
      await persist({ ...config, command_overrides: next });
    },
    [config, persist],
  );

  const setProjectRepo = useCallback(
    async (p: Project, url: string | null) => {
      if (!config) return;
      const next = { ...(config.project_links ?? {}) };
      if (url == null) {
        if (!(p.id in next)) return;
        delete next[p.id];
      } else {
        if (next[p.id] === url) return;
        next[p.id] = url;
      }
      await persist({ ...config, project_links: next });
    },
    [config, persist],
  );

  // Retrait d'un projet depuis sa fiche : retire sa source (projet seul) ou
  // ignore le sous-dossier (dossier parent). Rien pour une partie de full-stack.
  const projectRemoval = (p: Project) => {
    if (!config || p.id.startsWith("fullstack:")) return undefined;
    const sources = config.sources ?? [];
    const single = sources.find((s) => s.mode === "single" && samePath(s.path, p.path));
    if (single) {
      return {
        label: "Retirer le projet",
        desc: "Retire ce dossier de DevLauncher (les fichiers ne sont pas touchés). Il pourra être ré-ajouté.",
        run: () => {
          if (!confirm(`Retirer « ${p.name} » de DevLauncher ?`)) return;
          void persist({ ...config, sources: sources.filter((s) => s !== single) });
        },
      };
    }
    const parent = sources.find((s) => s.mode === "parent" && samePath(s.path, dirname(p.path)));
    if (!parent) return undefined;
    return {
      label: "Ignorer ce sous-dossier",
      desc: `Masque ce projet du dossier « ${basename(parent.path)} ». Réactivable dans Réglages → Projets.`,
      run: () => {
        if (!confirm(`Ignorer « ${p.name} » ?`)) return;
        void persist({
          ...config,
          sources: sources.map((s) =>
            s === parent ? { ...s, overrides: { ...(s.overrides ?? {}), [basename(p.path)]: "ignored" as const } } : s,
          ),
        });
      },
    };
  };

  // Réglage d'URL locale (clic sur le port) : null = défaut (http, sans chemin).
  const setServiceUrl = useCallback(
    async (p: Project, v: ServiceUrl | null) => {
      if (!config) return;
      const next = { ...(config.service_urls ?? {}) };
      if (v == null) {
        if (!(p.id in next)) return;
        delete next[p.id];
      } else next[p.id] = v;
      await persist({ ...config, service_urls: next });
    },
    [config, persist],
  );

  const toggleDbDisabled = useCallback(
    async (p: Project, disabled: boolean) => {
      if (!config) return;
      const next = { ...(config.db_disabled ?? {}) };
      if (disabled) next[p.id] = true;
      else delete next[p.id];
      await persist({ ...config, db_disabled: next });
    },
    [config, persist],
  );

  const toggleRepoAction = useCallback(
    async (p: Project, key: string, hidden: boolean) => {
      if (!config) return;
      const map = { ...(config.repo_actions_hidden ?? {}) };
      const cur = new Set(map[p.id] ?? []);
      if (hidden) cur.add(key);
      else cur.delete(key);
      if (cur.size) map[p.id] = [...cur];
      else delete map[p.id];
      await persist({ ...config, repo_actions_hidden: map });
    },
    [config, persist],
  );

  // ----- Arguments d'un script (clic droit sur un script du menu Actions) -----
  const [scriptArgsModal, setScriptArgsModal] = useState<{
    project: Project;
    action: ActionDef;
  } | null>(null);
  const onRunScriptArgs = useCallback(
    (p: Project, a: ActionDef) => setScriptArgsModal({ project: p, action: a }),
    [],
  );
  const runScriptWithArgs = useCallback(
    (args: string) => {
      const m = scriptArgsModal;
      setScriptArgsModal(null);
      if (!m) return;
      // Arguments passés au script après `--` (convention npm).
      const command = args ? `${m.action.command} -- ${args}` : m.action.command;
      void runActionOn(m.project, { ...m.action, command }, undefined);
    },
    [scriptArgsModal, runActionOn],
  );

  // ----- Onglets console (ordre personnalisable) -----
  const consoleTabs = useMemo(() => {
    const ids = new Set<string>([
      ...running,
      ...openTabs,
      ...Object.keys(logs)
        .filter((k) => logs[k]?.length)
        .map(consoleBase),
    ]);
    for (const c of closedTabs) ids.delete(c); // onglets masqués
    const projOrder = allProjects.map((p) => p.id);
    const arr = [...ids];
    arr.sort((a, b) => {
      const ia = tabOrder.indexOf(a);
      const ib = tabOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
      }
      return projOrder.indexOf(a) - projOrder.indexOf(b);
    });
    return arr.map((id) => ({
      id,
      name: allProjects.find((p) => p.id === id)?.name ?? id.split(":").pop() ?? id,
      running: running.has(id),
    }));
  }, [running, openTabs, closedTabs, logs, allProjects, tabOrder]);

  useEffect(() => {
    if (activeConsole && consoleTabs.find((t) => t.id === activeConsole)) return;
    setActiveConsole(consoleTabs[0]?.id ?? null);
  }, [consoleTabs, activeConsole]);

  // Consoles de l'onglet actif : « Lancement » puis les consoles libres (y compris
  // celles qui ont reçu des logs sans être encore déclarées).
  const activeConsoleSubs = useMemo(() => {
    if (!activeConsole) return [];
    const list = [...(subConsoles[activeConsole] ?? [])];
    for (const k of Object.keys(logs)) {
      if (k !== activeConsole && consoleBase(k) === activeConsole && !list.some((c) => c.key === k)) {
        list.push({ key: k, name: k === cmdKey(activeConsole) ? "Commandes" : `Console ${list.length + 1}` });
      }
    }
    return [
      { key: activeConsole, name: "Lancement", launch: true, busy: running.has(activeConsole) },
      ...list.map((c) => ({ ...c, busy: !!busyConsoles[c.key] })),
    ];
  }, [activeConsole, subConsoles, logs, running, busyConsoles]);
  const activeConsoleKey = activeConsole
    ? activeConsoleSubs.find((c) => c.key === activeSub[activeConsole])?.key ?? activeConsole
    : null;

  // Organisation du tableau de bord : liste à plat ordonnée + dossiers virtuels.
  // `projects` = projets top-level (les enfants fullstack restent imbriqués sous
  // leur parent, jamais dans le layout ni un dossier).
  const cfgFolders = config?.folders ?? [];
  const cfgLayout = config?.project_layout ?? [];
  const layoutNodes = useMemo(
    () => resolveLayout(projects, cfgFolders, cfgLayout),
    [projects, cfgFolders, cfgLayout],
  );

  // Persiste un nouvel état d'organisation (dossiers + ordre racine).
  const persistLayout = useCallback(
    (next: LayoutState) => {
      if (!config) return;
      void persist({ ...config, folders: next.folders, project_layout: next.layout });
    },
    [config, persist],
  );
  // « Fige » l'ordre racine visible actuel dans le layout avant une mutation :
  // sans ça, la 1re action après migration (layout vide) placerait mal l'élément,
  // les autres projets n'étant pas encore explicitement ordonnés.
  const materialized = useCallback((): LayoutState => {
    const rootKeys = layoutNodes.map((n) =>
      n.type === "folder" ? folderKey(n.folder.id) : n.project.id,
    );
    return { folders: cfgFolders, layout: rootKeys };
  }, [layoutNodes, cfgFolders]);

  // Vue courante : struct transitoire pendant un glissement, sinon dérivée de la config.
  const viewStruct = useMemo(() => dragStruct ?? structFrom(layoutNodes), [dragStruct, layoutNodes]);
  const projById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const sensors = useSensors(
    // Seuil de 5 px : un simple clic sur un bouton de la ligne ne démarre pas un drag.
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Conteneur (parent) d'une clé dans une struct donnée. Une clé de dossier
  // ("folder:<id>") vit dans son parent (racine ou autre dossier) → on la cherche ;
  // un id de conteneur (folder.id, sans préfixe) se désigne lui-même.
  const containerOf = useCallback((s: Struct, id: string): string | null => {
    if (id === ROOT) return ROOT;
    if (s.folders[id] !== undefined) return id; // id = conteneur dossier
    if (s.root.includes(id)) return ROOT;
    for (const fid in s.folders) if (s.folders[fid].includes(id)) return fid;
    return null;
  }, []);
  const itemsOf = (s: Struct, c: string): string[] => (c === ROOT ? s.root : s.folders[c] ?? []);
  const withItems = (s: Struct, c: string, items: string[]): Struct =>
    c === ROOT ? { ...s, root: items } : { ...s, folders: { ...s.folders, [c]: items } };

  // Détection de collision : parmi les zones sous le curseur on garde la plus
  // *spécifique* (plus petite aire) — l'entête d'un dossier (son item triable)
  // permet de le placer avant/entre d'autres, tandis que son *corps* (imbriqué,
  // plus petit) sert à ranger dedans. Quand on glisse un DOSSIER, on exclut son
  // propre sous-arbre pour éviter les cycles (dossier dans lui-même/descendant).
  // Dossiers REPLIÉS (pas de corps → l'entête sert de zone de dépôt) : selon ce
  // qu'on glisse, on retire l'un des deux « ids » du dossier fermé pour lever
  // l'ambiguïté sur son entête :
  // - un PROJET → on retire la clé de tri (survol = « ranger dedans », conteneur) ;
  // - un DOSSIER → on retire le conteneur (survol = réordonner ; pour imbriquer
  //   dans un dossier fermé, le déplier d'abord).
  const collapsedSortKeys = useMemo(
    () => new Set(cfgFolders.filter((f) => f.collapsed).map((f) => folderKey(f.id))),
    [cfgFolders],
  );
  const collapsedContainerIds = useMemo(
    () => new Set(cfgFolders.filter((f) => f.collapsed).map((f) => f.id)),
    [cfgFolders],
  );
  const collision: CollisionDetection = useCallback(
    (args) => {
      const activeId = String(args.active.id);
      const draggingFolder = isFolderKey(activeId);
      const exclude = draggingFolder ? collapsedContainerIds : collapsedSortKeys;
      let containers = args.droppableContainers.filter((c) => !exclude.has(String(c.id)));
      if (draggingFolder) {
        const blocked = new Set<string>();
        subtreeKeys(viewStruct, folderIdOf(activeId), blocked);
        containers = containers.filter((c) => !blocked.has(String(c.id)));
      }
      const within = pointerWithin({ ...args, droppableContainers: containers });
      if (within.length > 1) {
        const area = (id: string | number) => {
          const r = args.droppableRects.get(id);
          return r ? r.width * r.height : Number.POSITIVE_INFINITY;
        };
        within.sort((a, b) => area(a.id) - area(b.id));
      }
      return within.length ? within : closestCorners({ ...args, droppableContainers: containers });
    },
    [viewStruct, collapsedSortKeys, collapsedContainerIds],
  );

  const setStruct = (s: Struct) => {
    dragStructRef.current = s;
    setDragStruct(s);
  };
  const onDragStart = useCallback(
    (e: DragStartEvent) => {
      const s = structFrom(layoutNodes);
      setActiveDrag(String(e.active.id));
      setStruct(s);
    },
    [layoutNodes],
  );
  const onDragOver = useCallback(
    (e: DragOverEvent) => {
      const s = dragStructRef.current;
      if (!s || !e.over) return;
      const activeId = String(e.active.id);
      const overId = String(e.over.id);
      const from = containerOf(s, activeId);
      const to = containerOf(s, overId);
      if (!from || !to || from === to) return;
      // Anti-cycle : ne pas faire entrer un dossier dans son propre sous-arbre.
      if (isFolderKey(activeId)) {
        const blocked = new Set<string>();
        subtreeKeys(s, folderIdOf(activeId), blocked);
        if (blocked.has(to)) return;
      }
      const fromItems = itemsOf(s, from).filter((x) => x !== activeId);
      const toItems = [...itemsOf(s, to)];
      const oi = overId === to ? toItems.length : toItems.indexOf(overId);
      toItems.splice(oi < 0 ? toItems.length : oi, 0, activeId);
      setStruct(withItems(withItems(s, from, fromItems), to, toItems));
    },
    [containerOf],
  );
  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const s = dragStructRef.current;
      setActiveDrag(null);
      setDragStruct(null);
      dragStructRef.current = null;
      if (!s || !e.over) return;
      const activeId = String(e.active.id);
      const overId = String(e.over.id);
      const to = containerOf(s, overId);
      const from = containerOf(s, activeId);
      let next = s;
      if (from && to && from === to) {
        const items = itemsOf(s, to);
        const oldI = items.indexOf(activeId);
        const newI = overId === to ? items.length - 1 : items.indexOf(overId);
        if (oldI >= 0 && newI >= 0 && oldI !== newI) next = withItems(s, to, arrayMove(items, oldI, newI));
      }
      persistLayout(stateFromStruct(next, cfgFolders));
    },
    [containerOf, persistLayout, cfgFolders],
  );
  const onDragCancel = useCallback(() => {
    setActiveDrag(null);
    setDragStruct(null);
    dragStructRef.current = null;
  }, []);

  const onNewFolder = useCallback(
    () => persistLayout(createFolderLayout(materialized(), "Nouveau dossier")),
    [materialized, persistLayout],
  );
  const onDeleteFolder = useCallback(
    (id: string) => persistLayout(deleteFolderLayout(materialized(), id)),
    [materialized, persistLayout],
  );
  const onToggleFolder = useCallback(
    (id: string) => persistLayout(toggleFolderCollapsed({ folders: cfgFolders, layout: cfgLayout }, id)),
    [cfgFolders, cfgLayout, persistLayout],
  );
  const onFolderColor = useCallback(
    (id: string, color?: string) =>
      persistLayout(setFolderColorLayout({ folders: cfgFolders, layout: cfgLayout }, id, color)),
    [cfgFolders, cfgLayout, persistLayout],
  );
  const commitFolderName = useCallback(() => {
    if (!editingFolder) return;
    persistLayout(
      renameFolderLayout({ folders: cfgFolders, layout: cfgLayout }, editingFolder, folderNameDraft),
    );
    setEditingFolder(null);
  }, [editingFolder, folderNameDraft, cfgFolders, cfgLayout, persistLayout]);
  const closeFolderMenu = useCallback(() => setFolderMenu(null), []);
  // Ferme le menu contextuel du dossier sur Échap.
  useEffect(() => {
    if (!folderMenu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeFolderMenu();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [folderMenu, closeFolderMenu]);

  // Projet affiché en détail (suivi par chemin, stable au changement de type).
  // On exclut le parent fullstack (purement structurel) : il partage son chemin
  // avec son sous-projet commun, et n'ouvre jamais de page de détail lui-même.
  const detailProject = detailPath
    ? allProjects.find((p) => p.path === detailPath && p.kind !== "fullstack") ?? null
    : null;
  // Referme la page si son projet a disparu (source retirée), hors période de scan.
  useEffect(() => {
    if (detailPath && !scanning && !allProjects.some((p) => p.path === detailPath)) {
      closeDetail();
    }
  }, [detailPath, scanning, allProjects, closeDetail]);

  // Projet dont on affiche les modifications git (même suivi par chemin).
  const gitChangesProject = gitChangesPath
    ? allProjects.find((p) => p.path === gitChangesPath && p.kind !== "fullstack") ?? null
    : null;
  useEffect(() => {
    if (gitChangesPath && !scanning && !allProjects.some((p) => p.path === gitChangesPath)) {
      setGitChangesPath(null);
    }
  }, [gitChangesPath, scanning, allProjects]);

  const serviceSequences = useMemo(() => sequences.filter((s) => !s.global), [sequences]);
  const globalSequences = useMemo(() => sequences.filter((s) => !!s.global), [sequences]);

  // ----- Raccourcis clavier personnalisés (« macros ») -----
  // Libellé de la dernière macro déclenchée (bulle éphémère) ; `n` relance l'animation.
  const [kbFlash, setKbFlash] = useState<{ label: string; n: number } | null>(null);
  useEffect(() => {
    if (!kbFlash) return;
    const t = setTimeout(() => setKbFlash(null), 1400);
    return () => clearTimeout(t);
  }, [kbFlash]);

  const runBinding = (target: BindTarget) => {
    if (target.t === "http") {
      openHttp();
      return setHttpRun({ reqId: target.reqId, n: Date.now() });
    }
    if (target.t === "app") {
      switch (target.cmd) {
        case "startAll":
          return startAll();
        case "stopAll":
          return stopAll();
        case "restartAll":
          return restartAll();
        case "freePorts":
          return void freeAllPorts();
        case "rescan":
          return void rescan();
        case "jobs":
          return setJobsOpen((o) => !o);
        case "settings":
          return setView((v) => (v === "settings" ? "dashboard" : "settings"));
        case "stats":
          return setView((v) => (v === "stats" ? "dashboard" : "stats"));
        case "http":
          return httpOpen && !httpHidden ? setHttpHidden(true) : openHttp();
        case "projectsPanel":
          setGitChangesPath(null);
          setDetailPath(null);
          setView("dashboard");
          return setProjectsHidden((h) => !h);
        case "consoleNew":
          setGitChangesPath(null);
          setDetailPath(null);
          setView("dashboard"); // la console n'est visible que sur le tableau de bord
          return activeConsole && addSubConsole(activeConsole);
        case "consoleNext":
        case "consolePrev": {
          if (!activeConsoleSubs.length) return;
          const i = activeConsoleSubs.findIndex((c) => c.key === activeConsoleKey);
          const n = activeConsoleSubs.length;
          const j = (i + (target.cmd === "consoleNext" ? 1 : n - 1)) % n;
          return openConsole(activeConsoleSubs[j].key);
        }
        case "consoleClose":
          // « Lancement » ne se ferme pas ; une console occupée demande confirmation.
          return activeConsoleKey && closeSubConsole(activeConsoleKey);
        case "dashboard":
          setGitChangesPath(null);
          setDetailPath(null);
          return setView("dashboard");
      }
    }
    if (target.t === "gseq") {
      const s = globalSequences.find((x) => x.id === target.seqId);
      if (s && isSequenceValid(s, allActions, sequences)) setGeneralSeq(s);
      return;
    }
    const p = allProjects.find((x) => x.id === target.pid);
    if (!p) return;
    if (target.t === "projAction") {
      const a = resolveAction(target.actionId);
      if (!a) return;
      if (a.needsBranch) void checkout(p);
      else runActionOn(p, a);
      return;
    }
    if (target.t === "projSeq") {
      const s = serviceSequences.find((x) => x.id === target.seqId);
      if (s) void runSequenceOn(p, s);
      return;
    }
    const stack = p.kind === "fullstack";
    const isRunning = stack
      ? (p.children ?? []).some((c) => running.has(c.id))
      : running.has(p.id);
    const start = () => (stack ? onStartGroup(p) : !isRunning && !busy[p.id] && onStartRow(p));
    const stop = () => (stack ? onStopGroup(p) : isRunning && onStopRow(p));
    switch (target.cmd) {
      case "start":
        return void start();
      case "stop":
        return void stop();
      case "toggle":
        return void (isRunning ? stop() : start());
      case "console":
        setView("dashboard");
        return onOpenConsoleRow(p);
      case "commands":
        setView("dashboard");
        return openConsole(cmdKey(p.id));
      case "newConsole":
        setView("dashboard");
        return addSubConsole(p.id);
      case "detail":
        setView("dashboard");
        return openDetail(p);
      case "git":
        setView("dashboard");
        return openGitChanges(p);
      case "db":
        return void openDbWorkspace(p);
      case "openUrl": {
        const url = serviceUrlFor(p, config?.service_urls?.[p.id]);
        return url && openUrl(url);
      }
    }
  };

  const bindables = useMemo(
    () =>
      buildBindables(allProjects, allActions, sequences, (pid) => !!config?.db_connections?.[pid], httpReqs ?? []),
    [allProjects, allActions, sequences, config?.db_connections, httpReqs],
  );
  // Combinaison → action, recalculé à chaque rendu ; le listener lit la version courante.
  const kbRef = useRef<(e: KeyboardEvent) => void>(() => {});
  kbRef.current = (e: KeyboardEvent) => {
    const keys = config?.keybindings;
    if (!keys || isCapturing() || e.repeat) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    // Dans un champ de saisie, seules les combinaisons « fortes » déclenchent une macro.
    if (isTypingTarget(document.activeElement) && !isStrongCombo(combo)) return;
    const id = Object.keys(keys).find((k) => keys[k] === combo);
    const b = id && bindables.find((x) => x.id === id);
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    runBinding(b.target);
    trackStats.macro(comboKeys(combo).length);
    setKbFlash((f) => ({
      label: b.group === "app" || b.group === "gseq" ? b.label : `${b.groupLabel} · ${b.label}`,
      n: (f?.n ?? 0) + 1,
    }));
  };
  // Succès / badges liés aux raccourcis : nombre attribué (hors obsolètes) et
  // couverture complète des actions globales.
  useEffect(() => {
    const keys = config?.keybindings ?? {};
    const live = bindables.filter((b) => keys[b.id]);
    const globals = bindables.filter((b) => b.group === "app");
    trackStats.setBindings(live.length, globals.every((b) => keys[b.id]));
  }, [config?.keybindings, bindables]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => kbRef.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Télécharge un installeur de mise à jour sans ouvrir le navigateur.
  const downloadUpdate = useCallback(async (asset: UpdateAsset) => {
    setDl({ busy: asset.name });
    try {
      const path = await api.downloadFile(asset.url, asset.name);
      setDl({ done: path });
    } catch (e) {
      setDl({ error: String(e) });
    }
  }, []);

  const runningCount = running.size;
  const canStartAny = allProjects.some(
    (p) => p.start_command && !running.has(p.id) && !busy[p.id],
  );
  const canStopAny = runningCount > 0;
  const activeJobs = jobs.filter((j) => j.status === "running" || j.status === "pending").length;

  // Rend une ligne de projet. `nested` = sous-projet d'un fullstack (indenté,
  // sans chip branche ni bouton dépôt : git géré au niveau du parent).
  const renderRow = (p: Project, nested = false) => {
    // (fullstack) état agrégé des sous-projets : alimente les boutons de groupe.
    const kids = p.kind === "fullstack" ? p.children ?? [] : [];
    const startableKids = kids.filter((c) => c.start_command);
    return (
    <ProjectRow
      key={p.id}
      project={p}
      git={gitMap[p.id]}
      excludedChanges={
        splitCounts(gitMap[p.id]?.files ?? [], config?.changelists?.[p.id]).excluded
      }
      running={running.has(p.id)}
      busy={busy[p.id]}
      portInfo={portInfo[p.id]}
      linkStatus={pkgLinks[p.id]}
      testResult={testResults[p.id]}
      actions={allActions}
      sequences={serviceSequences}
      onStart={onStartRow}
      onStop={onStopRow}
      onAction={runActionOn}
      onSequence={runSequenceOn}
      onOpenConsole={onOpenConsoleRow}
      onCheckout={checkout}
      onRefreshGit={refreshGitFor}
      onLinkPackage={openPackageLinks}
      onFreePort={onFreePort}
      onRunTests={onRunTestsRow}
      onEditEnv={openEnv}
      onDbConnect={openDb}
      onDbRetest={retestDb}
      onDbOpenTables={openDbWorkspace}
      dbConn={config?.db_connections?.[p.id]}
      dbTesting={dbTesting.has(p.id)}
      dbDisabled={!!config?.db_disabled?.[p.id]}
      onEditStartCommand={openProjectCommand}
      repoLink={repoLinkFor(p)}
      onOpenUrl={openUrl}
      serviceUrl={config?.service_urls?.[p.id]}
      onSaveServiceUrl={setServiceUrl}
      onEditRepo={editRepo}
      onOpenDetail={openDetail}
      onOpenGitChanges={openGitChanges}
      hiddenRepoActions={config?.repo_actions_hidden?.[p.id]}
      onRunScriptArgs={onRunScriptArgs}
      dense={rowLayout.dense}
      hidePort={rowLayout.hidePort}
      foldSecondary={rowLayout.fold}
      nested={nested}
      expanded={expandedRows.has(p.id)}
      onToggleExpand={toggleExpanded}
      groupStartable={startableKids.length}
      groupRunning={startableKids.filter((c) => running.has(c.id)).length}
      groupBusy={kids.some((c) => !!busy[c.id])}
      onStartGroup={onStartGroup}
      onStopGroup={onStopGroup}
    />
    );
  };

  // Rend une ligne de projet triable (dnd-kit) : poignée « grip » + la ligne
  // (un projet fullstack embarque ses enfants). Le conteneur (racine/dossier) est
  // porté par le SortableContext parent.
  const renderProjectItem = (p: Project) => {
    const isFs = p.kind === "fullstack";
    return (
      <Sortable id={p.id} key={p.id}>
        {({ setNodeRef, style, isDragging, handle }) => (
          <div
            ref={setNodeRef}
            style={style}
            className={
              "dnd-item" +
              (isFs ? " project-block" + (expandedRows.has(p.id) ? " expanded" : "") : "") +
              (isDragging ? " dragging" : "")
            }
          >
            <span className="row-grip" title="Glisser pour déplacer" {...handle}>
              ⠿
            </span>
            <div className="dnd-item-body">
              {renderRow(p)}
              {isFs && expandedRows.has(p.id) && (p.children ?? []).map((c) => renderRow(c, true))}
            </div>
          </div>
        )}
      </Sortable>
    );
  };

  // Rend un dossier virtuel : entête (poignée, repli, nom, options) + ses enfants
  // (projets ET sous-dossiers, SortableContext imbriqué). Le dossier est lui-même
  // triable dans son parent et une zone de dépôt (`useDroppable`).
  const renderFolder = (folder: ProjectFolder, childKeys: string[]) => {
    const fkey = folderKey(folder.id);
    const collapsed = !!folder.collapsed;
    const editing = editingFolder === folder.id;
    // Entête. `intoOver` = un projet/dossier est survolé pour être rangé dedans
    // (cas replié : l'entête EST la zone de dépôt, d'où la surbrillance).
    const head = (handle: Record<string, unknown>, intoOver: boolean) => (
      <div
        className={"folder-head" + (intoOver ? " into" : "")}
        style={folder.color ? ({ "--folder-color": folder.color } as React.CSSProperties) : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setFolderMenu({ id: folder.id, x: e.clientX, y: e.clientY });
        }}
      >
        <span className="row-grip folder-grip" title="Glisser le dossier" {...handle}>
          ⠿
        </span>
        <button
          className={"fs-chevron" + (collapsed ? "" : " open")}
          title={collapsed ? "Déplier le dossier" : "Replier le dossier"}
          onClick={() => onToggleFolder(folder.id)}
        >
          ▸
        </button>
        <span className="folder-ico" aria-hidden="true">
          📁
        </span>
        {editing ? (
          <input
            className="folder-name-input"
            autoFocus
            value={folderNameDraft}
            onChange={(e) => setFolderNameDraft(e.target.value)}
            onBlur={commitFolderName}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitFolderName();
              else if (e.key === "Escape") setEditingFolder(null);
            }}
          />
        ) : (
          <button
            className="folder-name"
            title="Double-clic pour renommer · clic droit pour les options"
            onDoubleClick={() => {
              setFolderNameDraft(folder.name);
              setEditingFolder(folder.id);
            }}
          >
            {folder.name}
          </button>
        )}
        <span className="folder-count">{childKeys.length}</span>
      </div>
    );
    return (
      <Sortable id={fkey} key={folder.id}>
        {({ setNodeRef, style, isDragging, handle }) => (
          <div ref={setNodeRef} style={style} className={"folder" + (isDragging ? " dragging" : "")}>
            {collapsed ? (
              // Replié : l'entête devient la zone de dépôt « ranger dedans ».
              <Droppable id={folder.id}>
                {({ setNodeRef: setDropRef, isOver }) => (
                  <div ref={setDropRef}>{head(handle, isOver)}</div>
                )}
              </Droppable>
            ) : (
              <>
                {head(handle, false)}
                <Droppable id={folder.id}>
                  {({ setNodeRef: setDropRef, isOver }) => (
                    <div ref={setDropRef} className={"folder-body" + (isOver ? " into" : "")}>
                      <SortableContext items={childKeys} strategy={verticalListSortingStrategy}>
                        {childKeys.map((k) => renderChild(k))}
                      </SortableContext>
                      {childKeys.length === 0 && (
                        <div className="folder-empty">Glissez un projet ou un dossier ici</div>
                      )}
                    </div>
                  )}
                </Droppable>
              </>
            )}
          </div>
        )}
      </Sortable>
    );
  };

  // Rend une clé enfant (projet ou sous-dossier) selon son type — récursif.
  const renderChild = (key: string) => {
    if (isFolderKey(key)) {
      const f = cfgFolders.find((x) => x.id === folderIdOf(key));
      if (!f) return null;
      return renderFolder(f, viewStruct.folders[f.id] ?? []);
    }
    const p = projById.get(key);
    return p ? renderProjectItem(p) : null;
  };

  // Aperçu suivant le curseur pendant un glissement (DragOverlay).
  const renderOverlay = () => {
    if (!activeDrag) return null;
    if (isFolderKey(activeDrag)) {
      const f = cfgFolders.find((x) => x.id === folderIdOf(activeDrag));
      return f ? (
        <div className="folder drag-overlay">
          <div className="folder-head">
            <span className="folder-ico">📁</span>
            <span className="folder-name">{f.name}</span>
          </div>
        </div>
      ) : null;
    }
    const p = projById.get(activeDrag);
    return p ? (
      <div className="dnd-item drag-overlay">
        <div className="dnd-item-body">{renderRow(p)}</div>
      </div>
    ) : null;
  };

  // ----- Rendu -----
  if (!ready) return <div className="boot"><span className="spinner" /> Chargement…</div>;
  if (!config)
    return (
      <Setup
        initialSources={partialConfig?.sources ?? []}
        initialBash={partialConfig?.git_bash_path || DEFAULT_GIT_BASH}
        initialGit={partialConfig?.git_path ?? ""}
        initialCommand={partialConfig?.start_command ?? ""}
        onSubmit={onSetupSubmit}
      />
    );

  return (
    <div className="app">
      <StatsToasts onOpen={() => setView("stats")} />
      {kbFlash && (
        <div className="kb-flash" key={kbFlash.n}>
          ⌨ {kbFlash.label}
        </div>
      )}
      {!config.git_path?.trim() && !gitAskDismissed && (
        <GitPathModal
          bash={bash}
          onSave={(g) => void persist({ ...config, git_path: g })}
          onLater={() => setGitAskDismissed(true)}
        />
      )}
      {update && !updateDismissed && (
        <div className="update-banner">
          <span>
            🎉 Une nouvelle version est disponible : <b>v{update.version}</b>
            <span className="update-cur"> (installée : v{update.current})</span>
          </span>
          <span className="update-actions">
            {dl.done ? (
              <>
                <span className="update-done" title={dl.done}>
                  ✓ Téléchargé dans Téléchargements
                </span>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => api.revealPath(dl.done!)}
                  title={dl.done}
                >
                  Ouvrir le dossier
                </button>
              </>
            ) : (
              <>
                {dl.error && <span className="update-err">{dl.error}</span>}
                {update.msi || update.exe ? (
                  ([update.msi, update.exe].filter(Boolean) as UpdateAsset[]).map((a) => (
                    <button
                      key={a.name}
                      className="btn btn-primary btn-sm"
                      disabled={!!dl.busy}
                      onClick={() => downloadUpdate(a)}
                      title={`${a.name}${a.size ? ` — ${(a.size / 1048576).toFixed(1)} Mo` : ""}`}
                    >
                      {dl.busy === a.name ? (
                        <span className="spinner spinner-xs" />
                      ) : (
                        `⬇ ${a.name.toLowerCase().endsWith(".msi") ? ".msi" : ".exe"}`
                      )}
                    </button>
                  ))
                ) : (
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => api.openUrl(update.url)}
                    title="Aucun installeur trouvé : ouvrir la page de la release"
                  >
                    Télécharger
                  </button>
                )}
              </>
            )}
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setUpdateDismissed(true)}
              title="Masquer jusqu'au prochain démarrage"
            >
              Plus tard
            </button>
          </span>
        </div>
      )}
      <header className="topbar">
        <div className="brand">
          <span className="brand-logo">⚡</span>
          <span className="brand-name">DevLauncher</span>
          <span className="brand-version" title={`Version ${__APP_VERSION__}`}>
            v{__APP_VERSION__}
          </span>
          <TrophyButton
            active={view === "stats"}
            onClick={() => setView((v) => (v === "stats" ? "dashboard" : "stats"))}
          />
        </div>
        <div className="topbar-stats">
          {scanning && (
            <span className="stat scanning">
              <span className="spinner" /> analyse…
            </span>
          )}
        </div>
        <div className="topbar-actions">
          <button
            className="btn btn-start"
            onClick={startAll}
            onContextMenu={(e) => {
              e.preventDefault();
              openStartCommand();
            }}
            disabled={view !== "dashboard" || !canStartAny}
            title={`Commande par défaut : ${startCmd || "non définie"} — clic droit pour la modifier`}
          >
            ▶ Tout démarrer
          </button>
          <button
            className="btn btn-stop"
            onClick={stopAll}
            disabled={view !== "dashboard" || !canStopAny}
          >
            ■ Tout arrêter
          </button>
          <button
            className="btn btn-ghost"
            onClick={restartAll}
            disabled={view !== "dashboard" || !canStopAny}
            title="Redémarrer tous les services actuellement allumés"
          >
            ⟳ Tout redémarrer
          </button>
          <button
            className="btn btn-warn"
            onClick={freeAllPorts}
            disabled={view !== "dashboard" || orphanPorts.length === 0}
            title="Tuer les process externes qui occupent les ports de tes services"
          >
            ⚠ Libérer tout{orphanPorts.length > 0 ? ` (${orphanPorts.length})` : ""}
          </button>
          <div className="dropdown">
            <button
              className="btn btn-ghost"
              disabled={view !== "dashboard"}
              onClick={() => setSeqMenuOpen((o) => !o)}
              title="Lancer une séquence sur plusieurs services"
            >
              ⛓ Séquences ▾
            </button>
            {seqMenuOpen && (
              <>
                <div className="dropdown-backdrop" onClick={() => setSeqMenuOpen(false)} />
                <div className="dropdown-menu">
                  <div className="menu-label">Séquences générales</div>
                  {globalSequences.length === 0 && (
                    <div className="menu-empty">
                      Aucune. Créez-en une dans ⚙ Réglages (case « Générale »).
                    </div>
                  )}
                  {globalSequences.map((s) =>
                    isSequenceValid(s, allActions, sequences) ? (
                      <button
                        key={s.id}
                        className="menu-item menu-seq"
                        style={s.color ? ({ "--item-color": s.color } as React.CSSProperties) : undefined}
                        onClick={() => {
                          setSeqMenuOpen(false);
                          setGeneralSeq(s);
                        }}
                      >
                        ⛓ {s.name}
                      </button>
                    ) : (
                      <button
                        key={s.id}
                        className="menu-item menu-seq menu-item-invalid"
                        disabled
                        title="Séquence invalide : une action ou séquence a été supprimée"
                      >
                        ⚠ {s.name}
                      </button>
                    ),
                  )}
                </div>
              </>
            )}
          </div>
          <button
            className="btn btn-ghost"
            onClick={rescan}
            disabled={scanning}
            title="Re-scanner les dossiers"
          >
            ↻ Scanner
          </button>
          <button
            className={"btn btn-ghost" + (httpOpen && !httpHidden ? " active" : "")}
            onClick={() => (httpOpen && !httpHidden ? setHttpHidden(true) : openHttp())}
            title="Client API : requêtes HTTP enregistrées, collections, environnements"
          >
            ⇄ API
          </button>
          <button
            className={"btn btn-ghost" + (jobsOpen ? " active" : "")}
            onClick={() => setJobsOpen((o) => !o)}
            title="File des actions / séquences en cours"
          >
            ≡ Tâches{activeJobs > 0 ? ` (${activeJobs})` : ""}
          </button>
          <button
            className={"btn btn-ghost" + (view === "settings" ? " active" : "")}
            onClick={() => setView((v) => (v === "settings" ? "dashboard" : "settings"))}
          >
            ⚙ Réglages
          </button>
        </div>
      </header>

      {view === "settings" ? (
        <SettingsView
          config={config}
          projects={allProjects}
          httpReqs={httpReqs}
          onPersist={persist}
          onClose={() => setView("dashboard")}
          onOpenProject={(p) => {
            setDetailFromSettings(true);
            setGitChangesPath(null);
            setDetailPath(p.path);
            setView("dashboard");
          }}
        />
      ) : view === "stats" ? (
        <StatsView projects={allProjects} onClose={() => setView("dashboard")} />
      ) : gitChangesProject ? (
        <GitChangesView
          key={gitChangesProject.id}
          project={gitChangesProject}
          git={gitMap[gitChangesProject.id]}
          gitExe={gitExe}
          repoLink={repoLinkFor(gitChangesProject)}
          hiddenRepoActions={config.repo_actions_hidden?.[gitChangesProject.id]}
          onOpenUrl={openUrl}
          onEditRepo={editRepo}
          protectedBranches={config.protected_branches ?? DEFAULT_PROTECTED_BRANCHES}
          changelists={config.changelists?.[gitChangesProject.id]}
          onChangelists={(next) => {
            const cfg = configRef.current;
            if (!cfg) return;
            // Succès « Ménage » : la liste « Ne jamais committer » se vide.
            const excludedFiles = (c?: typeof next) => {
              const ids = new Set((c?.lists ?? []).filter((l) => l.excluded).map((l) => l.id));
              return Object.values(c?.files ?? {}).filter((id) => ids.has(id)).length;
            };
            if (excludedFiles(cfg.changelists?.[gitChangesProject.id]) > 0 && excludedFiles(next) === 0) trackStats.cleanup();
            const updated: Config = {
              ...cfg,
              changelists: { ...(cfg.changelists ?? {}), [gitChangesProject.id]: next },
            };
            // Mise à jour immédiate de la réf : deux changements rapprochés
            // (déplacement puis nettoyage) ne s'écrasent pas.
            configRef.current = updated;
            void persist(updated);
          }}
          onBack={() => setGitChangesPath(null)}
          onChanged={() => refreshGitFor(gitChangesProject)}
          onCheckout={checkout}
        />
      ) : detailProject ? (
        <ProjectDetail
          key={detailProject.id}
          project={detailProject}
          config={config}
          git={gitMap[detailProject.id]}
          dbConn={config.db_connections?.[detailProject.id]}
          dbDisabled={!!config.db_disabled?.[detailProject.id]}
          running={running.has(detailProject.id)}
          busy={busy[detailProject.id]}
          backLabel={detailFromSettings ? "Réglages" : "Tableau de bord"}
          onBack={closeDetail}
          onChangeType={changeProjectType}
          onSaveServiceUrl={setServiceUrl}
          removal={projectRemoval(detailProject)}
          onSaveCommand={setProjectCommand}
          onSaveRepo={setProjectRepo}
          onStart={onStartRow}
          onStop={onStopRow}
          onEditEnv={openEnv}
          onOpenUrl={openUrl}
          onDbConfigure={openDb}
          onDbOpenTables={openDbWorkspace}
          onDbRetest={retestDb}
          onToggleDbDisabled={toggleDbDisabled}
          hiddenRepoActions={config.repo_actions_hidden?.[detailProject.id]}
          onToggleRepoAction={toggleRepoAction}
        />
      ) : (
        <div className="main" ref={mainRef}>
          {/* Masquée plutôt que démontée : défilement et état du glisser-déposer conservés. */}
          <section
            className="projects"
            ref={projectsRef}
            style={{ width: `${splitPct}%`, display: projectsHidden ? "none" : undefined }}
          >
            <div className="projects-head">
              {/* Ligne cliquable au-dessus des projets : créer un dossier virtuel. */}
              {projects.length > 0 && (
                <button className="add-folder-line" onClick={onNewFolder}>
                  <span className="add-folder-plus">+</span> Nouveau dossier
                </button>
              )}
              <button
                className="projects-collapse"
                onClick={() => setProjectsHidden(true)}
                title="Masquer la liste des projets (console en pleine largeur)"
              >
                «
              </button>
            </div>
            {scanError && <div className="banner-error">{scanError}</div>}

            {scanning && projects.length === 0 && (
              <div className="loading-block">
                <span className="spinner spinner-lg" />
                Analyse des projets…
              </div>
            )}

            {projects.length > 0 && (
              <DndContext
                sensors={sensors}
                collisionDetection={collision}
                onDragStart={onDragStart}
                onDragOver={onDragOver}
                onDragEnd={onDragEnd}
                onDragCancel={onDragCancel}
              >
                <Droppable id={ROOT}>
                  {({ setNodeRef }) => (
                    <div ref={setNodeRef} className="root-list">
                      <SortableContext items={viewStruct.root} strategy={verticalListSortingStrategy}>
                        {viewStruct.root.map((key) => renderChild(key))}
                      </SortableContext>
                    </div>
                  )}
                </Droppable>
                <DragOverlay>{renderOverlay()}</DragOverlay>
              </DndContext>
            )}
            {folderMenu &&
              (() => {
                const f = cfgFolders.find((x) => x.id === folderMenu.id);
                if (!f) return null;
                const W = 210;
                const left = Math.max(8, Math.min(folderMenu.x, window.innerWidth - W - 8));
                const top = Math.max(8, Math.min(folderMenu.y, window.innerHeight - 180));
                return (
                  <>
                    <div
                      className="dropdown-backdrop"
                      onClick={closeFolderMenu}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        closeFolderMenu();
                      }}
                    />
                    <div
                      className="context-menu folder-menu"
                      style={{ position: "fixed", left, top, width: W }}
                    >
                      <div className="menu-title">{f.name}</div>
                      <button
                        className="menu-item"
                        onClick={() => {
                          closeFolderMenu();
                          setFolderNameDraft(f.name);
                          setEditingFolder(f.id);
                        }}
                      >
                        ✎ Renommer
                      </button>
                      <div className="menu-item folder-menu-color">
                        <span>🎨 Couleur</span>
                        <ColorPicker
                          value={f.color}
                          onChange={(c) => onFolderColor(f.id, c || undefined)}
                        />
                      </div>
                      <div className="menu-sep" />
                      <button
                        className="menu-item menu-danger"
                        onClick={() => {
                          closeFolderMenu();
                          onDeleteFolder(f.id);
                        }}
                      >
                        🗑 Supprimer
                      </button>
                    </div>
                  </>
                );
              })()}
            {projects.length === 0 && !scanning && !scanError && (
              <div className="empty">
                {sources.length === 0
                  ? "Aucun projet configuré. Ajoutez-en dans ⚙ Réglages → Projets."
                  : "Aucun projet trouvé dans les sources configurées. Vérifiez ⚙ Réglages → Projets."}
              </div>
            )}
          </section>

          {!projectsHidden && (
            <div className="splitter" onMouseDown={startSplit} title="Glisser pour redimensionner" />
          )}

          <section className="console-pane">
            <Console
              tabs={consoleTabs}
              active={activeConsole}
              setActive={setActiveConsole}
              lines={activeConsoleKey ? logs[activeConsoleKey] ?? [] : []}
              subs={activeConsoleSubs}
              activeSub={activeConsoleKey}
              setActiveSub={openConsole}
              onAddSub={() => activeConsole && addSubConsole(activeConsole)}
              onCloseSub={closeSubConsole}
              onRenameSub={renameSubConsole}
              onReorder={setTabOrder}
              onRunCommand={runCommandIn}
              wrap={config?.console_wrap ?? true}
              prettyJson={config?.console_json ?? true}
              onShowProjects={projectsHidden ? () => setProjectsHidden(false) : undefined}
              onClear={() => {
                if (!activeConsoleKey) return;
                api.clearLogs(activeConsoleKey);
                setLogs((prev) => ({ ...prev, [activeConsoleKey]: [] }));
              }}
              onClose={closeConsole}
            />
          </section>
        </div>
      )}

      {closeAsk && (
        <div className="modal-backdrop" onMouseDown={() => setCloseAsk(null)}>
          <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Fermer « {closeAsk.name} » ?</h3>
              <button className="tab-close" onClick={() => setCloseAsk(null)}>
                ×
              </button>
            </div>
            <p className="cf-p">
              Une tâche est en cours dans cette console. La fermer <b>coupe la tâche</b> et efface sa
              sortie.
            </p>
            <div className="modal-footer">
              <button className="btn btn-ghost" autoFocus onClick={() => setCloseAsk(null)}>
                Annuler
              </button>
              <button
                className="btn btn-stop"
                onClick={() => {
                  closeSubConsole(closeAsk.key, true);
                  setCloseAsk(null);
                }}
              >
                Couper et fermer
              </button>
            </div>
          </div>
        </div>
      )}

      {quitAsk && (
        <div className="modal-backdrop" onMouseDown={() => setQuitAsk(null)}>
          <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Quitter DevLauncher ?</h3>
              <button className="tab-close" onClick={() => setQuitAsk(null)}>
                ×
              </button>
            </div>
            <p className="cf-p">
              {[
                quitAsk.tasks > 0 &&
                  `${quitAsk.tasks} tâche${quitAsk.tasks > 1 ? "s" : ""} en cours`,
                quitAsk.services > 0 &&
                  `${quitAsk.services} service${quitAsk.services > 1 ? "s" : ""} démarré${quitAsk.services > 1 ? "s" : ""}`,
              ]
                .filter(Boolean)
                .join(" et ")}
              . Quitter <b>arrête tout</b> ce qui tourne.
            </p>
            <div className="modal-footer">
              <button className="btn btn-ghost" autoFocus onClick={() => setQuitAsk(null)}>
                Annuler
              </button>
              <button className="btn btn-stop" onClick={confirmQuit}>
                Tout arrêter et quitter
              </button>
            </div>
          </div>
        </div>
      )}

      {branchModal && (
        <BranchModal
          state={branchModal}
          onConfirm={(branch, isNew) => closeBranch({ branch, isNew })}
          onCancel={() => closeBranch(null)}
        />
      )}

      {linkModal && (
        <PackageLinkModal
          state={linkModal}
          busyId={linkBusy}
          onApply={applyLink}
          onClose={() => setLinkModal(null)}
        />
      )}

      {envModal && (
        <EnvModal
          state={envModal}
          onSave={saveEnv}
          onCancel={() => setEnvModal(null)}
        />
      )}

      {dbModal && (
        <DbConnectionModal
          state={dbModal}
          onConnect={dbConnect}
          onCancel={() => setDbModal(null)}
        />
      )}

      {/* Chaque base ouverte a son propre espace, tous montés en permanence :
          basculer de l'une à l'autre ne perd aucune saisie. Seule la base active
          et non réduite est visible. */}
      {Object.values(dbWsMap).map((ws) => {
        const pid = ws.projectId;
        const wsTabs = dbTabs.filter((t) => t.data.projectId === pid);
        const graphThis = dbGraphMap[pid] ?? EMPTY_DB_GRAPH;
        const sqlOpenThis = dbSqlOpenMap[pid] ?? false;
        const graphOpenThis = (dbGraphOpenMap[pid] ?? false) && !sqlOpenThis;
        const pinnedOpen = graphOpenThis || sqlOpenThis;
        const activeTabThis = dbActiveTabMap[pid] ?? null;
        const visible = pid === activeDbId && !dbWsHidden;
        return (
          <DbWorkspaceView
            key={pid}
            state={ws}
            hidden={!visible}
            tabs={wsTabs.map((t) => ({
              id: t.id,
              label: t.data.table,
              dirty: dbDirty[t.id] ?? 0,
            }))}
            activeId={pinnedOpen ? null : activeTabThis}
            graphOpen={graphOpenThis}
            onOpenGraph={() => {
              setDbGraphOpen(true, pid);
              ensureDbGraph();
            }}
            sqlOpen={sqlOpenThis}
            onOpenSql={() => setDbSqlOpen(true, pid)}
            onOpenTable={openTableTab}
            onSelectTab={(id) => {
              setDbGraphOpen(false, pid);
              setDbSqlOpen(false, pid);
              setDbActiveTab(id, pid);
            }}
            onCloseTab={closeDbTab}
            onRefreshTables={refreshWsTables}
            onMinimize={() => setDbWsHidden(true)}
            onClose={() => closeDbWorkspace(pid)}
          >
            {/* Tous les onglets restent montés (état local préservé) ; seul
                l'onglet actif est visible. */}
            {wsTabs.map((t) => (
              <div
                key={t.id}
                className="dbws-tabpanel"
                style={{ display: t.id === activeTabThis && !pinnedOpen ? "flex" : "none" }}
              >
                <div className="dbsub-tabs">
                  <button
                    className={"dbsub-tab" + (t.view === "data" ? " on" : "")}
                    onClick={() => setTabView(t.id, "data")}
                    title="Lignes de la table"
                  >
                    ▤ Données
                  </button>
                  <button
                    className={"dbsub-tab" + (t.view === "schema" ? " on" : "")}
                    onClick={() => setTabView(t.id, "schema")}
                    title="Colonnes, types, contraintes et index"
                  >
                    🧬 Structure
                  </button>
                  <button
                    className={"dbsub-tab" + (t.view === "relations" ? " on" : "")}
                    onClick={() => setTabView(t.id, "relations")}
                    title="Schéma des tables liées par clé étrangère"
                  >
                    🔗 Relations
                  </button>
                </div>
                {/* Les deux vues restent montées : les modifications en attente du
                    tableau survivent au passage par la structure. */}
                <div
                  className="dbsub-panel"
                  style={{ display: t.view === "data" ? "flex" : "none" }}
                >
                  <DbTableDataView
                    state={t.data}
                    active={visible && !pinnedOpen && t.id === activeTabThis && t.view === "data"}
                    onLimitChange={(n) => changeTabLimit(t.id, n)}
                    onFilterChange={(f) => changeTabFilter(t.id, f)}
                    onSort={(col, dir) => changeTabSort(t.id, col, dir)}
                    onRefresh={() => refreshTab(t.id)}
                    onApply={(ins, upd, del) => applyTabChanges(t.id, ins, upd, del)}
                    onLoadMore={() => loadMoreTab(t.id)}
                    onNavigateFk={(table, filter, scrollTop) =>
                      navigateTabFk(t.id, table, filter, scrollTop)
                    }
                    onBack={() => goBackTab(t.id)}
                    canBack={t.navStack.length > 0}
                    onDirtyChange={(n) =>
                      setDbDirty((d) => (d[t.id] === n ? d : { ...d, [t.id]: n }))
                    }
                  />
                </div>
                <div
                  className="dbsub-panel"
                  style={{ display: t.view === "schema" ? "flex" : "none" }}
                >
                  <DbTableSchemaView
                    table={t.data.table}
                    state={t.schema}
                    active={visible && !pinnedOpen && t.id === activeTabThis && t.view === "schema"}
                    driver={ws.driver}
                    tables={ws.tables}
                    onLoadColumns={loadTableColumns}
                    onRefresh={() => loadTabSchema(t.id)}
                    onOpenTable={openTableTab}
                    onApply={(changes) => applyTabSchema(t.id, changes)}
                  />
                </div>
                <div
                  className="dbsub-panel"
                  style={{ display: t.view === "relations" ? "flex" : "none" }}
                >
                  <DbRelationsView
                    state={graphThis}
                    focus={t.data.table}
                    onRefresh={loadDbGraph}
                    onOpenTable={openTableTab}
                  />
                </div>
              </div>
            ))}
            {/* Schéma général : monté avec les onglets, visible seul quand actif. */}
            <div
              className="dbws-tabpanel"
              style={{ display: graphOpenThis ? "flex" : "none" }}
            >
              <DbRelationsView
                state={graphThis}
                active={graphOpenThis && visible}
                savedLayout={config?.db_layouts?.[pid] ?? null}
                onSaveLayout={(layout) => saveGraphLayout(pid, layout)}
                onRefresh={loadDbGraph}
                onOpenTable={openTableTab}
              />
            </div>
            {/* Interpréteur SQL brut : toujours monté (saisie et résultats conservés). */}
            <div
              className="dbws-tabpanel"
              style={{ display: sqlOpenThis ? "flex" : "none" }}
            >
              <DbSqlView
                projectId={pid}
                onRun={(sql) => runDbSql(pid, sql)}
                onApply={(table, columns, updates) => applySqlEdits(pid, table, columns, updates)}
                onSchemaChanged={() => {
                  void refreshWsTables();
                  // Schéma complet déjà chargé : on le relit (colonnes de l'autocomplétion).
                  if (graphThis.loaded) void loadDbGraph();
                }}
                driver={ws.driver}
                tables={ws.tables}
                graphTables={graphThis.tables}
                onNeedSchema={ensureDbGraph}
              />
            </div>
          </DbWorkspaceView>
        );
      })}

      {/* Barre des bases ouvertes (bas-droite) : bascule + fermeture. Masquée sur
          la page git (modifications, résolution de conflits) : inutile là, et
          elle recouvrait les boutons du bas (Appliquer, Accepter…). */}
      {httpOpen && (
        <HttpWorkspace
          hidden={httpHidden}
          projects={allProjects}
          serviceUrls={serviceUrls}
          runRequest={httpRun}
          onRunHandled={clearHttpRun}
          onStore={onHttpStore}
          onMinimize={() => setHttpHidden(true)}
          onClose={() => {
            setHttpOpen(false);
            setHttpDirty(0);
          }}
          onDirty={setHttpDirty}
        />
      )}

      {!gitChangesProject &&
        ((Object.keys(dbWsMap).length > 0 && (dbWsHidden || Object.keys(dbWsMap).length > 1)) ||
          (httpOpen && httpHidden)) && (
          <div className="dbws-taskbar">
            {httpOpen && httpHidden && (
              <div className="dbws-pill">
                <button
                  className="dbws-pill-main"
                  onClick={() => openHttp()}
                  title="Afficher le client API (onglets et saisies conservés)"
                >
                  <span className="dbws-restore-ico">⇄</span>
                  <span className="dbws-restore-label">API</span>
                  {httpDirty > 0 && (
                    <span className="dbws-restore-badge" title={`${httpDirty} onglet(s) non enregistré(s)`}>
                      {httpDirty}
                    </span>
                  )}
                </button>
                <button
                  className="dbws-pill-close"
                  onClick={() => {
                    if (httpDirty && !confirm(`${httpDirty} onglet(s) non enregistré(s) seront perdus. Fermer le client API ?`))
                      return;
                    setHttpOpen(false);
                    setHttpDirty(0);
                  }}
                  title="Fermer le client API"
                >
                  ×
                </button>
              </div>
            )}
            {Object.values(dbWsMap).map((ws) => {
              const pid = ws.projectId;
              const total = dbTabs
                .filter((t) => t.data.projectId === pid)
                .reduce((a, t) => a + (dbDirty[t.id] ?? 0), 0);
              const current = pid === activeDbId && !dbWsHidden;
              return (
                <div key={pid} className={"dbws-pill" + (current ? " on" : "")}>
                  <button
                    className="dbws-pill-main"
                    onClick={() => focusDbWorkspace(pid)}
                    title="Afficher cette base (vos saisies sont conservées)"
                  >
                    <span className="dbws-restore-ico">🗄</span>
                    <span className="dbws-restore-label">
                      {ws.database || ws.projectName}
                    </span>
                    {total > 0 && (
                      <span
                        className="dbws-restore-badge"
                        title={`${total} modification(s) non enregistrée(s)`}
                      >
                        {total}
                      </span>
                    )}
                  </button>
                  <button
                    className="dbws-pill-close"
                    onClick={() => closeDbWorkspace(pid)}
                    title="Fermer cette base"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}

      {cmdModal && (
        <StartCommandModal
          project={cmdModal.project}
          defaultCommand={startCmd}
          override={cmdModal.project ? cmdOverrides[cmdModal.project.id] ?? null : null}
          onSave={saveStartCommand}
          onCancel={() => setCmdModal(null)}
        />
      )}

      {scriptArgsModal && (
        <ScriptArgsModal
          projectName={scriptArgsModal.project.name}
          action={scriptArgsModal.action}
          onRun={runScriptWithArgs}
          onCancel={() => setScriptArgsModal(null)}
        />
      )}

      {repoModal && (
        <RepoLinkModal
          project={repoModal.project}
          autoUrl={gitMap[repoModal.project.id]?.repo_url ?? ""}
          override={projectLinks[repoModal.project.id] ?? null}
          onSave={saveRepoLink}
          onCancel={() => setRepoModal(null)}
        />
      )}

      {generalSeq && (
        <GeneralSequenceModal
          sequence={generalSeq}
          projects={allProjects}
          actions={allActions}
          sequences={sequences}
          onRun={(ids, branch) => {
            const seq = generalSeq;
            setGeneralSeq(null);
            runGeneralSequence(seq, ids, branch);
          }}
          onClose={() => setGeneralSeq(null)}
        />
      )}

      {jobsOpen && (
        <TaskQueue
          jobs={jobs}
          onCancelJob={cancelJob}
          onCancelStep={cancelStep}
          onClear={clearJobs}
          onClose={() => setJobsOpen(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Vue Réglages : catégories à gauche (façon paramètres Android), contenu à droite
// ---------------------------------------------------------------------------

type SettingsTab =
  | "projects"
  | "actions"
  | "sequences"
  | "git"
  | "console"
  | "system"
  | "appearance"
  | "mouse"
  | "shortcuts";

interface SettingsCategory {
  id: SettingsTab;
  label: string;
  desc: string;
  icon: string;
  color: string;
  /** Mots-clés supplémentaires pour la recherche. */
  keywords: string;
}

const SETTINGS_SECTIONS: { title: string; items: SettingsCategory[] }[] = [
  {
    title: "Espace de travail",
    items: [
      { id: "projects", label: "Projets", desc: "Sources, démarrage, URL, BDD", icon: "folder", color: "#4f8cff", keywords: "dossier parent source scan url port http https localhost ouvrir front service package commande start npm exception lancer démarrer démarrage base de données bdd sql mariadb postgres connexion" },
      { id: "actions", label: "Actions", desc: "Actions personnalisées, couleurs", icon: "zap", color: "#e3b341", keywords: "couleur menu commande npm tests nettoyage fixes" },
      { id: "sequences", label: "Séquences", desc: "Enchaînements d'actions", icon: "link", color: "#b49cff", keywords: "séquence étapes générale enchaîner plusieurs projets" },
    ],
  },
  {
    title: "Outils",
    items: [
      { id: "git", label: "Git", desc: "git.exe, branches protégées", icon: "branch", color: "#f0883e", keywords: "branche protégée commit push pull exécutable chemin release main master" },
      { id: "console", label: "Console", desc: "Retour à la ligne, JSON", icon: "terminal", color: "#56d4dd", keywords: "logs lignes json couleurs wrap" },
      { id: "system", label: "Système", desc: "Git Bash, Windows, notifications", icon: "monitor", color: "#8b9cb3", keywords: "bash chemin démarrage windows autostart badges succès notifier trophée" },
    ],
  },
  {
    title: "Interface",
    items: [
      { id: "appearance", label: "Animations", desc: "Durée des transitions", icon: "sparkles", color: "#a5d65c", keywords: "animation transition vitesse rapide lente aucune" },
      { id: "mouse", label: "Souris", desc: "Défilement horizontal, molette", icon: "mouse", color: "#ff8a80", keywords: "molette défilement horizontal logitech mx master pouce scroll fluide" },
      { id: "shortcuts", label: "Raccourcis clavier", desc: "Touches et macros", icon: "keyboard", color: "#79b8ff", keywords: "raccourci touche macro clavier keybinding" },
    ],
  },
];

const SETTINGS_CATEGORIES = SETTINGS_SECTIONS.flatMap((s) => s.items);

/** Minuscules sans accents, pour la recherche. */
const normSearch = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

// Dernière catégorie ouverte : on y revient à la réouverture des réglages.
let lastSettingsTab: SettingsTab = "projects";

function SettingsView({
  config,
  projects,
  httpReqs,
  onPersist,
  onClose,
  onOpenProject,
}: {
  config: Config;
  projects: Project[];
  /** Requêtes du client API (raccourcis) ; null = pas encore lues. */
  httpReqs: RequestRef[] | null;
  onPersist: (c: Config) => Promise<void>;
  onClose: () => void;
  /** Ouvre la fiche complète d'un projet (au clic dans l'arbre). */
  onOpenProject: (p: Project) => void;
}) {
  // Brouillon de travail : source de vérité pendant l'édition. La persistance est
  // automatique (immédiate sur ajout/suppression, différée sur la saisie de texte),
  // l'utilisateur n'a donc plus rien à « enregistrer ».
  const [draft, setDraft] = useState<Config>(config);
  const [tab, setTabState] = useState<SettingsTab>(lastSettingsTab);
  const setTab = (t: SettingsTab) => {
    lastSettingsTab = t;
    setTabState(t);
  };
  const [search, setSearch] = useState("");
  const [seqTab, setSeqTab] = useState<"project" | "general">("project");
  const [autoStart, setAutoStart] = useState(false);
  // Réglages de défilement horizontal : propres au poste (localStorage), appliqués aussitôt.
  const [hscroll, setHscroll] = useState(getHScrollSettings);
  // Réglage stocké dans stats.json, appliqué immédiatement (hors brouillon).
  const statsNotify = useStats().notify;
  // Durée des animations : propre au poste (localStorage), appliquée aussitôt.
  const [motionMs, setMotionMs] = useState(getMotionDuration);
  const changeMotion = (ms: number) => {
    setMotionDuration(ms);
    setMotionMs(getMotionDuration());
  };
  const changeHscroll = (p: Partial<typeof hscroll>) => {
    setHScrollSettings(p);
    setHscroll(getHScrollSettings());
  };
  const [pending, setPending] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const draftRef = useRef(draft);
  const pendingRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const settingsActions = [...BUILTIN_ACTIONS, ...draft.custom_actions].map((a) => ({
    ...a,
    color: draft.action_colors[a.id],
  }));
  const missingBash = !draft.git_bash_path.trim();
  const missingCommand = !draft.start_command.trim();
  const missingRequired = missingBash || missingCommand;
  // Catégories dont un champ requis est vide (pastille d'alerte dans la liste).
  const needsAttention: Partial<Record<SettingsTab, boolean>> = {
    system: missingBash,
    projects: missingCommand,
  };

  useEffect(() => {
    autostart.isEnabled().then(setAutoStart).catch(() => {});
  }, []);

  const flush = useCallback(async () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const d = draftRef.current;
    // On ne persiste jamais une config invalide (un champ requis vidé). Les
    // sources peuvent être vides (l'utilisateur peut tout retirer puis ré-ajouter).
    if (!d.git_bash_path.trim() || !d.start_command.trim()) {
      return;
    }
    pendingRef.current = false;
    setPending(false);
    await onPersist({
      ...d,
      git_bash_path: d.git_bash_path.trim(),
      git_path: (d.git_path ?? "").trim(),
      start_command: d.start_command.trim(),
      // Les exceptions vidées reviennent à la commande par défaut.
      command_overrides: Object.fromEntries(
        Object.entries(d.command_overrides)
          .map(([id, cmd]) => [id, cmd.trim()])
          .filter(([, cmd]) => cmd),
      ),
      sequences: d.sequences,
      custom_actions: d.custom_actions,
      action_colors: d.action_colors,
      actions_seeded: d.actions_seeded,
      db_connections: d.db_connections ?? {},
      db_row_limit: d.db_row_limit ?? 200,
      db_disabled: d.db_disabled ?? {},
    });
    setSavedAt(Date.now());
  }, [onPersist]);

  // Flush du brouillon en attente à la fermeture de la vue (démontage).
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(
    () => () => {
      if (pendingRef.current) flushRef.current();
    },
    [],
  );

  // Applique une modification au brouillon puis planifie sa sauvegarde.
  // `debounce` diffère l'écriture (saisie de texte) pour ne pas persister à chaque frappe.
  function patch(partial: Partial<Config>, debounce = false) {
    const next = { ...draftRef.current, ...partial };
    draftRef.current = next;
    setDraft(next);
    pendingRef.current = true;
    setPending(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (debounce) {
      saveTimer.current = setTimeout(() => void flush(), 500);
    } else {
      void flush();
    }
  }

  // Sauvegarde immédiate sur ajout/suppression (la taille change), différée sur édition.
  const commitActions = (next: ActionDef[]) =>
    patch({ custom_actions: next }, next.length === draftRef.current.custom_actions.length);
  const commitSequences = (next: Sequence[]) =>
    patch({ sequences: next }, next.length === draftRef.current.sequences.length);

  // Couleur d'affichage d'une action : "" = réinitialise (retire l'entrée).
  // Débouncé : le picker « Perso. » émet onChange en continu pendant le drag ;
  // l'aperçu (draft) se met à jour tout de suite, la sauvegarde après 500 ms.
  const setColor = (id: string, color: string) => {
    const next = { ...draftRef.current.action_colors };
    if (color) next[id] = color;
    else delete next[id];
    patch({ action_colors: next }, true);
  };

  const overrides = draft.command_overrides;

  async function toggleAutoStart(v: boolean) {
    try {
      if (v) await autostart.enable();
      else await autostart.disable();
      setAutoStart(v);
    } catch (e) {
      console.error(e);
    }
  }

  // Recherche : filtre les catégories sur leur nom, leur résumé et leurs mots-clés.
  const q = normSearch(search.trim());
  const visibleSections = SETTINGS_SECTIONS.map((s) => ({
    ...s,
    items: q
      ? s.items.filter((c) => normSearch(`${c.label} ${c.desc} ${c.keywords}`).includes(q))
      : s.items,
  })).filter((s) => s.items.length > 0);

  const current = SETTINGS_CATEGORIES.find((c) => c.id === tab) ?? SETTINGS_CATEGORIES[0];

  function renderContent() {
    switch (tab) {
      case "projects":
        return (
          <>
            <SettingsGroup title="Commande de démarrage par défaut">
              <SettingRow
                stacked
                desc="Lancée via Git Bash dans le dossier de chaque projet démarrable. Un projet peut avoir sa propre commande : cliquez-le dans l'arbre."
                error={missingCommand && "Champ requis pour enregistrer."}
              >
                <input
                  className="plist-mono-input"
                  value={draft.start_command}
                  onChange={(e) => patch({ start_command: e.target.value }, true)}
                  onBlur={() => void flush()}
                  placeholder={START_COMMAND_PLACEHOLDER}
                  spellCheck={false}
                />
              </SettingRow>
            </SettingsGroup>

            <h3 className="prefs-group-title prefs-tree-title">Projets</h3>
            <p className="prefs-page-desc">
              Un projet = un dossier. Un dossier parent : chaque sous-dossier devient un projet, réanalysé à chaque
              scan. Cliquez un projet pour ouvrir sa fiche complète (type, démarrage, URL, dépôt, base de données) ; un dossier pour ses réglages.
            </p>
            <ProjectSources
              sources={draft.sources}
              onChange={(s) => patch({ sources: s })}
              projects={projects}
              urls={draft.service_urls ?? {}}
              onUrlChange={(pid, v, debounce) => {
                const next = { ...(draftRef.current.service_urls ?? {}) };
                if (isDefaultServiceUrl(v)) delete next[pid];
                else next[pid] = v;
                patch({ service_urls: next }, debounce);
              }}
              startCommand={draft.start_command}
              commandOverrides={overrides}
              onCommandChange={(pid, cmd, debounce) => {
                const next = { ...draftRef.current.command_overrides };
                if (cmd === null) delete next[pid];
                else next[pid] = cmd;
                patch({ command_overrides: next }, debounce);
              }}
              onCommandBlur={() => void flush()}
              onOpenProject={onOpenProject}
              dbDisabled={draft.db_disabled ?? {}}
              dbConfigured={(pid) => !!draft.db_connections?.[pid]}
              onDbToggle={(pid, on) => {
                const next = { ...(draftRef.current.db_disabled ?? {}) };
                if (on) delete next[pid];
                else next[pid] = true;
                patch({ db_disabled: next });
              }}
            />
          </>
        );

      case "actions":
        return (
          <>
            <SettingsGroup
              bare
              title="Actions personnalisées"
              desc="Proposées dans le menu Actions des projets et dans les séquences. Cliquez une action pour la modifier."
            >
              <CustomActionManager
                actions={draft.custom_actions}
                colors={draft.action_colors}
                onChange={commitActions}
                onColor={setColor}
              />
            </SettingsGroup>

            <SettingsGroup title="Actions fixes" desc="Intégrées et non modifiables : seule leur couleur se règle.">
              <div className="fixed-action-chips">
                {CORE_ACTIONS.map((a) => (
                  <div className="fixed-action-chip" key={a.id}>
                    <ColorPicker value={draft.action_colors[a.id]} onChange={(c) => setColor(a.id, c)} />
                    <span style={draft.action_colors[a.id] ? { color: draft.action_colors[a.id] } : undefined}>
                      {a.label}
                    </span>
                  </div>
                ))}
              </div>
            </SettingsGroup>
          </>
        );

      case "sequences":
        return (
          <>
            <div className="prefs-toolbar">
              <Segmented
                value={seqTab}
                onChange={setSeqTab}
                options={[
                  { value: "project", label: "Par projet" },
                  { value: "general", label: "Générales" },
                ]}
              />
            </div>
            <SettingsGroup
              bare
              desc={
                seqTab === "project"
                  ? "Jouées depuis le menu Actions d'un projet ; elles s'arrêtent si une action échoue."
                  : "Jouées depuis le menu ⛓ Séquences, sur plusieurs projets cibles à la fois."
              }
            >
              <SequenceManager
                sequences={draft.sequences}
                mode={seqTab}
                projects={projects}
                actions={settingsActions}
                onChange={commitSequences}
              />
            </SettingsGroup>
          </>
        );

      case "git":
        return (
          <>
            <SettingsGroup title="Exécutable">
              <SettingRow
                stacked
                title="Chemin de git.exe"
                desc={
                  <>
                    Appelé directement (sans Git Bash) par les fonctions git : branches, modifications,
                    commit, push/pull, conflits.
                    {!draft.git_path?.trim() && " Non renseigné : git du PATH est utilisé."}
                  </>
                }
              >
                <GitPathInput
                  value={draft.git_path ?? ""}
                  onChange={(v) => patch({ git_path: v }, true)}
                  onBlur={() => void flush()}
                  bash={draft.git_bash_path}
                />
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title="Protection">
              <SettingRow
                stacked
                title="Branches protégées"
                desc={
                  <>
                    Nom exact ou motif avec <code>*</code> (ex. <code>release/*</code>). Un commit ou un
                    push direct sur l'une d'elles, ou sur la branche principale du dépôt distant, demande
                    confirmation.
                  </>
                }
              >
                <BranchPatternList
                  value={draft.protected_branches ?? DEFAULT_PROTECTED_BRANCHES}
                  defaults={DEFAULT_PROTECTED_BRANCHES}
                  onChange={(next) => patch({ protected_branches: next })}
                />
              </SettingRow>
            </SettingsGroup>
          </>
        );

      case "console":
        return (
          <SettingsGroup title="Affichage">
            <SwitchRow
              title="Retour à la ligne"
              desc="Les lignes longues sont coupées au lieu de dépasser de la console."
              checked={draft.console_wrap ?? true}
              onChange={(v) => patch({ console_wrap: v })}
            />
            <SwitchRow
              title="JSON mis en forme"
              desc="Les lignes JSON sont colorées et indentées."
              checked={draft.console_json ?? true}
              onChange={(v) => patch({ console_json: v })}
            />
          </SettingsGroup>
        );

      case "system":
        return (
          <>
            <SettingsGroup title="Environnement">
              <SettingRow
                stacked
                title="Chemin de Git Bash"
                desc="Utilisé pour lancer les services et les actions."
                error={missingBash && "Champ requis pour enregistrer."}
              >
                <div className="field-row">
                  <input
                    value={draft.git_bash_path}
                    onChange={(e) => patch({ git_bash_path: e.target.value }, true)}
                    onBlur={() => void flush()}
                    spellCheck={false}
                  />
                  <button
                    className="btn"
                    onClick={async () => {
                      const p = await pickBashExe();
                      if (p) patch({ git_bash_path: p });
                    }}
                  >
                    Parcourir…
                  </button>
                </div>
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title="Windows">
              <SwitchRow
                title="Lancer au démarrage de Windows"
                desc="DevLauncher s'ouvre automatiquement à l'ouverture de session."
                checked={autoStart}
                onChange={(v) => void toggleAutoStart(v)}
              />
            </SettingsGroup>

            <SettingsGroup title="Notifications">
              <SwitchRow
                title="Badges et succès"
                desc="Affiche une notification quand un badge ou un succès est débloqué (page 🏆)."
                checked={statsNotify}
                onChange={setNotify}
              />
            </SettingsGroup>
          </>
        );

      case "appearance":
        return (
          <SettingsGroup title="Animations">
            <SettingRow
              stacked
              title="Durée des animations d'ouverture / fermeture"
              desc="Fenêtres, menus, panneaux, dossiers, onglets, notifications… À 0, plus aucune animation ni transition. Réglage propre à ce poste."
            >
              <div className="field-row range-row">
                <input
                  type="range"
                  min={0}
                  max={MOTION_MAX_MS}
                  step={10}
                  value={motionMs}
                  onChange={(e) => changeMotion(Number(e.target.value))}
                />
                <span className="range-value">{motionMs === 0 ? "Aucune" : `${motionMs} ms`}</span>
              </div>
              <Segmented
                value={String(motionMs)}
                onChange={(v) => changeMotion(Number(v))}
                options={[
                  { value: "0", label: "Aucune" },
                  { value: "120", label: "Rapide" },
                  { value: String(MOTION_DEFAULT_MS), label: "Normale" },
                  { value: "320", label: "Lente" },
                ]}
              />
            </SettingRow>
          </SettingsGroup>
        );

      case "mouse":
        return (
          <>
            <SettingsGroup title="Défilement horizontal">
              <SettingRow
                desc={
                  <>
                    Les tableaux, la console et les comparaisons défilent horizontalement avec une
                    molette inclinable, un pavé tactile ou <kbd>Maj</kbd> + molette.
                  </>
                }
              />
              <SettingRow
                stacked
                title="Distance par cran de la molette de pouce"
                desc="Plus la valeur est grande, moins il faut tourner la molette."
              >
                <div className="field-row range-row">
                  <input
                    type="range"
                    min={HSCROLL_STEP_MIN}
                    max={HSCROLL_STEP_MAX}
                    step={20}
                    value={hscroll.step}
                    onChange={(e) => changeHscroll({ step: Number(e.target.value) })}
                  />
                  <span className="range-value">{hscroll.step} px</span>
                </div>
              </SettingRow>
              <SwitchRow
                title="Défilement fluide"
                desc="Chaque cran glisse au lieu de sauter."
                checked={hscroll.smooth}
                onChange={(v) => changeHscroll({ smooth: v })}
              />
            </SettingsGroup>

            <SettingsGroup title="Molette de pouce Logitech (MX Master…)">
              <SettingRow
                stacked
                desc="Logi Options+ fabrique lui-même le défilement horizontal de la molette de pouce et, dans DevLauncher, ne l'envoie presque jamais. Pour un défilement fiable, faites-lui envoyer des raccourcis clavier, que DevLauncher traduit en défilement de la zone sous la souris :"
              >
                <ol className="prefs-steps">
                  <li>Logi Options+ → la souris → <b>Applications</b> : ajouter DevLauncher.</li>
                  <li>
                    Pour DevLauncher, <b>Molette de pouce</b> → <b>Personnalisé</b> (raccourci clavier).
                  </li>
                  <li>
                    Défiler vers le haut : <kbd>Ctrl</kbd> + <kbd>Maj</kbd> + <kbd>Alt</kbd> +{" "}
                    <kbd>Windows</kbd> + <kbd>←</kbd>
                  </li>
                  <li>
                    Défiler vers le bas : <kbd>Ctrl</kbd> + <kbd>Maj</kbd> + <kbd>Alt</kbd> +{" "}
                    <kbd>Windows</kbd> + <kbd>→</kbd>
                  </li>
                </ol>
                <p className="prefs-row-desc">
                  Diagnostic : <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>H</kbd> affiche les événements de
                  molette et de raccourci reçus (journal dans <code>%TEMP%\devlauncher-hwheel.log</code>).
                </p>
              </SettingRow>
            </SettingsGroup>
          </>
        );

      case "shortcuts":
        return (
          <SettingsGroup
            bare
            desc="Attribuez une touche ou une combinaison à n'importe quelle fonctionnalité : actions globales, séquences, actions de chaque projet et requêtes du client API (vos « macros »)."
          >
            <KeybindingsSettings
              projects={projects}
              bindables={buildBindables(
                projects,
                settingsActions,
                draft.sequences,
                (pid) => !!draft.db_connections?.[pid],
                httpReqs ?? [],
              )}
              requestsLoaded={httpReqs !== null}
              value={draft.keybindings ?? {}}
              onChange={(next) => patch({ keybindings: next })}
            />
          </SettingsGroup>
        );
    }
  }

  return (
    <div className="prefs">
      <aside className="prefs-nav">
        <div className="prefs-nav-head">
          <h1>Réglages</h1>
          <div className="prefs-search">
            <SettingsIcon name="search" size={15} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && visibleSections[0]) setTab(visibleSections[0].items[0].id);
                if (e.key === "Escape") setSearch("");
              }}
              placeholder="Rechercher un réglage"
              spellCheck={false}
            />
          </div>
        </div>

        <nav className="prefs-nav-list">
          {visibleSections.length === 0 && <p className="prefs-nav-empty">Aucun résultat</p>}
          {visibleSections.map((s) => (
            <div key={s.title} className="prefs-nav-section">
              <div className="prefs-nav-section-title">{s.title}</div>
              {s.items.map((c) => (
                <button
                  key={c.id}
                  className={"prefs-nav-item" + (tab === c.id ? " on" : "")}
                  onClick={() => setTab(c.id)}
                >
                  <IconBubble icon={c.icon} color={c.color} />
                  <span className="prefs-nav-text">
                    <span className="prefs-nav-label">{c.label}</span>
                    <span className="prefs-nav-desc">{c.desc}</span>
                  </span>
                  {needsAttention[c.id] && (
                    <span className="prefs-nav-alert" title="Champ requis à compléter">
                      !
                    </span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className={"prefs-status" + (missingRequired ? " warn" : !pending && savedAt ? " saved" : "")}>
          {missingRequired ? (
            "⚠ Champs requis à compléter"
          ) : pending ? (
            <>
              <span className="spinner" /> Enregistrement…
            </>
          ) : savedAt ? (
            "✓ Modifications enregistrées"
          ) : (
            "Enregistrement automatique"
          )}
        </div>
      </aside>

      <main className="prefs-main">
        <header className="prefs-header">
          <IconBubble icon={current.icon} color={current.color} size="lg" />
          <div>
            <h2>{current.label}</h2>
            <p>{current.desc}</p>
          </div>
          <button className="tab-close prefs-close" onClick={onClose} title="Fermer les réglages">
            ×
          </button>
        </header>
        <div className="prefs-body" key={tab}>
          {renderContent()}
        </div>
      </main>
    </div>
  );
}
