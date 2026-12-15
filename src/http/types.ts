// Client HTTP façon Postman : modèle persisté dans http.json (dossier de config
// de l'app). Collections libres (éventuellement liées à un service), dossiers,
// requêtes et environnements.

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Ligne clé / valeur (params, en-têtes, variables, formulaires). */
export interface KV {
  key: string;
  value: string;
  enabled: boolean;
  /** multipart uniquement : `value` est le chemin d'un fichier. */
  file?: boolean;
}

export type BodyMode = "none" | "json" | "text" | "form" | "multipart";

export type AuthType = "inherit" | "none" | "bearer" | "basic";
export interface HttpAuth {
  type: AuthType;
  token?: string;
  username?: string;
  password?: string;
}

/** Après une réponse 2xx : valeur au chemin `path` → variable `variable`. */
export interface Extraction {
  path: string;
  variable: string;
  enabled: boolean;
}

export interface HttpRequestDef {
  kind: "request";
  id: string;
  name: string;
  method: HttpMethod;
  /** URL telle que saisie (requête comprise) : source de vérité. */
  url: string;
  /** Paramètres de requête : les actifs reflètent la requête de l'URL. */
  params: KV[];
  headers: KV[];
  bodyMode: BodyMode;
  bodyRaw: string;
  form: KV[];
  multipart: KV[];
  auth: HttpAuth;
  extract: Extraction[];
  /** Variables propres à la requête, prioritaires (absent des anciens fichiers). */
  variables?: KV[];
}

export interface HttpFolder {
  kind: "folder";
  id: string;
  name: string;
  items: HttpNode[];
}

export type HttpNode = HttpFolder | HttpRequestDef;

export interface HttpCollection {
  id: string;
  name: string;
  items: HttpNode[];
  variables: KV[];
  /** Auth héritée par les requêtes en « inherit ». */
  auth: HttpAuth;
  /** Service lié : variable {{baseUrl}} automatique. */
  serviceId?: string;
}

export interface HttpEnvironment {
  id: string;
  name: string;
  variables: KV[];
}

export interface HttpStore {
  version: 1;
  collections: HttpCollection[];
  environments: HttpEnvironment[];
  activeEnvId?: string;
}

/** Réponse renvoyée par la commande Rust `http_send`. */
export interface HttpResponseData {
  status: number;
  status_text: string;
  headers: [string, string][];
  body: string;
  binary: boolean;
  truncated: boolean;
  size: number;
  time_ms: number;
}

/** Charge utile de la commande Rust `http_send`. */
export interface HttpSendPayload {
  method: string;
  url: string;
  headers: [string, string][];
  body:
    | { kind: "none" }
    | { kind: "raw"; content: string }
    | { kind: "form"; fields: [string, string][] }
    | { kind: "multipart"; parts: { name: string; value: string; file: boolean }[] };
  timeout_ms?: number;
}
