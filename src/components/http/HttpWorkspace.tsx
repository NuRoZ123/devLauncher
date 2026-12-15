import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { Project, ServiceUrl } from "../../types";
import { isTypingTarget } from "../../keybindings";
import { hasServiceUrl, serviceOriginFor } from "../../serviceUrl";
import { httpApi } from "../../http/api";
import {
  buildPayload,
  cloneNode,
  collectionOf,
  failedExtractions,
  countRequests,
  createVar,
  duplicateNodes,
  emptyStore,
  filterTree,
  findNode,
  folderPaths,
  insertNode,
  lookupVar,
  mapNode,
  moveCollection,
  moveNodes,
  newCollection,
  newFolder,
  newRequest,
  normalizeStore,
  removeNodes,
  runExtractions,
  sameRequest,
  selectionRoots,
  selectRange,
  setVar,
  uid,
  type DropPos,
  type VarScope,
} from "../../http/model";
import { parseCurl, toCurl } from "../../http/curl";
import { importPostman } from "../../http/postman";
import type { HttpCollection, HttpNode, HttpRequestDef, HttpResponseData, HttpStore, KV } from "../../http/types";
import { MethodBadge } from "./HttpFields";
import { HttpRequestEditor } from "./HttpRequestEditor";
import type { VarFocus } from "./HttpFields";
import { VarActionsProvider, type VarActions } from "./VarText";
import { HttpTreeDnd, TreeBlock, TreeRow } from "./HttpTreeDnd";
import { HttpCollectionTab, HttpEnvironmentsTab } from "./HttpConfigTabs";
import { track as trackStats } from "../../stats";

interface ReqTab {
  id: string;
  kind: "request";
  /** Requête enregistrée ouverte (absent = brouillon non enregistré). */
  reqId?: string;
  colId?: string;
  draft: HttpRequestDef;
  /** Dernière version enregistrée (indicateur « modifié »). */
  saved?: HttpRequestDef;
  sending?: boolean;
  resp?: HttpResponseData;
  error?: string;
  missing?: string[];
  extracted?: { vars: Record<string, string>; target: string | null };
  /** Extractions sans résultat lors du dernier envoi. */
  extractFailed?: string[];
  focus?: VarFocus;
}
interface ColTab {
  id: string;
  kind: "collection";
  colId: string;
  focus?: VarFocus;
}
interface EnvTab {
  id: string;
  kind: "envs";
  envId: string | null;
  focus?: VarFocus;
}
type Tab = ReqTab | ColTab | EnvTab;

interface MenuItem {
  label: string;
  danger?: boolean;
  onClick: () => void;
}

interface Props {
  hidden: boolean;
  projects: Project[];
  serviceUrls: Record<string, ServiceUrl>;
  /** Requête à ouvrir et envoyer (raccourci clavier) ; à effacer par `onRunHandled`. */
  runRequest?: { reqId: string; n: number } | null;
  onRunHandled?: () => void;
  /** Contenu de http.json, à chaque modification (liste des requêtes des réglages). */
  onStore?: (s: HttpStore) => void;
  onMinimize: () => void;
  onClose: () => void;
  /** Nombre d'onglets modifiés non enregistrés (pastille de la barre des tâches). */
  onDirty: (n: number) => void;
}

const isDirty = (t: Tab) =>
  t.kind === "request" && (t.saved ? !sameRequest(t.draft, t.saved) : t.draft.url.trim() !== "");

const EXPANDED_KEY = "devlauncher.http.expanded";

