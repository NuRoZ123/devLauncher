import { memo, useMemo, useRef, useState } from "react";
import { highlightCode } from "../../highlight";
import { formatJson } from "../../http/jsonTree";
import { formatSize, formatTime, tryParseJson } from "../../http/model";
import type { HttpResponseData } from "../../http/types";
import { foldAll, JsonTree } from "./JsonTree";

/** Au-delà, pas de coloration (highlight.js deviendrait lent). */
const HIGHLIGHT_MAX = 400_000;

interface Props {
  resp?: HttpResponseData;
  error?: string;
  sending: boolean;
  /** Variables inconnues lors du dernier envoi. */
  missing?: string[];
  /** Variables extraites de la dernière réponse (et où elles ont été écrites). */
  extracted?: { vars: Record<string, string>; target: string | null };
  /** Extractions qui n'ont rien trouvé (message prêt à afficher). */
  extractFailed?: string[];
}

function langFor(resp: HttpResponseData, isJson: boolean): string | null {
  const ct = resp.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1].toLowerCase() ?? "";
  // Le type annoncé compte aussi pour un JSON tronqué ou invalide.
  if (isJson || ct.includes("json")) return "json";
  if (ct.includes("html")) return "xml";
  if (ct.includes("xml")) return "xml";
  if (ct.includes("javascript")) return "javascript";
  if (ct.includes("css")) return "css";
  if (ct.includes("yaml")) return "yaml";
  // Type absent ou trompeur (text/plain) : on se fie au début du corps.
  const head = resp.body.trimStart().slice(0, 40);
  if (/^<[!?a-z]/i.test(head)) return "xml";
  if (/^(\{\s*["}]|\[\s*[[{"\]\d-])/.test(head)) return "json";
  return null;
}

/** Couleur d'une valeur d'en-tête : nombre, booléen ou texte. */
const headerClass = (v: string) =>
  /^-?\d+(\.\d+)?$/.test(v) ? "http-tok-num" : /^(true|false)$/i.test(v) ? "http-tok-lit" : "http-tok-str";

const statusClass = (s: number) =>
  s >= 500 ? "s5" : s >= 400 ? "s4" : s >= 300 ? "s3" : s >= 200 ? "s2" : "s1";

export const HttpResponseView = memo(function HttpResponseView({ resp, error, sending, missing, extracted, extractFailed }: Props) {
  const [tab, setTab] = useState<"body" | "headers">("body");
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  /** Objets réduits dans le JSON : gardés d'un envoi à l'autre. */
  const folds = useRef(new Set<string>());
  const tree = useRef<HTMLPreElement | null>(null);

  const view = useMemo(() => {
    if (!resp || resp.binary) return null;
    const json = tryParseJson(resp.body);
    if (json !== undefined && !raw) {
      const f = formatJson(resp.body);
      return { text: f.text, html: f.text.length <= HIGHLIGHT_MAX ? f.html : null, isJson: true, tree: true };
    }
    const text = resp.body;
    const lang = langFor(resp, json !== undefined);
    const html = text.length <= HIGHLIGHT_MAX ? highlightCode(text, lang) : null;
    return { text, html, isJson: json !== undefined, tree: false };
  }, [resp, raw]);

  const copy = () => {
    if (!view) return;
    void navigator.clipboard.writeText(view.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const notices = (
    <>
      {missing && missing.length > 0 && (
        <div className="http-notice warn">
          Variables inconnues (envoyées telles quelles) : {missing.join(", ")}
        </div>
      )}
      {extractFailed?.map((m) => (
        <div key={m} className="http-notice warn">
          Extraction : {m}
        </div>
      ))}
      {extracted && Object.keys(extracted.vars).length > 0 && (
        <div className="http-notice ok">
          {extracted.target ? `Extrait → ${extracted.target} : ` : "Extrait (non conservé : aucun environnement actif ni collection) : "}
          {Object.entries(extracted.vars)
            .map(([k, v]) => `${k} = ${v.length > 60 ? v.slice(0, 60) + "…" : v}`)
            .join(" · ")}
        </div>
      )}
    </>
  );

  if (sending)
    return (
      <div className="http-resp http-resp-empty">
        <span className="spinner" /> Envoi en cours…
      </div>
    );
  if (error)
    return (
      <div className="http-resp">
        {notices}
        <div className="banner-error http-resp-error">{error}</div>
      </div>
    );
  if (!resp)
    return (
      <div className="http-resp http-resp-empty muted">
        Envoyez la requête pour voir la réponse <kbd>Ctrl</kbd>+<kbd>Entrée</kbd>
      </div>
    );

  return (
    <div className="http-resp">
      <div className="http-resp-bar">
        <span className={"http-status " + statusClass(resp.status)}>
          {resp.status} {resp.status_text}
        </span>
        <span className="http-resp-meta">{formatTime(resp.time_ms)}</span>
        <span className="http-resp-meta">
          {formatSize(resp.size)}
          {resp.truncated ? " (tronqué)" : ""}
        </span>
        <div className="http-resp-tabs">
          <button className={"dbsub-tab" + (tab === "body" ? " on" : "")} onClick={() => setTab("body")}>
            Corps
          </button>
          <button className={"dbsub-tab" + (tab === "headers" ? " on" : "")} onClick={() => setTab("headers")}>
            En-têtes <span className="muted">({resp.headers.length})</span>
          </button>
        </div>
        {tab === "body" && view && (
          <div className="http-resp-actions">
            {view.tree && view.html != null && (
              <>
                <button className="btn btn-ghost btn-sm" onClick={() => foldAll(tree.current, folds.current, true)}>
                  Tout réduire
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => foldAll(tree.current, folds.current, false)}>
                  Tout déplier
                </button>
              </>
            )}
            {view.isJson && (
              <button className={"btn btn-ghost btn-sm" + (raw ? " active" : "")} onClick={() => setRaw((r) => !r)}>
                {raw ? "Brut" : "Formaté"}
              </button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={copy}>
              {copied ? "✓ Copié" : "Copier"}
            </button>
          </div>
        )}
      </div>
      {notices}
      {tab === "body" ? (
        resp.binary ? (
          <div className="empty">Réponse binaire ({formatSize(resp.size)}) : non affichable.</div>
        ) : !view?.text ? (
          <div className="empty">Corps vide.</div>
        ) : view.tree && view.html != null ? (
          <JsonTree html={view.html} folds={folds.current} boxRef={tree} />
        ) : view.html != null ? (
          <pre className="http-body mv-text" dangerouslySetInnerHTML={{ __html: view.html }} />
        ) : (
          <pre className="http-body mv-text">{view.text}</pre>
        )
      ) : (
        <div className="http-resp-headers">
          <table>
            <tbody>
              {resp.headers.map(([k, v], i) => (
                <tr key={i}>
                  <th>{k}</th>
                  <td className={headerClass(v)}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
});
