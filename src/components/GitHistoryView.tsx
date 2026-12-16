import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, patchFileName, pickPatchDest } from "../api";
import type { FileVersions, GitChange, LogCommit } from "../types";
import { useSplit } from "../useSplit";
import { DiffView } from "./DiffView";

const PAGE = 100;

const STATUS_LABEL: Record<string, string> = {
  M: "Modifié",
  A: "Ajouté",
  D: "Supprimé",
  R: "Renommé",
  C: "Copié",
  T: "Type modifié",
};

interface Props {
  gitExe: string;
  path: string;
  /** Branche courante (sélection par défaut). */
  branch?: string;
  /** Libellé de `branch` quand ce n'est pas une branche listée (ex. MERGE_HEAD). */
  branchLabel?: string;
  /** Fichier filtré à l'ouverture (chemin relatif à la racine du dépôt). */
  initialFile?: string;
}

/**
 * Historique git façon onglet « Log » de JetBrains : commits d'une branche (ou
 * de toutes), filtre sur les messages, historique d'un fichier (suit les
 * renommages) et détail d'un commit : fichiers modifiés et diff de chacun.
 */
export function GitHistoryView({ gitExe, path, branch, branchLabel, initialFile }: Props) {
  const [refs, setRefs] = useState<string[]>([]);
  const initialRev = branch && branch !== "—" ? branch : "HEAD";
  const [rev, setRev] = useState(initialRev);
  const [file, setFile] = useState<string | null>(initialFile ?? null);
  const [commits, setCommits] = useState<LogCommit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // Recherche envoyée à git (tout l'historique), après une courte pause de frappe.
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(filter.trim()), 350);
    return () => clearTimeout(t);
  }, [filter]);
  const [selected, setSelected] = useState<LogCommit | null>(null);
  // Menu du clic droit sur un commit (patch, copie du hash).
  const [menu, setMenu] = useState<{ commit: LogCommit; x: number; y: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element && e.target.closest(".gh-menu"))) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenu(null);
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  /** Enregistre le patch du commit (nom par défaut façon git format-patch). */
  const savePatch = async (c: LogCommit) => {
    setMenu(null);
    try {
      const dest = await pickPatchDest(patchFileName(c.subject, c.short));
      if (!dest) return;
      await api.gitFormatPatch(gitExe, path, c.hash, dest);
      setError(null);
      setNotice(`Patch enregistré : ${dest}`);
    } catch (e) {
      setError(String(e));
    }
  };
  const copyPatch = async (c: LogCommit) => {
    setMenu(null);
    try {
      const txt = await api.gitFormatPatch(gitExe, path, c.hash, null);
      await navigator.clipboard.writeText(txt);
      setError(null);
      setNotice(`Patch de ${c.short} copié dans le presse-papiers.`);
    } catch (e) {
      setError(String(e));
    }
  };
  // Volets redimensionnables : liste des commits | détail.
  const split = useSplit("history.list", 38, 18, 75);

  // ----- Recherche de fichier (fichiers suivis du dépôt) -----
  const [allFiles, setAllFiles] = useState<string[] | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [fileOpen, setFileOpen] = useState(false);
  const fileBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.gitRefs(gitExe, path).then(setRefs).catch(() => setRefs([]));
  }, [gitExe, path]);

  // Liste chargée au premier usage de la recherche (peut être longue).
  const ensureFiles = () => {
    if (allFiles === null)
      api
        .gitLsFiles(gitExe, path)
        .then(setAllFiles)
        .catch(() => setAllFiles([]));
  };
  const fileMatches = useMemo(() => {
    if (!allFiles) return [];
    const q = fileQuery.trim().toLowerCase();
    if (!q) return allFiles.slice(0, 50);
    // Les fichiers dont le NOM contient la recherche passent en tête.
    const hits = allFiles.filter((f) => f.toLowerCase().includes(q));
    const byName = (f: string) => (f.toLowerCase().split("/").pop()!.includes(q) ? 0 : 1);
    return hits.sort((a, b) => byName(a) - byName(b) || a.length - b.length).slice(0, 50);
  }, [allFiles, fileQuery]);
  useEffect(() => {
    if (!fileOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!fileBox.current?.contains(e.target as Node)) setFileOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [fileOpen]);

  // ----- Chargement des commits (par pages) -----
  const loadSeq = useRef(0);
  const load = useCallback(
    async (skip: number) => {
      const seq = ++loadSeq.current;
      setLoading(true);
      try {
        const page = await api.gitLog(gitExe, path, rev, file, skip, PAGE, search || null);
        if (seq !== loadSeq.current) return; // une sélection plus récente l'emporte
        setCommits((cur) => (skip === 0 ? page : [...cur, ...page]));
        // Une recherche renvoie tous ses résultats d'un coup (pas de page suivante).
        setHasMore(!search && page.length === PAGE);
        setError(null);
      } catch (e) {
        if (seq === loadSeq.current) setError(String(e));
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [gitExe, path, rev, file, search],
  );
  useEffect(() => {
    setSelected(null);
    void load(0);
  }, [load]);

  const shown = commits;

  return (
    <div className="gh">
      <div className="gh-bar">
        <select className="gh-rev" value={rev} onChange={(e) => setRev(e.target.value)} title="Branche affichée">
          <option value="HEAD">HEAD (branche courante)</option>
          <option value="--all">Toutes les branches</option>
          {/* Révision de départ hors liste (MERGE_HEAD, REBASE_HEAD…). */}
          {initialRev !== "HEAD" && initialRev !== "--all" && !refs.includes(initialRev) && (
            <option value={initialRev}>{branchLabel ?? initialRev}</option>
          )}
          {refs.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>

        <div className="gh-file" ref={fileBox}>
          {file ? (
            <span className="gh-file-chip" title={file}>
              📄 {file}
              <button className="tab-close" onClick={() => setFile(null)} title="Revenir à l'historique de la branche">
                ×
              </button>
            </span>
          ) : (
            <input
              className="gh-input"
              placeholder="Historique d'un fichier…"
              value={fileQuery}
              onFocus={() => {
                ensureFiles();
                setFileOpen(true);
              }}
              onChange={(e) => {
                setFileQuery(e.target.value);
                setFileOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && fileMatches[0]) {
                  setFile(fileMatches[0]);
                  setFileOpen(false);
                }
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setFileOpen(false);
                }
              }}
            />
          )}
          {fileOpen && !file && (
            <div className="gh-file-list">
              {allFiles === null ? (
                <div className="muted gh-file-empty">
                  <span className="spinner spinner-xs" /> Chargement des fichiers…
                </div>
              ) : fileMatches.length === 0 ? (
                <div className="muted gh-file-empty">Aucun fichier suivi ne correspond.</div>
              ) : (
                fileMatches.map((f) => {
                  const cut = f.lastIndexOf("/") + 1;
                  return (
                    <button
                      key={f}
                      className="gh-file-item"
                      onClick={() => {
                        setFile(f);
                        setFileOpen(false);
                      }}
                    >
                      <span>{f.slice(cut)}</span>
                      <span className="muted">{f.slice(0, cut)}</span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        <input
          className="gh-input gh-filter"
          placeholder="Rechercher dans tout l'historique : message, auteur, hash…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button className="btn btn-ghost btn-sm" onClick={() => void load(0)} disabled={loading} title="Actualiser">
          ↻
        </button>
      </div>

      {error && <div className="banner-error">{error}</div>}
      {notice && <div className="banner-ok">{notice}</div>}

      <div className="gh-body" ref={split.ref} style={{ gridTemplateColumns: `${split.pct}% 6px minmax(0, 1fr)` }}>
        <div
          className="gh-list"
          onScroll={(e) => {
            // Arrivé près du bas : page suivante, sans bouton.
            const el = e.currentTarget;
            if (hasMore && !loading && el.scrollTop + el.clientHeight >= el.scrollHeight - 150)
              void load(commits.length);
          }}
        >
          {shown.map((c) => (
            <button
              key={c.hash}
              className={"gh-row" + (selected?.hash === c.hash ? " sel" : "")}
              onClick={() => setSelected(c)}
              onContextMenu={(e) => {
                e.preventDefault();
                setSelected(c);
                setMenu({ commit: c, x: e.clientX, y: e.clientY });
              }}
              title={`${c.hash}\n${c.author} — ${c.date}`}
            >
              <span className="gh-row-subj">
                {c.parents.length > 1 && <span className="gh-merge" title="Commit de fusion">⑂ </span>}
                {c.subject}
                {c.refs.map((r) => (
                  <span key={r} className={"gh-ref" + (r.startsWith("tag: ") ? " gh-ref-tag" : r.includes("/") ? " gh-ref-remote" : "")}>
                    {r.replace(/^tag: /, "🏷 ")}
                  </span>
                ))}
              </span>
              <span className="gh-row-meta">
                <span className="gh-row-author">{c.author}</span>
                <span className="muted" title={c.date}>
                  {c.rel}
                </span>
                <code className="gh-hash">{c.short}</code>
              </span>
            </button>
          ))}
          {loading && (
            <div className="muted gh-more">
              <span className="spinner spinner-xs" /> Chargement…
            </div>
          )}
          {!loading && shown.length === 0 && (
            <div className="muted gh-more">{search ? `Aucun commit ne correspond à « ${search} ».` : "Aucun commit."}</div>
          )}
          {!loading && search && shown.length > 0 && (
            <div className="muted gh-more">
              {shown.length} résultat{shown.length > 1 ? "s" : ""} dans tout l'historique
            </div>
          )}
        </div>

        <div className="splitter" onMouseDown={split.onMouseDown} title="Glisser pour redimensionner" />

        <div className="gh-detail">
          {selected ? (
            <CommitDetail key={selected.hash} gitExe={gitExe} path={path} commit={selected} focusFile={file} />
          ) : (
            <div className="muted gh-placeholder">Sélectionnez un commit pour voir ses fichiers et leurs modifications.</div>
          )}
        </div>
      </div>

      {menu && (
        <div
          className="context-menu gh-menu"
          style={{
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 248)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 150)),
            width: 240,
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="menu-title" title={menu.commit.subject}>
            {menu.commit.short} — {menu.commit.subject}
          </div>
          <button
            className="menu-item"
            disabled={menu.commit.parents.length > 1}
            title={menu.commit.parents.length > 1 ? "Un commit de fusion ne peut pas être exporté en patch" : undefined}
            onClick={() => void savePatch(menu.commit)}
          >
            Créer un patch…
          </button>
          <button
            className="menu-item"
            disabled={menu.commit.parents.length > 1}
            onClick={() => void copyPatch(menu.commit)}
          >
            Copier le patch
          </button>
          <div className="menu-sep" />
          <button
            className="menu-item"
            onClick={() => {
              const h = menu.commit.hash;
              setMenu(null);
              void navigator.clipboard.writeText(h).then(() => setNotice("Hash copié."));
            }}
          >
            Copier le hash
          </button>
        </div>
      )}
    </div>
  );
}

/** Détail d'un commit : en-tête, fichiers modifiés, comparaison 2 volets du fichier choisi. */
function CommitDetail({
  gitExe,
  path,
  commit,
  focusFile,
}: {
  gitExe: string;
  path: string;
  commit: LogCommit;
  /** Fichier recherché : ouvert d'office s'il fait partie du commit. */
  focusFile: string | null;
}) {
  const parent = commit.parents[0] ?? "";
  const [files, setFiles] = useState<GitChange[] | null>(null);
  const [open, setOpen] = useState<GitChange | null>(null);
  const [versions, setVersions] = useState<FileVersions | null>(null);
  const [verError, setVerError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Volets redimensionnables : liste des fichiers / comparaison.
  const split = useSplit("history.files", 28, 8, 85, "y");

  useEffect(() => {
    let alive = true;
    api
      .gitCommitChanges(gitExe, path, commit.hash, parent)
      .then((fs) => {
        if (!alive) return;
        setFiles(fs);
        // Historique d'un fichier : ce fichier (ou son ancien nom) d'abord.
        const focus = focusFile ? fs.find((f) => f.path === focusFile || f.orig === focusFile) : undefined;
        setOpen(focus ?? fs[0] ?? null);
      })
      .catch(() => alive && setFiles([]));
    return () => {
      alive = false;
    };
  }, [gitExe, path, commit.hash, parent, focusFile]);

  useEffect(() => {
    setVersions(null);
    setVerError(null);
    if (!open) return;
    let alive = true;
    api
      .gitCommitFileVersions(gitExe, path, commit.hash, parent, open.path, open.orig)
      .then((v) => alive && setVersions(v))
      .catch((e) => alive && setVerError(String(e)));
    return () => {
      alive = false;
    };
  }, [gitExe, path, commit.hash, parent, open]);

  const parentShort = parent ? parent.slice(0, 7) : "";

  return (
    <div className="gh-cd" ref={split.ref}>
      <div className="gh-cd-top" style={{ height: `${split.pct}%` }}>
        <div className="gh-cd-head">
          <div className="gh-cd-subj">{commit.subject}</div>
          <div className="muted gh-cd-meta">
            {commit.author} · {commit.date} ({commit.rel}) ·{" "}
            <button
              className="gh-copy"
              title="Copier le hash complet"
              onClick={() => {
                void navigator.clipboard.writeText(commit.hash).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                });
              }}
            >
              <code>{commit.short}</code> {copied ? "✓ copié" : "⧉"}
            </button>
            {commit.parents.length > 1 && <span> · fusion (comparée au 1er parent)</span>}
          </div>
        </div>
        <div className="gh-cd-files">
          {files === null ? (
            <div className="muted">
              <span className="spinner spinner-xs" /> Lecture du commit…
            </div>
          ) : files.length === 0 ? (
            <div className="muted">Aucun fichier modifié.</div>
          ) : (
            files.map((f) => (
              <button
                key={f.path}
                className={"gh-cd-file" + (open?.path === f.path ? " sel" : "")}
                onClick={() => setOpen(f)}
                title={STATUS_LABEL[f.status] ?? f.status}
              >
                <span className={"gc-status gc-status-" + f.status}>{f.status}</span>
                {f.orig && <span className="muted">{f.orig} → </span>}
                <span>{f.path}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="splitter splitter-y" onMouseDown={split.onMouseDown} title="Glisser pour redimensionner" />

      <div className="gh-cd-diff">
        {!open ? (
          <div className="muted gh-placeholder">Sélectionnez un fichier.</div>
        ) : verError ? (
          <div className="banner-error">{verError}</div>
        ) : !versions ? (
          <div className="muted gh-placeholder">
            <span className="spinner spinner-xs" /> Chargement des versions…
          </div>
        ) : (
          <DiffView
            key={commit.hash + ":" + open.path}
            file={open.path}
            orig={open.orig}
            versions={versions}
            busy={false}
            embedded
            leftLabel={parentShort ? `Avant · ${parentShort}` : "Avant (aucun parent)"}
            rightLabel={`Après · ${commit.short}`}
          />
        )}
      </div>
    </div>
  );
}
