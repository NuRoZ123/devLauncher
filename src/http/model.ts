// Logique pure du client HTTP : fabriques, arbre des collections, synchro
// URL ↔ paramètres, résolution des {{variables}}, préparation de l'envoi et
// extraction de valeurs depuis une réponse.
import type {
  Extraction,
  HttpAuth,
  HttpCollection,
  HttpEnvironment,
  HttpFolder,
  HttpNode,
  HttpRequestDef,
  HttpResponseData,
  HttpSendPayload,
  HttpStore,
  KV,
} from "./types";
import type { Completion, CompletionItem, CompletionMode } from "../sqlComplete";

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const emptyStore = (): HttpStore => ({
  version: 1,
  collections: [],
  environments: [],
});

/** Normalise un http.json lu sur disque (champs manquants, versions futures). */
export function normalizeStore(raw: unknown): HttpStore {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<HttpStore>;
  return {
    version: 1,
    collections: Array.isArray(s.collections) ? s.collections : [],
    environments: Array.isArray(s.environments) ? s.environments : [],
    activeEnvId: s.activeEnvId,
  };
}

export const newRequest = (name = "Nouvelle requête", partial?: Partial<HttpRequestDef>): HttpRequestDef => ({
  kind: "request",
  id: uid(),
  name,
  method: "GET",
  url: "",
  params: [],
  headers: [],
  bodyMode: "none",
  bodyRaw: "",
  form: [],
  multipart: [],
  auth: { type: "inherit" },
  extract: [],
  variables: [],
  ...partial,
});

export const newFolder = (name = "Nouveau dossier"): HttpFolder => ({
  kind: "folder",
  id: uid(),
  name,
  items: [],
});

export const newCollection = (name = "Nouvelle collection", serviceId?: string): HttpCollection => ({
  id: uid(),
  name,
  items: [],
  variables: [],
  auth: { type: "none" },
  serviceId,
});

export const newEnvironment = (name = "Nouvel environnement"): HttpEnvironment => ({
  id: uid(),
  name,
  variables: [],
});

/** Copie profonde avec nouveaux identifiants (duplication). */
export function cloneNode<T extends HttpNode>(n: T): T {
  const c = JSON.parse(JSON.stringify(n)) as T;
  const reid = (x: HttpNode) => {
    x.id = uid();
    if (x.kind === "folder") x.items.forEach(reid);
  };
  reid(c);
  return c;
}

// ---------------------------------------------------------------------------
// Arbre
// ---------------------------------------------------------------------------

/** Cherche un nœud dans une collection ; renvoie aussi la liste qui le contient. */
export function findNode(
  items: HttpNode[],
  id: string,
): { node: HttpNode; parent: HttpNode[]; index: number } | null {
  for (let i = 0; i < items.length; i++) {
    const n = items[i];
    if (n.id === id) return { node: n, parent: items, index: i };
    if (n.kind === "folder") {
      const r = findNode(n.items, id);
      if (r) return r;
    }
  }
  return null;
}

/** Collection contenant le nœud `id`. */
export function collectionOf(store: HttpStore, id: string): HttpCollection | undefined {
  return store.collections.find((c) => findNode(c.items, id));
}

/** Renvoie une copie de `items` transformée par `fn` sur le nœud `id` (null = supprimer). */
export function mapNode(
  items: HttpNode[],
  id: string,
  fn: (n: HttpNode) => HttpNode | null,
): HttpNode[] {
  const out: HttpNode[] = [];
  for (const n of items) {
    if (n.id === id) {
      const r = fn(n);
      if (r) out.push(r);
    } else if (n.kind === "folder") {
      out.push({ ...n, items: mapNode(n.items, id, fn) });
    } else out.push(n);
  }
  return out;
}

/** Ajoute `node` dans le dossier `folderId` (ou à la racine si absent). */
export function insertNode(items: HttpNode[], folderId: string | undefined, node: HttpNode): HttpNode[] {
  if (!folderId) return [...items, node];
  return mapNode(items, folderId, (f) =>
    f.kind === "folder" ? { ...f, items: [...f.items, node] } : f,
  );
}

