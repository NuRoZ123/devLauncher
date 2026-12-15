// Import des exports JSON de Postman : collections (v2.0 / v2.1) et
// environnements. Les scripts (pre-request / tests) ne sont pas repris.
import { HTTP_METHODS, type HttpAuth, type HttpCollection, type HttpEnvironment, type HttpMethod, type HttpNode, type KV } from "./types";
import { newCollection, newEnvironment, newFolder, newRequest, parseQuery } from "./model";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export type PostmanImport =
  | { kind: "collection"; collection: HttpCollection; scripts: number }
  | { kind: "environment"; environment: HttpEnvironment };

const str = (v: unknown) => (v == null ? "" : typeof v === "string" ? v : String(v));

const kvList = (list: Any[] | undefined): KV[] =>
  Array.isArray(list)
    ? list
        .filter((x) => x && (x.key != null || x.name != null))
        .map((x) => ({ key: str(x.key ?? x.name), value: str(x.value), enabled: !x.disabled && x.enabled !== false }))
    : [];

/** Auth Postman : `{ type: "bearer", bearer: [{ key: "token", value }] }` (v2.1) ou objet (v2.0). */
function convertAuth(a: Any): HttpAuth | undefined {
  if (!a || typeof a !== "object") return undefined;
  const get = (type: string, key: string): string => {
    const v = a[type];
    if (Array.isArray(v)) return str(v.find((x: Any) => x?.key === key)?.value);
    if (v && typeof v === "object") return str(v[key]);
    return "";
  };
  switch (a.type) {
    case "noauth":
      return { type: "none" };
    case "bearer":
      return { type: "bearer", token: get("bearer", "token") };
    case "basic":
      return { type: "basic", username: get("basic", "username"), password: get("basic", "password") };
    default:
      return undefined; // type non géré (oauth2, apikey…) : hérite
  }
}

function convertUrl(u: Any): string {
  if (typeof u === "string") return u;
  if (!u || typeof u !== "object") return "";
  if (typeof u.raw === "string") return u.raw;
  // Pas de « raw » : reconstruction depuis les morceaux.
  const host = Array.isArray(u.host) ? u.host.join(".") : str(u.host);
  const path = Array.isArray(u.path) ? u.path.join("/") : str(u.path);
  const proto = u.protocol ? `${u.protocol}://` : "";
  const port = u.port ? `:${u.port}` : "";
  const query = kvList(u.query)
    .filter((p) => p.enabled)
    .map((p) => (p.value ? `${p.key}=${p.value}` : p.key))
    .join("&");
  return `${proto}${host}${port}${path ? "/" + path : ""}${query ? "?" + query : ""}`;
}

function countScripts(x: Any): number {
  return Array.isArray(x?.event)
    ? x.event.filter((e: Any) => {
        const exec = e?.script?.exec;
        return Array.isArray(exec) ? exec.some((l: Any) => str(l).trim()) : str(exec).trim();
      }).length
    : 0;
}

function convertItems(items: Any[], inherited: HttpAuth | undefined, counter: { scripts: number }): HttpNode[] {
  if (!Array.isArray(items)) return [];
  const out: HttpNode[] = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    counter.scripts += countScripts(it);
    if (Array.isArray(it.item)) {
      // Dossier : son auth s'applique aux requêtes en « hérite » qu'il contient.
      const f = newFolder(str(it.name) || "Dossier");
      f.items = convertItems(it.item, convertAuth(it.auth) ?? inherited, counter);
      out.push(f);
      continue;
    }
    const req: Any = typeof it.request === "string" ? { url: it.request } : it.request ?? {};
    const r = newRequest(str(it.name) || "Requête");
    const m = str(req.method || "GET").toUpperCase() as HttpMethod;
    r.method = HTTP_METHODS.includes(m) ? m : "GET";
    r.url = convertUrl(req.url);
    const query = typeof req.url === "object" ? kvList(req.url?.query) : [];
    r.params = query.length ? [...parseQuery(r.url), ...query.filter((p) => !p.enabled)] : parseQuery(r.url);
    // Variables de chemin de Postman (/users/:id) → variables de la requête.
    if (typeof req.url === "object") r.variables = kvList(req.url?.variable).filter((v) => v.value !== "");
    r.headers = kvList(req.header);
    r.auth = convertAuth(req.auth) ?? inherited ?? { type: "inherit" };

    const body = req.body;
    switch (body?.mode) {
      case "raw": {
        const lang = str(body.options?.raw?.language).toLowerCase();
        const raw = str(body.raw);
        const t = raw.trim();
        r.bodyMode = lang === "json" || (!lang && (t.startsWith("{") || t.startsWith("["))) ? "json" : "text";
        r.bodyRaw = raw;
        break;
      }
      case "urlencoded":
        r.bodyMode = "form";
        r.form = kvList(body.urlencoded);
        break;
      case "formdata":
        r.bodyMode = "multipart";
        r.multipart = Array.isArray(body.formdata)
          ? body.formdata.map((f: Any) =>
              f?.type === "file"
                ? { key: str(f.key), value: Array.isArray(f.src) ? str(f.src[0]) : str(f.src), enabled: !f.disabled, file: true }
                : { key: str(f.key), value: str(f.value), enabled: !f.disabled },
            )
          : [];
        break;
      case "graphql":
        r.bodyMode = "json";
        r.bodyRaw = JSON.stringify(
          { query: str(body.graphql?.query), variables: (() => {
            try {
              return JSON.parse(str(body.graphql?.variables) || "{}");
            } catch {
              return {};
            }
          })() },
          null,
          2,
        );
        break;
    }
    out.push(r);
  }
  return out;
}

/** Analyse un fichier JSON Postman ; lève une erreur si le format n'est pas reconnu. */
export function importPostman(text: string): PostmanImport {
  let data: Any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Fichier JSON invalide.");
  }
  // Export « collection » enveloppé (API Postman) : { collection: {…} }.
  if (data?.collection?.info) data = data.collection;

  if (data?.info && Array.isArray(data.item)) {
    const counter = { scripts: countScripts(data) };
    const c = newCollection(str(data.info.name) || "Collection importée");
    c.auth = convertAuth(data.auth) ?? { type: "none" };
    c.variables = kvList(data.variable);
    c.items = convertItems(data.item, undefined, counter);
    return { kind: "collection", collection: c, scripts: counter.scripts };
  }
  if (Array.isArray(data?.values) && (data._postman_variable_scope === "environment" || data.name != null)) {
    const e = newEnvironment(str(data.name) || "Environnement importé");
    e.variables = kvList(data.values);
    return { kind: "environment", environment: e };
  }
  throw new Error("Format non reconnu : attendu un export de collection (v2.x) ou d'environnement Postman.");
}
