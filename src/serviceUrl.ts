// URL locale d'un service / front : http(s)://localhost:<port><chemin>.
// Le port, le schéma et le chemin se règlent par projet (clic droit sur la puce du port,
// ou Réglages → Projets) et sont stockés dans config.service_urls.
import type { Project, ServiceUrl } from "./types";

/** Le projet expose-t-il une URL locale ouvrable (service ou front avec port) ? */
export const hasServiceUrl = (p: Project) =>
  p.port != null && (p.kind === "service" || p.kind === "front");

/** Le projet peut-il avoir un port (détecté ou saisi à la main) ? */
export const canHavePort = (p: Project) => p.kind === "service" || p.kind === "front";

/** Port trouvé par le scan, avant réglage manuel. */
export const detectedPort = (p: Project): number | null =>
  p.detected_port !== undefined ? p.detected_port : p.port;

/** Port saisi → 1..65535, undefined si vide ou invalide. */
export function parsePort(s: string): number | undefined {
  const n = /^\d+$/.test(s.trim()) ? Number(s) : 0;
  return n >= 1 && n <= 65535 ? n : undefined;
}

/** Applique les ports réglés à la main (projet et sous-projets d'un fullstack). */
export function withPort(p: Project, urls?: Record<string, ServiceUrl>): Project {
  const detected = detectedPort(p);
  return {
    ...p,
    detected_port: detected,
    port: (canHavePort(p) ? urls?.[p.id]?.port : undefined) ?? detected,
    children: p.children?.map((c) => withPort(c, urls)),
  };
}

/** Normalise un chemin saisi : "" ou "/api", "api" → "/api". */
export function normalizePath(path: string | undefined): string {
  const t = (path ?? "").trim();
  if (!t) return "";
  return t.startsWith("/") || t.startsWith("?") || t.startsWith("#") ? t : "/" + t;
}

/** Racine du service, sans le chemin d'interface : http(s)://localhost:<port>. */
export function serviceOriginFor(p: Project, cfg?: ServiceUrl): string | null {
  const port = cfg?.port ?? detectedPort(p);
  return port == null ? null : `${cfg?.https ? "https" : "http"}://localhost:${port}`;
}

/** URL complète du service, null si le projet n'a pas de port. */
export function serviceUrlFor(p: Project, cfg?: ServiceUrl): string | null {
  const origin = serviceOriginFor(p, cfg);
  return origin && origin + normalizePath(cfg?.path);
}

/** Réglage « vide » (port détecté, http, sans chemin) : inutile de le stocker. */
export const isDefaultServiceUrl = (cfg: ServiceUrl) =>
  cfg.port == null && !cfg.https && !normalizePath(cfg.path);