/** Où déposer un élément par rapport à la cible. */
export type DropPos = "before" | "after" | "in";

function insertBeside(items: HttpNode[], target: string, node: HttpNode, pos: DropPos): HttpNode[] {
  return items.flatMap((n) => {
    if (n.id === target) return pos === "before" ? [node, n] : [n, node];
    return [n.kind === "folder" ? { ...n, items: insertBeside(n.items, target, node, pos) } : n];
  });
}

/**
 * Déplace une requête / un dossier à côté de `target`, ou dedans (dossier ou
 * collection), y compris d'une collection à l'autre. Sans effet si impossible.
 */
export function moveNode(store: HttpStore, id: string, target: string, pos: DropPos): HttpStore {
  const from = collectionOf(store, id);
  const node = from && findNode(from.items, id)?.node;
  const to = store.collections.find((c) => c.id === target) ?? collectionOf(store, target);
  if (!node || !to || id === target) return store;
  if (node.kind === "folder" && findNode(node.items, target)) return store; // dans lui-même
  return {
    ...store,
    collections: store.collections.map((c) => {
      let items = c === from ? mapNode(c.items, id, () => null) : c.items;
      if (c === to) {
        if (target === c.id) items = [...items, node];
        else items = pos === "in" ? insertNode(items, target, node) : insertBeside(items, target, node, pos);
      }
      return items === c.items ? c : { ...c, items };
    }),
  };
}

/**
 * Éléments réellement concernés par une sélection, dans l'ordre de l'arbre : ce
 * qui est déjà contenu dans un dossier sélectionné n'est pas compté deux fois.
 */
export function selectionRoots(store: HttpStore, ids: Set<string>): HttpNode[] {
  const walk = (items: HttpNode[]): HttpNode[] =>
    items.flatMap((n) => (ids.has(n.id) ? [n] : n.kind === "folder" ? walk(n.items) : []));
  return ids.size ? store.collections.flatMap((c) => walk(c.items)) : [];
}

/**
 * Lignes entre `from` et `to` (Maj+clic), dans l'ordre affiché. Un dossier
 * seulement traversé n'est pris que si tout son contenu l'est aussi : sinon le
 * déplacer ou le supprimer emporterait des lignes non sélectionnées.
 */
export function selectRange(lists: HttpNode[][], isOpen: (id: string) => boolean, from: string, to: string): string[] {
  const rows: { id: string; last: number }[] = [];
  const walk = (items: HttpNode[]) => {
    for (const n of items) {
      const row = { id: n.id, last: rows.length };
      rows.push(row);
      if (n.kind === "folder" && isOpen(n.id)) {
        walk(n.items);
        row.last = rows.length - 1;
      }
    }
  };
  lists.forEach(walk);
  const b = rows.findIndex((r) => r.id === to);
  if (b < 0) return [];
  const a = rows.findIndex((r) => r.id === from);
  const [lo, hi] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)];
  return rows.slice(lo, hi + 1).filter((r) => r.last <= hi || r.id === from || r.id === to).map((r) => r.id);
}

/** Déplace plusieurs éléments en bloc, en gardant leur ordre. */
export function moveNodes(store: HttpStore, ids: string[], target: string, pos: DropPos): HttpStore {
  let next = store;
  let prev: string | null = null;
  for (const id of ids) {
    // Le premier se place par rapport à la cible, les autres à sa suite.
    const s: HttpStore = prev ? moveNode(next, id, prev, "after") : moveNode(next, id, target, pos);
    if (!prev && s === next) return store;
    next = s;
    prev = id;
  }
  return next;
}

/** Supprime plusieurs éléments (toutes collections confondues). */
export function removeNodes(store: HttpStore, ids: Set<string>): HttpStore {
  const walk = (items: HttpNode[]): HttpNode[] =>
    items
      .filter((n) => !ids.has(n.id))
      .map((n) => (n.kind === "folder" ? { ...n, items: walk(n.items) } : n));
  return { ...store, collections: store.collections.map((c) => ({ ...c, items: walk(c.items) })) };
}