export function HttpWorkspace({ hidden, projects, serviceUrls, runRequest, onRunHandled, onStore, onMinimize, onClose, onDirty }: Props) {
  const [store, setStore] = useState<HttpStore | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const storeRef = useRef<HttpStore | null>(null);
  storeRef.current = store;
  const [tabs, setTabs] = useState<Tab[]>([]);
  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const [activeId, setActiveId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]"));
    } catch {
      return new Set();
    }
  });
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  // Sélection multiple dans l'arbre (Ctrl+clic) : requêtes et dossiers.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Dernière ligne cliquée : point de départ du Maj+clic. */
  const anchorRef = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [saveAs, setSaveAs] = useState<string | null>(null);
  const [curlOpen, setCurlOpen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; kind: "ok" | "warn" } | null>(null);

  // ----- Chargement / sauvegarde de http.json -----
  useEffect(() => {
    httpApi
      .loadStore()
      .then((raw) => setStore(raw ? normalizeStore(raw) : emptyStore()))
      .catch((e) => {
        // Fichier illisible : on ne l'écrase pas (aucune sauvegarde tant que store est null).
        setLoadError(String(e));
      });
  }, []);
  useEffect(() => {
    if (!store) return;
    const t = setTimeout(() => void httpApi.saveStore(store).catch((e) => flash(`Sauvegarde impossible : ${e}`, "warn")), 300);
    return () => clearTimeout(t);
  }, [store]);

  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
    } catch {
      /* stockage indisponible */
    }
  }, [expanded]);

  useEffect(() => {
    if (store) onStore?.(store);
  }, [store, onStore]);

  const dirtyCount = tabs.filter(isDirty).length;
  useEffect(() => onDirty(dirtyCount), [dirtyCount, onDirty]);

  const flashTimer = useRef<ReturnType<typeof setTimeout>>();
  const flash = useCallback((text: string, kind: "ok" | "warn" = "ok") => {
    setNotice({ text, kind });
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setNotice(null), kind === "warn" ? 7000 : 3000);
  }, []);

  // ----- Variables -----
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const services = useMemo(() => projects.filter((p) => p.kind === "service" && hasServiceUrl(p)), [projects]);
  const baseUrlOf = useCallback(
    (c?: HttpCollection) => {
      const p = c?.serviceId ? projectById.get(c.serviceId) : undefined;
      // Sans le chemin réglé sur le service : il vise son interface, pas son API.
      return p ? serviceOriginFor(p, serviceUrls[p.id]) : null;
    },
    [projectById, serviceUrls],
  );
  const activeEnv = store?.environments.find((e) => e.id === store.activeEnvId);
  const scopeCache = useRef(new Map<string, VarScope>());
  const scopeFor = useCallback(
    (c?: HttpCollection, request?: KV[], tabId?: string): VarScope => {
      const base = baseUrlOf(c);
      const key = tabId ?? c?.id ?? "";
      const prev = scopeCache.current.get(key);
      // Même objet tant que rien ne change : évite de recolorer tous les champs.
      if (prev && prev.request === request && prev.env === activeEnv?.variables && prev.collection === c?.variables && prev.builtin?.baseUrl === (base ?? undefined))
        return prev;
      const s: VarScope = { request, collection: c?.variables, env: activeEnv?.variables, builtin: base ? { baseUrl: base } : {} };
      scopeCache.current.set(key, s);
      return s;
    },
    [activeEnv, baseUrlOf],
  );

  // ----- Mutations -----
  const patchStore = (fn: (s: HttpStore) => HttpStore) => setStore((s) => (s ? fn(s) : s));
  const patchCol = (colId: string, fn: (c: HttpCollection) => HttpCollection) =>
    patchStore((s) => ({ ...s, collections: s.collections.map((c) => (c.id === colId ? fn(c) : c)) }));
  const patchTab = (id: string, fn: (t: Tab) => Tab) => setTabs((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));
  const patchReqTab = (id: string, patch: Partial<ReqTab>) =>
    patchTab(id, (t) => (t.kind === "request" ? { ...t, ...patch } : t));

  const expand = (...ids: string[]) =>
    setExpanded((e) => {
      const n = new Set(e);
      ids.forEach((i) => n.add(i));
      return n;
    });
  const toggle = (id: string) =>
    setExpanded((e) => {
      const n = new Set(e);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const addTab = (t: Tab) => {
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
  };
  const newDraftTab = (colId?: string, partial?: Partial<HttpRequestDef>) =>
    addTab({ id: uid(), kind: "request", colId, draft: newRequest("Nouvelle requête", partial) });

  const openRequest = (colId: string, r: HttpRequestDef) => {
    const ex = tabsRef.current.find((t) => t.kind === "request" && t.reqId === r.id);
    if (ex) return setActiveId(ex.id);
    addTab({ id: uid(), kind: "request", reqId: r.id, colId, draft: r, saved: r });
  };
  const openColTab = (colId: string, focus?: VarFocus) => {
    const ex = tabsRef.current.find((t) => t.kind === "collection" && t.colId === colId);
    if (!ex) return addTab({ id: uid(), kind: "collection", colId, focus });
    if (focus) patchTab(ex.id, (t) => (t.kind === "collection" ? { ...t, focus } : t));
    setActiveId(ex.id);
  };
  const openEnvTab = (focus?: VarFocus) => {
    const envId = storeRef.current?.activeEnvId ?? null;
    const ex = tabsRef.current.find((t) => t.kind === "envs");
    if (!ex) return addTab({ id: uid(), kind: "envs", envId, focus });
    if (focus) patchTab(ex.id, (t) => (t.kind === "envs" ? { ...t, envId, focus } : t));
    setActiveId(ex.id);
  };

  /** Actions sur les {{variables}} d'un onglet : création au survol, Ctrl+clic. */
  const varActions = (scope: VarScope, col?: HttpCollection, reqTabId?: string): VarActions => ({
    targets: () => [
      ...(reqTabId ? [{ target: "request" as const, label: "Requête" }] : []),
      ...(reqTabId || col
        ? [{ target: "collection" as const, label: col ? `Collection « ${col.name} »` : "Collection", off: col ? undefined : "Requête hors collection" }]
        : []),
      {
        target: "env" as const,
        label: activeEnv ? `Environnement « ${activeEnv.name} »` : "Environnement",
        off: activeEnv ? undefined : "Aucun environnement actif : choisissez-en un en haut à droite",
      },
    ],
    create: (name, value, target) => {
      if (target === "request" && reqTabId)
        patchTab(reqTabId, (t) =>
          t.kind === "request" ? { ...t, draft: { ...t.draft, variables: createVar(t.draft.variables ?? [], name, value) } } : t,
        );
      else if (target === "collection" && col)
        patchCol(col.id, (c) => ({ ...c, variables: createVar(c.variables, name, value) }));
      else if (target === "env")
        patchStore((s) => ({
          ...s,
          environments: s.environments.map((e) =>
            e.id === s.activeEnvId ? { ...e, variables: createVar(e.variables, name, value) } : e,
          ),
        }));
    },
    open: (name) => {
      const focus = { name, n: uid() };
      const source = lookupVar(name, scope)?.source;
      if (source === "request" && reqTabId) patchReqTab(reqTabId, { focus });
      else if (source === "collection" && col) openColTab(col.id, focus);
      else if (source === "env") openEnvTab(focus);
      // {{baseUrl}} automatique : se règle par le service lié de la collection.
      else if (source === "builtin" && col) openColTab(col.id);
      else if (source === "dynamic") flash(`« ${name} » est calculée à chaque envoi : elle n'a pas de définition.`);
      else flash(`« ${name} » n'est définie nulle part : survolez-la pour la créer.`, "warn");
    },
  });

  const closeTab = (id: string) => {
    const t = tabsRef.current.find((x) => x.id === id);
    if (t && isDirty(t) && !confirm(`« ${t.kind === "request" ? t.draft.name : ""} » a des modifications non enregistrées. Fermer quand même ?`))
      return;
    setTabs((ts) => {
      const i = ts.findIndex((x) => x.id === id);
      const next = ts.filter((x) => x.id !== id);
      if (id === activeId) setActiveId(next[Math.min(i, next.length - 1)]?.id ?? null);
      return next;
    });
  };

  /** Les onglets ouverts sur des requêtes supprimées deviennent des brouillons. */
  const detachTabs = (reqIds: Set<string>, colId?: string) =>
    setTabs((ts) =>
      ts
        .filter((t) => !(colId && t.kind === "collection" && t.colId === colId))
        .map((t) =>
          t.kind === "request" && ((t.reqId && reqIds.has(t.reqId)) || (colId && t.colId === colId))
            ? { ...t, reqId: undefined, saved: undefined, colId: colId && t.colId === colId ? undefined : t.colId }
            : t,
        ),
    );

  const idsIn = (items: HttpNode[], out = new Set<string>()) => {
    for (const n of items) {
      out.add(n.id);
      if (n.kind === "folder") idsIn(n.items, out);
    }
    return out;
  };

  const createRequestIn = (colId: string, folderId?: string) => {
    const r = newRequest("Nouvelle requête", { url: baseUrlOf(storeRef.current?.collections.find((c) => c.id === colId)) ? "{{baseUrl}}/" : "" });
    patchCol(colId, (c) => ({ ...c, items: insertNode(c.items, folderId, r) }));
    expand(colId, ...(folderId ? [folderId] : []));
    openRequest(colId, r);
    setRenaming({ id: r.id, value: r.name });
  };
  const createFolderIn = (colId: string, folderId?: string) => {
    const f = newFolder();
    patchCol(colId, (c) => ({ ...c, items: insertNode(c.items, folderId, f) }));
    expand(colId, ...(folderId ? [folderId] : []));
    setRenaming({ id: f.id, value: f.name });
  };
  const createCollection = (serviceId?: string, name?: string) => {
    const c = newCollection(name ?? "Nouvelle collection", serviceId);
    patchStore((s) => ({ ...s, collections: [...s.collections, c] }));
    expand(c.id);
    if (!name) setRenaming({ id: c.id, value: c.name });
    return c;
  };

  const commitRename = () => {
    if (!renaming) return;
    const name = renaming.value.trim();
    setRenaming(null);
    if (!name) return;
    const s = storeRef.current;
    if (!s) return;
    if (s.collections.some((c) => c.id === renaming.id)) return patchCol(renaming.id, (c) => ({ ...c, name }));
    const col = collectionOf(s, renaming.id);
    if (!col) return;
    patchCol(col.id, (c) => ({ ...c, items: mapNode(c.items, renaming.id, (n) => ({ ...n, name })) }));
    setTabs((ts) =>
      ts.map((t) =>
        t.kind === "request" && t.reqId === renaming.id && t.saved
          ? { ...t, draft: { ...t.draft, name }, saved: { ...t.saved, name } }
          : t,
      ),
    );
  };

  const deleteNode = (colId: string, n: HttpNode) => {
    const what =
      n.kind === "folder" ? `le dossier « ${n.name} » et ses ${countRequests(n.items)} requête(s)` : `la requête « ${n.name} »`;
    if (!confirm(`Supprimer ${what} ?`)) return;
    patchCol(colId, (c) => ({ ...c, items: mapNode(c.items, n.id, () => null) }));
    detachTabs(n.kind === "folder" ? idsIn(n.items, new Set([n.id])) : new Set([n.id]));
  };
  const deleteCollection = (c: HttpCollection) => {
    if (!confirm(`Supprimer la collection « ${c.name} » et ses ${countRequests(c.items)} requête(s) ?`)) return;
    patchStore((s) => ({ ...s, collections: s.collections.filter((x) => x.id !== c.id) }));
    detachTabs(idsIn(c.items), c.id);
  };

  // ----- Sélection multiple -----
  const roots = useMemo(() => (store ? selectionRoots(store, selected) : []), [store, selected]);
  const rootIds = useMemo(() => roots.map((n) => n.id), [roots]);
  const clearSelection = () => setSelected((s) => (s.size ? new Set() : s));
  const toggleSelected = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const openSelection = () => {
    const s = storeRef.current;
    if (!s) return;
    for (const id of idsIn(roots)) {
      const col = collectionOf(s, id);
      const n = col && findNode(col.items, id)?.node;
      if (n?.kind === "request") openRequest(col!.id, n);
    }
  };
  const duplicateSelection = () => {
    const ids = new Set(rootIds);
    patchStore((s) => duplicateNodes(s, ids));
    clearSelection();
  };
  const deleteSelection = () => {
    if (!roots.length) return;
    const names = roots.slice(0, 10).map((n) => {
      const inside = n.kind === "folder" ? countRequests(n.items) : 0;
      return `• ${n.name}${n.kind === "folder" ? ` (dossier, ${inside} requête${inside > 1 ? "s" : ""})` : ""}`;
    });
    if (roots.length > 10) names.push(`… et ${roots.length - 10} autre(s)`);
    const what = roots.length > 1 ? `ces ${roots.length} éléments` : "cet élément";
    if (!confirm(`Supprimer ${what} ?\n\n${names.join("\n")}`)) return;
    const ids = new Set(rootIds);
    patchStore((s) => removeNodes(s, ids));
    detachTabs(idsIn(roots));
    clearSelection();
  };
  const selectionMenu = (): MenuItem[] => [
    { label: `Ouvrir les requêtes (${countRequests(roots)})`, onClick: openSelection },
    { label: `Dupliquer (${roots.length})`, onClick: duplicateSelection },
    { label: "Désélectionner", onClick: clearSelection },
    { label: `Supprimer (${roots.length})`, danger: true, onClick: deleteSelection },
  ];

  // ----- Glisser-déposer dans l'arbre -----
  const dropNode = (id: string, target: string, pos: DropPos) => {
    const s = storeRef.current;
    if (!s) return;
    // Une ligne sélectionnée emmène toute la sélection ; une autre part seule.
    const ids = selected.has(id) ? rootIds : [id];
    if (!selected.has(id)) clearSelection();
    const next = moveNodes(s, ids, target, pos);
    const col = collectionOf(next, ids[0]);
    if (next === s || !col) return;
    patchStore((st) => moveNodes(st, ids, target, pos));
    if (pos === "in") expand(target);
    // Les onglets ouverts suivent : variables et auth de leur nouvelle collection.
    const moved = new Set<string>();
    for (const i of ids) idsIn([findNode(col.items, i)!.node], moved);
    setTabs((ts) =>
      ts.map((t) => (t.kind === "request" && t.reqId && moved.has(t.reqId) ? { ...t, colId: col.id } : t)),
    );
  };

  // ----- Envoi -----
  const send = async (tabId: string) => {
    const t = tabsRef.current.find((x) => x.id === tabId);
    const s = storeRef.current;
    if (!t || t.kind !== "request" || !s || t.sending) return;
    const col = s.collections.find((c) => c.id === t.colId);
    const missing = new Set<string>();
    const payload = buildPayload(t.draft, scopeFor(col, t.draft.variables, t.id), col, missing);
    patchReqTab(tabId, { sending: true, error: undefined, missing: [...missing], extracted: undefined, extractFailed: undefined });
    try {
      const resp = await httpApi.send(payload);
      let extracted: ReqTab["extracted"];
      let extractFailed: string[] = [];
      if (resp.status >= 200 && resp.status < 300) {
        const vars = runExtractions(t.draft.extract, resp);
        extractFailed = failedExtractions(t.draft.extract, resp);
        if (Object.keys(vars).length) {
          const env = s.environments.find((e) => e.id === s.activeEnvId);
          // La collection passe avant l'environnement : une variable qu'elle définit
          // déjà y est mise à jour, sinon la nouvelle valeur resterait masquée.
          const toCol = (k: string) => !!col && (!env || col.variables.some((v) => v.enabled && v.key === k));
          const all = Object.entries(vars);
          const colVars = all.filter(([k]) => toCol(k));
          const envVars = env ? all.filter(([k]) => !toCol(k)) : [];
          const write = (list: KV[], add: [string, string][]) => add.reduce((l, [k, v]) => setVar(l, k, v), list);
          const target =
            [envVars.length && `environnement « ${env!.name} »`, colVars.length && `collection « ${col!.name} »`]
              .filter(Boolean)
              .join(" et ") || null;
          patchStore((st) => ({
            ...st,
            environments: st.environments.map((e) => (e.id === env?.id ? { ...e, variables: write(e.variables, envVars) } : e)),
            collections: st.collections.map((c) =>
              c.id === col?.id && colVars.length ? { ...c, variables: write(c.variables, colVars) } : c,
            ),
          }));
          extracted = { vars, target };
        }
      }
      patchReqTab(tabId, { sending: false, resp, extracted, extractFailed });
      trackStats.http(payload.method, resp.status, resp.time_ms, Object.keys(extracted?.vars ?? {}).length);
    } catch (e) {
      patchReqTab(tabId, { sending: false, resp: undefined, error: String(e) });
      trackStats.http(payload.method, null, null);
    }
  };

  // ----- Raccourci clavier vers une requête : l'ouvrir puis l'envoyer -----
  const lastRunN = useRef<number | null>(null);
  /** Requête dont l'onglet vient d'être demandé : envoyée dès qu'il existe. */
  const pendingRun = useRef<string | null>(null);
  const reqTabOf = (reqId: string) => tabsRef.current.find((t) => t.kind === "request" && t.reqId === reqId);
  useEffect(() => {
    if (!runRequest || !store || lastRunN.current === runRequest.n) return;
    lastRunN.current = runRequest.n;
    onRunHandled?.();
    const col = collectionOf(store, runRequest.reqId);
    const node = col && findNode(col.items, runRequest.reqId)?.node;
    if (!col || node?.kind !== "request") return flash("Cette requête n'existe plus.", "warn");
    openRequest(col.id, node);
    const tab = reqTabOf(node.id);
    trackStats.httpShortcut();
    if (tab) void send(tab.id);
    else pendingRun.current = node.id;
  }, [runRequest, store]);
  useEffect(() => {
    const tab = pendingRun.current && reqTabOf(pendingRun.current);
    if (!tab) return;
    pendingRun.current = null;
    void send(tab.id);
  }, [tabs]);

  const save = (tabId: string) => {
    const t = tabsRef.current.find((x) => x.id === tabId);
    if (!t || t.kind !== "request") return;
    const s = storeRef.current;
    const col = t.reqId && s ? collectionOf(s, t.reqId) : undefined;
    if (!t.reqId || !col) return setSaveAs(tabId);
    const draft = t.draft;
    patchCol(col.id, (c) => ({ ...c, items: mapNode(c.items, draft.id, () => draft) }));
    patchReqTab(tabId, { saved: draft });
  };

  const copyCurl = (tabId: string) => {
    const t = tabsRef.current.find((x) => x.id === tabId);
    const s = storeRef.current;
    if (!t || t.kind !== "request" || !s) return;
    const col = s.collections.find((c) => c.id === t.colId);
    const payload = buildPayload(t.draft, scopeFor(col, t.draft.variables, t.id), col, new Set());
    void navigator.clipboard.writeText(toCurl(payload)).then(() => flash("Commande cURL copiée."));
  };

  const importFiles = async () => {
    const picked = await open({ multiple: true, filters: [{ name: "Export Postman (JSON)", extensions: ["json"] }] });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!paths.length) return;
    let cols = 0;
    let envs = 0;
    let scripts = 0;
    const errors: string[] = [];
    for (const p of paths) {
      try {
        const res = importPostman(await httpApi.readTextFile(p));
        if (res.kind === "collection") {
          cols++;
          trackStats.postmanImport();
          scripts += res.scripts;
          patchStore((s) => ({ ...s, collections: [...s.collections, res.collection] }));
          expand(res.collection.id);
        } else {
          envs++;
          patchStore((s) => ({ ...s, environments: [...s.environments, res.environment] }));
        }
      } catch (e) {
        errors.push(`${p.split(/[\\/]/).pop()} : ${(e as Error).message ?? e}`);
      }
    }
    const parts = [];
    if (cols) parts.push(`${cols} collection(s)`);
    if (envs) parts.push(`${envs} environnement(s)`);
    let msg = parts.length ? `Importé : ${parts.join(", ")}.` : "";
    if (scripts) msg += ` ${scripts} script(s) Postman ignoré(s).`;
    if (errors.length) msg += ` Échec : ${errors.join(" · ")}`;
    flash(msg.trim(), errors.length || scripts ? "warn" : "ok");
  };

  // ----- Raccourcis : Ctrl+Entrée envoie, Ctrl+S enregistre -----
  const active = tabs.find((t) => t.id === activeId) ?? null;
  // Écoute globale (le focus peut être hors champ, ex. après un clic dans l'arbre) ;
  // ignorée quand le client est réduit ou qu'une modale est ouverte.
  const keyRef = useRef<(e: KeyboardEvent) => void>();
  keyRef.current = (e: KeyboardEvent) => {
    if (hidden || saveAs || curlOpen) return;
    if (e.key === "Delete" && roots.length && !isTypingTarget(document.activeElement)) {
      e.preventDefault();
      return deleteSelection();
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (!active || active.kind !== "request") return;
    if (e.key === "Enter") {
      e.preventDefault();
      void send(active.id);
    } else if (e.key.toLowerCase() === "s") {
      e.preventDefault();
      save(active.id);
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current?.(e);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // Échap vide d'abord la sélection : arrêté sur document, avant l'écouteur de
  // App (window) qui réduirait le client. Pendant un glissement, il l'annule seulement.
  const hasSelection = selected.size > 0;
  useEffect(() => {
    if (!hasSelection || hidden) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".http-drag-ghost")) return;
      e.stopPropagation();
      setSelected(new Set());
    };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [hasSelection, hidden]);

  const openMenu = (e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 230), y: Math.min(e.clientY, window.innerHeight - 40 * items.length - 20), items });
  };

  // ----- Arbre -----
  const query = q.trim().toLowerCase();
  const activeReqId = active?.kind === "request" ? active.reqId : undefined;

  const renameInput = (id: string) =>
    renaming?.id === id ? (
      <input
        className="http-rename"
        autoFocus
        value={renaming.value}
        onFocus={(e) => e.currentTarget.select()}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={(e) => setRenaming({ id, value: e.target.value })}
        onBlur={commitRename}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") commitRename();
          if (e.key === "Escape") setRenaming(null);
        }}
      />
    ) : null;

  /**
   * Clic sur une ligne : Ctrl ajoute / retire, Maj sélectionne depuis la dernière
   * ligne cliquée (Ctrl+Maj ajoute la plage), clic simple agit comme avant.
   */
  const onRowClick = (e: React.MouseEvent, id: string, plain: () => void) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.shiftKey) {
      const lists = tree.filter(({ c }) => !!query || expanded.has(c.id)).map(({ items }) => items);
      const from = anchorRef.current ?? activeReqId ?? id;
      const range = selectRange(lists, (f) => !!query || expanded.has(f), from, id);
      anchorRef.current = range.includes(from) ? from : id;
      setSelected((s) => new Set(ctrl ? [...s, ...range] : range));
      return;
    }
    anchorRef.current = id;
    if (ctrl) toggleSelected(id);
    else plain();
  };
  const onRowDoubleClick = (e: React.MouseEvent, n: HttpNode) => {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) setRenaming({ id: n.id, value: n.name });
  };
  /** Menu d'une ligne : celui du groupe si elle fait partie d'une sélection multiple. */
  const openRowMenu = (e: React.MouseEvent, id: string, items: MenuItem[]) => {
    const inGroup = selected.has(id) && roots.length > 1;
    if (!inGroup) clearSelection();
    openMenu(e, inGroup ? selectionMenu() : items);
  };

  const renderNodes = (col: HttpCollection, items: HttpNode[], parents: string[]): JSX.Element[] =>
    items.map((n) => {
      const pad = { paddingLeft: 8 + (parents.length + 1) * 14 };
      if (n.kind === "folder") {
        const isOpen = !!query || expanded.has(n.id);
        const items: MenuItem[] = [
          { label: "＋ Nouvelle requête", onClick: () => createRequestIn(col.id, n.id) },
          { label: "＋ Nouveau dossier", onClick: () => createFolderIn(col.id, n.id) },
          { label: "Renommer", onClick: () => setRenaming({ id: n.id, value: n.name }) },
          { label: "Supprimer", danger: true, onClick: () => deleteNode(col.id, n) },
        ];
        return (
          <div key={n.id}>
            <TreeRow
              nodeId={n.id}
              data={{ kind: "folder", parents, label: `📁 ${n.name}`, open: isOpen && n.items.length > 0, group: selected.has(n.id) ? rootIds : undefined }}
              fixed={!!query}
              className={"http-node http-folder" + (selected.has(n.id) ? " sel" : "")}
              style={pad}
              onClick={(e) => onRowClick(e, n.id, () => toggle(n.id))}
              onDoubleClick={(e) => onRowDoubleClick(e, n)}
              onContextMenu={(e) => openRowMenu(e, n.id, items)}
            >
              <span className="http-caret">{isOpen ? "▾" : "▸"}</span>
              <span className="http-node-ico">📁</span>
              {renameInput(n.id) ?? <span className="http-node-name">{n.name}</span>}
              <button className="http-node-more" onClick={(e) => openRowMenu(e, n.id, items)} title="Actions">
                ⋯
              </button>
            </TreeRow>
            {isOpen && renderNodes(col, n.items, [...parents, n.id])}
          </div>
        );
      }
      const items: MenuItem[] = [
        { label: "Renommer", onClick: () => setRenaming({ id: n.id, value: n.name }) },
        {
          label: "Dupliquer",
          onClick: () => {
            const c = { ...cloneNode(n), name: `${n.name} (copie)` };
            patchCol(col.id, (cc) => {
              // mapNode recopie les listes : on peut insérer sans toucher à l'état courant.
              const items = mapNode(cc.items, n.id, (x) => x);
              const loc = findNode(items, n.id);
              if (!loc) return cc;
              loc.parent.splice(loc.index + 1, 0, c);
              return { ...cc, items };
            });
            openRequest(col.id, c);
          },
        },
        { label: "Supprimer", danger: true, onClick: () => deleteNode(col.id, n) },
      ];
      return (
        <TreeRow
          key={n.id}
          nodeId={n.id}
          data={{ kind: "request", parents, label: `${n.method} ${n.name}`, group: selected.has(n.id) ? rootIds : undefined }}
          fixed={!!query}
          className={"http-node http-req" + (n.id === activeReqId ? " on" : "") + (selected.has(n.id) ? " sel" : "")}
          style={pad}
          onClick={(e) =>
            onRowClick(e, n.id, () => {
              clearSelection();
              openRequest(col.id, n);
            })
          }
          onDoubleClick={(e) => onRowDoubleClick(e, n)}
          onContextMenu={(e) => openRowMenu(e, n.id, items)}
          title={n.url}
        >
          <MethodBadge method={n.method} />
          {renameInput(n.id) ?? <span className="http-node-name">{n.name}</span>}
          <button className="http-node-more" onClick={(e) => openRowMenu(e, n.id, items)} title="Actions">
            ⋯
          </button>
        </TreeRow>
      );
    });

  const collections = store?.collections ?? [];
  const tree = collections
    .map((c) => ({ c, items: query ? filterTree(c.items, query) : c.items }))
    .filter(({ c, items }) => !query || items.length > 0 || c.name.toLowerCase().includes(query));

  const tabLabel = (t: Tab) =>
    t.kind === "request"
      ? t.draft.name
      : t.kind === "collection"
        ? `⚙ ${collections.find((c) => c.id === t.colId)?.name ?? "Collection"}`
        : "🌐 Environnements";

  return (
    <div className="dbws-backdrop" style={hidden ? { display: "none" } : undefined} onMouseDown={onMinimize}>
      <div className="dbws http-ws" onMouseDown={(e) => e.stopPropagation()}>
        <div className="dbws-head">
          <div className="dbws-title">
            <h3>⇄ Client API</h3>
            <span className="muted">Requêtes HTTP enregistrées, collections et environnements</span>
          </div>
          <div className="dbws-head-actions">
            <label className="http-env-select" title="Environnement actif : ses variables servent si ni la requête ni la collection ne les définissent">
              <span className="muted">Environnement</span>
              <select
                value={store?.activeEnvId ?? ""}
                onChange={(e) => patchStore((s) => ({ ...s, activeEnvId: e.target.value || undefined }))}
                disabled={!store}
              >
                <option value="">Aucun</option>
                {store?.environments.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn btn-ghost btn-sm" onClick={() => openEnvTab()} title="Gérer les environnements">
              ✎
            </button>
            <button className="dbws-head-btn" onClick={onMinimize} title="Réduire — garde les onglets et vos saisies">
              <span className="dbws-min-bar" />
            </button>
            <button
              className="dbws-head-btn"
              onClick={() => {
                if (dirtyCount && !confirm(`${dirtyCount} onglet(s) non enregistré(s) seront perdus. Fermer ?`)) return;
                onClose();
              }}
              title="Fermer (les requêtes enregistrées sont conservées)"
            >
              ×
            </button>
          </div>
        </div>

        {loadError ? (
          <div className="banner-error" style={{ margin: 16 }}>
            Lecture de http.json impossible : {loadError}. Rien ne sera enregistré tant que le fichier n'est pas
            corrigé.
          </div>
        ) : (
          <div className="dbws-body">
            <aside className="dbws-side http-side">
              <div className="dbws-side-head">
                <input
                  className="dbws-search"
                  placeholder="Filtrer les requêtes…"
                  spellCheck={false}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                <button
                  className="btn btn-ghost btn-sm"
                  title="Créer / importer"
                  onClick={(e) =>
                    openMenu(e, [
                      { label: "＋ Nouvelle requête (brouillon)", onClick: () => newDraftTab() },
                      { label: "＋ Nouvelle collection", onClick: () => createCollection() },
                      { label: "⤓ Importer une commande cURL…", onClick: () => setCurlOpen(true) },
                      { label: "⤓ Importer des fichiers Postman…", onClick: () => void importFiles() },
                    ])
                  }
                >
                  ＋
                </button>
              </div>
              <div className="dbws-tables http-tree">
                {!store ? (
                  <div className="branch-loading">
                    <span className="spinner" /> Chargement…
                  </div>
                ) : collections.length === 0 ? (
                  <div className="empty http-empty-tree">
                    Aucune collection.
                    <button className="btn btn-primary btn-sm" onClick={() => createCollection()}>
                      ＋ Créer une collection
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => void importFiles()}>
                      ⤓ Importer depuis Postman
                    </button>
                  </div>
                ) : tree.length === 0 ? (
                  <div className="empty">Aucun résultat pour « {q} ».</div>
                ) : (
                  <HttpTreeDnd
                    onMoveNode={dropNode}
                    onMoveCollection={(id, target, pos) => patchStore((s) => moveCollection(s, id, target, pos))}
                    onExpand={(id) => expand(id)}
                  >
                    {tree.map(({ c, items }) => {
                    const isOpen = !!query || expanded.has(c.id);
                    const svc = c.serviceId ? projectById.get(c.serviceId) : undefined;
                    const menuItems: MenuItem[] = [
                      { label: "＋ Nouvelle requête", onClick: () => createRequestIn(c.id) },
                      { label: "＋ Nouveau dossier", onClick: () => createFolderIn(c.id) },
                      { label: "⚙ Paramètres et variables", onClick: () => openColTab(c.id) },
                      { label: "Renommer", onClick: () => setRenaming({ id: c.id, value: c.name }) },
                      { label: "Supprimer", danger: true, onClick: () => deleteCollection(c) },
                    ];
                    return (
                      <TreeBlock key={c.id} colId={c.id} className="http-col">
                        <TreeRow
                          nodeId={c.id}
                          data={{ kind: "collection", parents: [], label: c.name }}
                          fixed={!!query}
                          className="http-node http-col-head"
                          onClick={() => toggle(c.id)}
                          onDoubleClick={() => setRenaming({ id: c.id, value: c.name })}
                          onContextMenu={(e) => openMenu(e, menuItems)}
                        >
                          <span className="http-caret">{isOpen ? "▾" : "▸"}</span>
                          {renameInput(c.id) ?? <span className="http-node-name">{c.name}</span>}
                          {c.serviceId && (
                            <span className="http-svc" title={svc ? `Liée au service ${svc.name}` : "Service introuvable"}>
                              {svc?.port != null ? `:${svc.port}` : "⚠"}
                            </span>
                          )}
                          <button
                            className="http-node-more"
                            onClick={(e) => {
                              e.stopPropagation();
                              openColTab(c.id);
                            }}
                            title="Paramètres et variables de la collection"
                          >
                            ⚙
                          </button>
                          <button className="http-node-more" onClick={(e) => openMenu(e, menuItems)} title="Actions">
                            ⋯
                          </button>
                        </TreeRow>
                        {isOpen &&
                          (items.length ? (
                            renderNodes(c, items, [])
                          ) : (
                            <button className="http-node http-add" style={{ paddingLeft: 22 }} onClick={() => createRequestIn(c.id)}>
                              ＋ Ajouter une requête
                            </button>
                          ))}
                      </TreeBlock>
                    );
                    })}
                  </HttpTreeDnd>
                )}
              </div>
              {roots.length > 0 && (
                <div className="http-selbar">
                  <span>
                    {roots.length} sélectionné{roots.length > 1 ? "s" : ""}
                  </span>
                  <button className="btn btn-ghost btn-sm" onClick={duplicateSelection}>
                    Dupliquer
                  </button>
                  <button className="btn btn-ghost btn-sm http-danger" onClick={deleteSelection} title="Supprimer la sélection (Suppr)">
                    Supprimer
                  </button>
                  <button className="tab-close" onClick={clearSelection} title="Désélectionner (Échap)">
                    ×
                  </button>
                </div>
              )}
            </aside>

            <main className="dbws-main">
              <div className="dbws-tabs">
                {tabs.map((t) => (
                  <div
                    key={t.id}
                    className={"dbws-tab" + (t.id === activeId ? " active" : "")}
                    onClick={() => setActiveId(t.id)}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(t.id);
                      }
                    }}
                    title={t.kind === "request" ? `${t.draft.method} ${t.draft.url}` : undefined}
                  >
                    {t.kind === "request" && <MethodBadge method={t.draft.method} />}
                    <span className={"dbws-tab-name" + (t.kind === "request" && !t.reqId ? " http-draft-name" : "")}>
                      {tabLabel(t)}
                    </span>
                    {isDirty(t) && <span className="dbws-tab-dot" />}
                    <button
                      className="tab-close"
                      title="Fermer l'onglet"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(t.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button className="http-tab-add" onClick={() => newDraftTab()} title="Nouvel onglet de requête">
                  ＋
                </button>
              </div>
              {notice && <div className={"http-notice http-flash " + notice.kind}>{notice.text}</div>}
              <div className="dbws-panel">
                {tabs.length === 0 ? (
                  <div className="empty http-welcome">
                    <p>Ouvrez une requête à gauche, ou :</p>
                    <div className="http-welcome-actions">
                      <button className="btn btn-primary" onClick={() => newDraftTab()}>
                        ＋ Nouvelle requête
                      </button>
                      <button className="btn btn-ghost" onClick={() => setCurlOpen(true)}>
                        ⤓ Coller un cURL
                      </button>
                    </div>
                    <p className="muted">
                      Astuce : <code>{"{{variable}}"}</code> ou <code>:variable</code> dans l'URL, les en-têtes ou le corps ; coller une
                      commande cURL dans la barre d'URL la convertit.
                    </p>
                  </div>
                ) : (
                  tabs.map((t) => {
                    const visible = t.id === activeId;
                    if (t.kind === "request") {
                      const col = collections.find((c) => c.id === t.colId);
                      const scope = scopeFor(col, t.draft.variables, t.id);
                      return (
                        <div key={t.id} className="dbws-tabpanel" style={{ display: visible ? "flex" : "none" }}>
                          <VarActionsProvider {...varActions(scope, col, t.id)}>
                          <HttpRequestEditor
                            draft={t.draft}
                            onChange={(draft) => patchReqTab(t.id, { draft })}
                            scope={scope}
                            focusVar={t.focus}
                            collection={col}
                            sending={!!t.sending}
                            resp={t.resp}
                            error={t.error}
                            missing={t.missing}
                            extracted={t.extracted}
                            extractFailed={t.extractFailed}
                            onSend={() => void send(t.id)}
                            onSave={() => save(t.id)}
                            onCopyCurl={() => copyCurl(t.id)}
                            dirty={isDirty(t)}
                            saved={!!t.reqId}
                          />
                          </VarActionsProvider>
                        </div>
                      );
                    }
                    if (t.kind === "collection") {
                      const col = collections.find((c) => c.id === t.colId);
                      return (
                        <div key={t.id} className="dbws-tabpanel" style={{ display: visible ? "flex" : "none" }}>
                          {col ? (
                            <VarActionsProvider {...varActions(scopeFor(col), col)}>
                            <HttpCollectionTab
                              collection={col}
                              onChange={(c) => patchCol(c.id, () => c)}
                              services={services}
                              baseUrl={baseUrlOf(col)}
                              scope={scopeFor(col)}
                              focus={t.focus}
                            />
                            </VarActionsProvider>
                          ) : (
                            <div className="empty">Collection supprimée.</div>
                          )}
                        </div>
                      );
                    }
                    return (
                      <div key={t.id} className="dbws-tabpanel" style={{ display: visible ? "flex" : "none" }}>
                        <VarActionsProvider {...varActions(scopeFor(undefined))}>
                        <HttpEnvironmentsTab
                          environments={store?.environments ?? []}
                          selectedId={t.envId}
                          activeId={store?.activeEnvId}
                          onSelect={(envId) => patchTab(t.id, () => ({ ...t, envId }))}
                          onChange={(environments) => patchStore((s) => ({ ...s, environments }))}
                          onActivate={(id) => patchStore((s) => ({ ...s, activeEnvId: id }))}
                          scope={scopeFor(undefined)}
                          focus={t.focus}
                        />
                        </VarActionsProvider>
                      </div>
                    );
                  })
                )}
              </div>
            </main>
          </div>
        )}

        {menu && (
          <>
            <div className="dropdown-backdrop" onMouseDown={() => setMenu(null)} />
            <div className="dropdown-menu http-menu" style={{ position: "fixed", left: menu.x, top: menu.y, right: "auto" }}>
              {menu.items.map((it, i) => (
                <button
                  key={i}
                  className={"menu-item" + (it.danger ? " menu-danger" : "")}
                  onClick={() => {
                    setMenu(null);
                    it.onClick();
                  }}
                >
                  {it.label}
                </button>
              ))}
            </div>
          </>
        )}

        {saveAs && store && (
          <SaveAsModal
            store={store}
            tab={tabs.find((t) => t.id === saveAs) as ReqTab | undefined}
            onCancel={() => setSaveAs(null)}
            onSave={(name, colId, folderId, newColName) => {
              const t = tabsRef.current.find((x) => x.id === saveAs);
              setSaveAs(null);
              if (!t || t.kind !== "request") return;
              let cid = colId;
              if (newColName != null) cid = createCollection(undefined, newColName || "Ma collection").id;
              if (!cid) return;
              const node: HttpRequestDef = { ...t.draft, id: uid(), name };
              patchCol(cid, (c) => ({ ...c, items: insertNode(c.items, folderId, node) }));
              expand(cid, ...(folderId ? [folderId] : []));
              patchReqTab(t.id, { reqId: node.id, colId: cid, draft: node, saved: node });
            }}
          />
        )}

        {curlOpen && (
          <CurlModal
            onCancel={() => setCurlOpen(false)}
            onImport={(r) => {
              setCurlOpen(false);
              addTab({ id: uid(), kind: "request", draft: r });
            }}
          />
        )}
      </div>
    </div>
  );
}