/** Duplique plusieurs éléments, chaque copie juste après son original. */
export function duplicateNodes(store: HttpStore, ids: Set<string>): HttpStore {
  const walk = (items: HttpNode[]): HttpNode[] =>
    items.flatMap((n) => {
      if (ids.has(n.id)) return [n, { ...cloneNode(n), name: `${n.name} (copie)` }];
      return [n.kind === "folder" ? { ...n, items: walk(n.items) } : n];
    });
  return { ...store, collections: store.collections.map((c) => ({ ...c, items: walk(c.items) })) };
}

/** Déplace une collection avant / après une autre. */
export function moveCollection(store: HttpStore, id: string, target: string, pos: DropPos): HttpStore {
  const col = store.collections.find((c) => c.id === id);
  if (!col || id === target) return store;
  return {
    ...store,
    collections: store.collections
      .filter((c) => c.id !== id)
      .flatMap((c) => (c.id !== target ? [c] : pos === "before" ? [col, c] : [c, col])),
  };
}

/** Tous les dossiers d'une collection (chemin lisible), pour « Enregistrer sous ». */
export function folderPaths(items: HttpNode[], prefix = ""): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  for (const n of items) {
    if (n.kind !== "folder") continue;
    const label = prefix ? `${prefix} / ${n.name}` : n.name;
    out.push({ id: n.id, label }, ...folderPaths(n.items, label));
  }
  return out;
}

/** Requête enregistrée, telle que listée dans Réglages → Raccourcis. */
export interface RequestRef {
  id: string;
  method: string;
  /** « Dossier / nom ». */
  label: string;
  colId: string;
  colName: string;
}

/** Toutes les requêtes enregistrées, dans l'ordre de l'arbre. */
export function listRequests(store: HttpStore): RequestRef[] {
  const walk = (items: HttpNode[], c: HttpCollection, prefix: string): RequestRef[] =>
    items.flatMap((n) =>
      n.kind === "folder"
        ? walk(n.items, c, `${prefix}${n.name} / `)
        : [{ id: n.id, method: n.method, label: prefix + n.name, colId: c.id, colName: c.name }],
    );
  return store.collections.flatMap((c) => walk(c.items, c, ""));
}

export function countRequests(items: HttpNode[]): number {
  return items.reduce((s, n) => s + (n.kind === "folder" ? countRequests(n.items) : 1), 0);
}

/** Filtre l'arbre (nom ou URL) ; les dossiers sans résultat disparaissent. */
export function filterTree(items: HttpNode[], q: string): HttpNode[] {
  const out: HttpNode[] = [];
  for (const n of items) {
    if (n.kind === "folder") {
      if (n.name.toLowerCase().includes(q)) out.push(n);
      else {
        const sub = filterTree(n.items, q);
        if (sub.length) out.push({ ...n, items: sub });
      }
    } else if (n.name.toLowerCase().includes(q) || n.url.toLowerCase().includes(q)) out.push(n);
  }
  return out;
}

// ---------------------------------------------------------------------------
// URL ↔ paramètres
// ---------------------------------------------------------------------------

const splitUrl = (url: string) => {
  const hash = url.indexOf("#");
  const noHash = hash >= 0 ? url.slice(0, hash) : url;
  const q = noHash.indexOf("?");
  return q >= 0 ? { base: noHash.slice(0, q), query: noHash.slice(q + 1) } : { base: noHash, query: null };
};

/** Paramètres lus dans la requête de l'URL (non décodés : saisis tels quels). */
export function parseQuery(url: string): KV[] {
  const { query } = splitUrl(url);
  if (!query) return [];
  return query
    .split("&")
    .filter((p) => p.length > 0)
    .map((p) => {
      const eq = p.indexOf("=");
      return eq >= 0
        ? { key: p.slice(0, eq), value: p.slice(eq + 1), enabled: true }
        : { key: p, value: "", enabled: true };
    });
}

/** L'URL a changé : les paramètres actifs suivent, les désactivés sont gardés. */
export function withUrl(r: HttpRequestDef, url: string): HttpRequestDef {
  return { ...r, url, params: [...parseQuery(url), ...r.params.filter((p) => !p.enabled)] };
}

/** Les paramètres ont changé : la requête de l'URL est reconstruite. */
export function withParams(r: HttpRequestDef, params: KV[]): HttpRequestDef {
  const { base } = splitUrl(r.url);
  const on = params.filter((p) => p.enabled && p.key);
  const query = on.map((p) => (p.value !== "" ? `${p.key}=${p.value}` : p.key)).join("&");
  return { ...r, params, url: query ? `${base}?${query}` : base };
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * {{nom}} ou :nom. Les deux-points ne comptent qu'en début de valeur ou de
 * segment (après / = & ? , espace, guillemet ouvrant…) : ni le port de l'URL, ni
 * `"cle":true`, ni une heure, ni `urn:isbn` ne sont pris pour des variables.
 */
const COLON = /(?<=^|[\s/=&?,([.-]|["']\s*:|(?:^|[\s:,[{(])["']):/.source;
const ANY_VAR_RE = new RegExp(`${VAR_RE.source}|${COLON}([A-Za-z_]\\w*)`, "g");

/**
 * Où accepter `:nom` en plus de {{nom}} :
 * - `url` : partout, une variable inconnue est signalée ;
 * - `value` : si la variable existe ou si elle forme toute la valeur, pour ne
 *   pas signaler (ni remplacer) du texte ordinaire ;
 * - absent : non reconnu (valeurs des variables elles-mêmes).
 */
export type ColonMode = "url" | "value";

export interface VarRef {
  at: number;
  raw: string;
  name: string;
}

/** Variables présentes dans un texte, dans l'ordre. */
export function findVars(text: string, scope: VarScope, colon?: ColonMode): VarRef[] {
  const out: VarRef[] = [];
  for (const m of text.matchAll(colon ? ANY_VAR_RE : VAR_RE)) {
    const at = m.index ?? 0;
    const raw = m[0];
    if (m[1] === undefined) {
      if (/^:(true|false|null)$/.test(raw)) continue;
      if (colon === "value" && !lookupVar(m[2], scope)) {
        const before = text[at - 1];
        const after = text[at + raw.length];
        const whole = before === undefined ? after === undefined : /["']/.test(before) && after === before;
        if (!whole) continue;
      }
    }
    out.push({ at, raw, name: m[1] ?? m[2] });
  }
  return out;
}

/** Variables dynamiques façon Postman ({{$guid}}…), recalculées à chaque envoi. */
function dynamicVar(name: string): string | undefined {
  switch (name) {
    case "$guid":
    case "$randomUUID":
      return crypto.randomUUID();
    case "$timestamp":
      return String(Math.floor(Date.now() / 1000));
    case "$isoTimestamp":
      return new Date().toISOString();
    case "$randomInt":
      return String(Math.floor(Math.random() * 1001));
  }
  return undefined;
}

/** Portée de résolution, de la plus prioritaire à la moins prioritaire. */
export interface VarScope {
  /** Variables de la requête. */
  request?: KV[];
  /** Variables de la collection. */
  collection?: KV[];
  /** Environnement actif. */
  env?: KV[];
  /** Variables automatiques (ex. baseUrl du service lié). */
  builtin?: Record<string, string>;
}

export type VarSource = "request" | "collection" | "env" | "builtin" | "dynamic";

export function lookupVar(name: string, scope: VarScope): { value: string; source: VarSource } | undefined {
  const fromList = (l?: KV[]) => l?.find((v) => v.enabled && v.key === name)?.value;
  let v = fromList(scope.request);
  if (v !== undefined) return { value: v, source: "request" };
  v = fromList(scope.collection);
  if (v !== undefined) return { value: v, source: "collection" };
  v = fromList(scope.env);
  if (v !== undefined) return { value: v, source: "env" };
  v = scope.builtin?.[name];
  if (v !== undefined) return { value: v, source: "builtin" };
  if (name.startsWith("$")) {
    v = dynamicVar(name);
    if (v !== undefined) return { value: v, source: "dynamic" };
  }
  return undefined;
}

const COLON_END_RE = new RegExp(`${COLON}([A-Za-z_]\\w*)?$`);
const DYNAMIC_VARS = ["$guid", "$timestamp", "$isoTimestamp", "$randomInt"];

/** Variables utilisables dans cette portée, une seule fois chacune (la prioritaire). */
function varItems(scope: VarScope): (Pick<CompletionItem, "label" | "kind" | "detail">)[] {
  const out = new Map<string, Pick<CompletionItem, "label" | "kind" | "detail">>();
  const add = (label: string, kind: CompletionItem["kind"], value: string) => {
    if (!label.trim() || out.has(label)) return;
    out.set(label, { label, kind, detail: value.length > 60 ? value.slice(0, 60) + "…" : value });
  };
  const lists = [["var-request", scope.request], ["var-collection", scope.collection], ["var-env", scope.env]] as const;
  for (const [kind, list] of lists) list?.forEach((v) => v.enabled && add(v.key, kind, v.value));
  for (const [k, v] of Object.entries(scope.builtin ?? {})) add(k, "var-auto", v);
  for (const k of DYNAMIC_VARS) add(k, "var-auto", "à chaque envoi");
  return [...out.values()];
}

/**
 * Autocomplétion des variables : après `{{`, après `:` là où `:nom` est reconnu,
 * ou n'importe où avec Ctrl+Espace.
 */
export function completeVars(
  text: string,
  pos: number,
  mode: CompletionMode,
  scope: VarScope,
  colon?: ColonMode,
): Completion | null {
  if (mode === "space") return null;
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const braces = /\{\{\s*([^{}\s]*)$/.exec(before);
  const col = !braces && colon ? COLON_END_RE.exec(before) : null;
  if (!braces && !col && mode !== "manual") return null;
  let from = pos;
  let to = pos;
  let prefix = "";
  if (braces) {
    prefix = braces[1];
    from = braces.index;
    // Accolades déjà refermées : le reste du nom et `}}` sont remplacés avec.
    to = pos + (/^[^{}\s]*\s*\}\}/.exec(after)?.[0].length ?? 0);
  } else if (col) {
    prefix = col[1] ?? "";
    from = col.index;
    to = pos + /^\w*/.exec(after)![0].length;
    // « : » seul dans du texte : on attend une lettre, sinon Entrée insérerait
    // une variable au lieu d'aller à la ligne.
    const opens = colon === "url" || /^$|["':]$/.test(before.slice(0, from));
    if (!prefix && !opens && mode !== "manual") return null;
  }
  const p = prefix.toLowerCase();
  const all = varItems(scope).filter((v) => v.label.toLowerCase().includes(p));
  const starts = (v: { label: string }) => v.label.toLowerCase().startsWith(p);
  const items: CompletionItem[] = [...all.filter(starts), ...all.filter((v) => !starts(v))].map((v) => ({
    ...v,
    insert: col && /^[A-Za-z_]\w*$/.test(v.label) ? `:${v.label}` : `{{${v.label}}}`,
  }));
  // Rien à proposer, ou seulement ce qui est déjà écrit.
  if (!items.length || (mode !== "manual" && items.length === 1 && items[0].insert === text.slice(from, to))) return null;
  return { from, to, prefix, items };
}

/**
 * Remplace les variables (récursif sur 5 niveaux) ; les inconnues restent telles
 * quelles. `:nom` n'est cherché que dans le texte saisi, pas dans les valeurs.
 */
export function resolveVars(text: string, scope: VarScope, missing?: Set<string>, colon?: ColonMode): string {
  let out = text;
  if (colon && text.includes(":")) {
    let last = 0;
    out = "";
    for (const r of findVars(text, scope, colon)) {
      const v = r.raw[0] === ":" ? lookupVar(r.name, scope) : undefined;
      if (r.raw[0] === ":" && !v) missing?.add(r.raw);
      out += text.slice(last, r.at) + (v ? v.value : r.raw);
      last = r.at + r.raw.length;
    }
    out += text.slice(last);
  }
  for (let depth = 0; depth < 5 && out.includes("{{"); depth++) {
    let changed = false;
    out = out.replace(VAR_RE, (all, name: string) => {
      const v = lookupVar(name, scope);
      if (v === undefined) {
        missing?.add(`{{${name}}}`);
        return all;
      }
      changed = true;
      return v.value;
    });
    if (!changed) break;
  }
  return out;
}

/** Écrit (ou ajoute) une variable dans une liste. */
export function setVar(list: KV[], key: string, value: string): KV[] {
  const i = list.findIndex((v) => v.key === key);
  if (i < 0) return [...list, { key, value, enabled: true }];
  return list.map((v, j) => (j === i ? { ...v, value, enabled: true } : v));
}

/** Crée une variable ; si elle existe désactivée, une valeur vide la réactive telle quelle. */
export function createVar(list: KV[], key: string, value: string): KV[] {
  return setVar(list, key, value || (list.find((v) => v.key === key)?.value ?? ""));
}

// ---------------------------------------------------------------------------
// Envoi
// ---------------------------------------------------------------------------

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/** Auth effective : celle de la requête, ou celle de la collection si « inherit ». */
export function effectiveAuth(r: HttpRequestDef, col?: HttpCollection): HttpAuth {
  if (r.auth.type !== "inherit") return r.auth;
  return col?.auth ?? { type: "none" };
}

const hasHeader = (h: [string, string][], name: string) =>
  h.some(([k]) => k.toLowerCase() === name.toLowerCase());

/** Construit la charge utile de `http_send` ; `missing` reçoit les variables inconnues (telles qu'écrites). */
export function buildPayload(
  r: HttpRequestDef,
  scope: VarScope,
  col: HttpCollection | undefined,
  missing: Set<string>,
): HttpSendPayload {
  const res = (s: string) => resolveVars(s, scope, missing, "value");
  let url = resolveVars(r.url.trim(), scope, missing, "url");
  if (url && !/^https?:\/\//i.test(url)) url = "http://" + url;
  const headers: [string, string][] = r.headers
    .filter((h) => h.enabled && h.key.trim())
    .map((h) => [res(h.key.trim()), res(h.value)]);

  const auth = effectiveAuth(r, col);
  if (!hasHeader(headers, "authorization")) {
    if (auth.type === "bearer" && auth.token)
      headers.push(["Authorization", `Bearer ${res(auth.token)}`]);
    else if (auth.type === "basic" && (auth.username || auth.password))
      headers.push(["Authorization", `Basic ${b64(`${res(auth.username ?? "")}:${res(auth.password ?? "")}`)}`]);
  }

  let body: HttpSendPayload["body"] = { kind: "none" };
  switch (r.bodyMode) {
    case "json":
    case "text":
      body = { kind: "raw", content: res(r.bodyRaw) };
      if (!hasHeader(headers, "content-type"))
        headers.push(["Content-Type", r.bodyMode === "json" ? "application/json" : "text/plain"]);
      break;
    case "form":
      body = {
        kind: "form",
        fields: r.form.filter((f) => f.enabled && f.key).map((f) => [res(f.key), res(f.value)]),
      };
      break;
    case "multipart":
      body = {
        kind: "multipart",
        parts: r.multipart
          .filter((f) => f.enabled && f.key)
          .map((f) => ({ name: res(f.key), value: f.file ? f.value : res(f.value), file: !!f.file })),
      };
      break;
  }
  return { method: r.method, url, headers, body };
}

// ---------------------------------------------------------------------------
// Réponse : extraction de valeurs
// ---------------------------------------------------------------------------

/** Lit `data.items[0].id` (préfixe `$.` toléré) dans un objet JSON. */
export function getPath(obj: unknown, path: string): unknown {
  const p = path.trim().replace(/^\$\.?/, "");
  if (!p) return obj;
  const tokens = p.match(/[^.[\]]+|\[(\d+)\]/g) ?? [];
  let cur: unknown = obj;
  for (const t of tokens) {
    if (cur == null) return undefined;
    const key = t.startsWith("[") ? Number(t.slice(1, -1)) : t;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

export function tryParseJson(s: string): unknown | undefined {
  const t = s.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/**
 * Applique les extractions : chemin JSON dans le corps, ou `header.Nom` pour
 * un en-tête. Renvoie variable → valeur (seulement celles trouvées).
 */
export function runExtractions(rules: Extraction[], resp: HttpResponseData): Record<string, string> {
  const out: Record<string, string> = {};
  const active = rules.filter((r) => r.enabled && r.path.trim() && r.variable.trim());
  if (!active.length) return out;
  const json = tryParseJson(resp.body);
  for (const r of active) {
    const path = r.path.trim();
    let v: unknown;
    const h = /^headers?\.(.+)$/i.exec(path);
    if (h) v = resp.headers.find(([k]) => k.toLowerCase() === h[1].toLowerCase())?.[1];
    else if (json !== undefined) v = getPath(json, path);
    if (v === undefined || v === null) continue;
    out[r.variable.trim()] = typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  return out;
}

/** Chemins du JSON dont la dernière clé est `key` (parcours borné). */
function pathsTo(json: unknown, key: string): string[] {
  const found: string[] = [];
  let left = 5000;
  const walk = (v: unknown, path: string) => {
    if (v === null || typeof v !== "object" || left-- <= 0 || found.length >= 3) return;
    for (const [k, x] of Object.entries(v)) {
      const p = Array.isArray(v) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
      if (k.toLowerCase() === key.toLowerCase() && x != null) found.push(p);
      walk(x, p);
    }
  };
  walk(json, "");
  return found;
}

/** Explique chaque extraction active qui n'a rien trouvé dans la réponse. */
export function failedExtractions(rules: Extraction[], resp: HttpResponseData): string[] {
  const json = tryParseJson(resp.body);
  return rules
    .filter((r) => r.enabled && r.path.trim() && r.variable.trim())
    .filter((r) => !Object.keys(runExtractions([r], resp)).length)
    .map((r) => {
      const path = r.path.trim();
      const head = `« ${path} » introuvable, ${r.variable.trim()} n'a pas été mis à jour`;
      if (/^headers?\./i.test(path)) return `${head}.`;
      if (json === undefined) return `${head} : la réponse n'est pas du JSON.`;
      const near = pathsTo(json, path.match(/[^.[\]]+/g)?.filter((k) => !/^\d+$/.test(k)).pop() ?? "");
      if (near.length) return `${head}. Essayez : ${near.join(" ou ")}`;
      const keys = Array.isArray(json) ? ["[0]"] : Object.keys(json as object).slice(0, 8);
      return `${head}. À la racine de la réponse : ${keys.join(", ") || "rien"}`;
    });
}

// ---------------------------------------------------------------------------
// Divers
// ---------------------------------------------------------------------------

export function formatSize(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} Ko`;
  return `${(n / 1048576).toFixed(1)} Mo`;
}

export function formatTime(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/** Deux définitions de requête identiques (hors id) ? Sert à l'indicateur « modifié ». */
export function sameRequest(a: HttpRequestDef, b: HttpRequestDef): boolean {
  // `variables` absent (ancien fichier) équivaut à une liste vide.
  const flat = ({ variables, ...r }: HttpRequestDef) => JSON.stringify([{ ...r, id: "" }, variables ?? []]);
  return flat(a) === flat(b);
}