function SaveAsModal({
  store,
  tab,
  onSave,
  onCancel,
}: {
  store: HttpStore;
  tab?: ReqTab;
  onSave: (name: string, colId: string | undefined, folderId: string | undefined, newColName: string | null) => void;
  onCancel: () => void;
}) {
  const NEW = "__new__";
  const [name, setName] = useState(tab?.draft.name ?? "Nouvelle requête");
  const [colId, setColId] = useState(tab?.colId ?? store.collections[0]?.id ?? NEW);
  const [folderId, setFolderId] = useState("");
  const [newCol, setNewCol] = useState("Ma collection");
  const col = store.collections.find((c) => c.id === colId);
  const folders = useMemo(() => (col ? folderPaths(col.items) : []), [col]);
  const valid = name.trim() && (colId !== NEW || newCol.trim());
  const submit = () => valid && onSave(name.trim(), colId === NEW ? undefined : colId, folderId || undefined, colId === NEW ? newCol.trim() : null);
  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Enregistrer la requête</h3>
          <button className="tab-close" onClick={onCancel}>
            ×
          </button>
        </div>
        <label className="field">
          <span>Nom</span>
          <div className="field-row">
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        </label>
        <label className="field">
          <span>Collection</span>
          <div className="field-row">
            <select
              value={colId}
              onChange={(e) => {
                setColId(e.target.value);
                setFolderId("");
              }}
            >
              {store.collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value={NEW}>＋ Nouvelle collection…</option>
            </select>
          </div>
        </label>
        {colId === NEW ? (
          <label className="field">
            <span>Nom de la nouvelle collection</span>
            <div className="field-row">
              <input value={newCol} onChange={(e) => setNewCol(e.target.value)} />
            </div>
          </label>
        ) : (
          folders.length > 0 && (
            <label className="field">
              <span>Dossier</span>
              <div className="field-row">
                <select value={folderId} onChange={(e) => setFolderId(e.target.value)}>
                  <option value="">(racine de la collection)</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
            </label>
          )
        )}
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onCancel}>
            Annuler
          </button>
          <button className="btn btn-primary" disabled={!valid} onClick={submit}>
            Enregistrer
          </button>
        </div>
      </div>
    </div>
  );
}

function CurlModal({ onImport, onCancel }: { onImport: (r: HttpRequestDef) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    try {
      onImport(parseCurl(text));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal http-curl-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Importer une commande cURL</h3>
          <button className="tab-close" onClick={onCancel}>
            ×
          </button>
        </div>
        <div className="modal-sub muted">
          Collez une commande copiée depuis le navigateur (« Copier en tant que cURL »), la doc d'une API ou un
          terminal. Syntaxes bash et cmd acceptées.
        </div>
        <textarea
          className="http-raw http-curl-text"
          autoFocus
          spellCheck={false}
          value={text}
          placeholder={"curl -X POST 'http://localhost:3000/api/login' \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"user\":\"admin\"}'"}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
        />
        {error && <div className="banner-error">{error}</div>}
        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={onCancel}>
            Annuler
          </button>
          <button className="btn btn-primary" disabled={!text.trim()} onClick={submit}>
            Importer
          </button>
        </div>
      </div>
    </div>
  );
}
