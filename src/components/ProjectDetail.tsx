import { useState } from "react";
import { buildRepoLinks, repoActions } from "../repo";
import { canHavePort, detectedPort, hasServiceUrl, isDefaultServiceUrl, parsePort, serviceUrlFor } from "../serviceUrl";
import type { Config, DbConnection, GitInfo, Project, ProjectKind, ServiceUrl } from "../types";
import { IconBubble, IconButton, Segmented, SettingRow, SettingsGroup, SwitchRow } from "./SettingsUI";

const KINDS: ProjectKind[] = ["service", "front", "package"];
const KIND_LABEL: Record<ProjectKind, string> = {
  service: "Service",
  front: "Front",
  package: "Package",
  fullstack: "Full-stack",
};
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
  project: Project;
  config: Config;
  git?: GitInfo;
  dbConn?: DbConnection;
  dbDisabled: boolean;
  running: boolean;
  busy?: string;
  /** Libellé du bouton retour (ex. « Réglages » si la fiche a été ouverte depuis là). */
  backLabel?: string;
  onBack: () => void;
  onChangeType: (p: Project, kind: ProjectKind) => void;
  /** null = revient à la commande par défaut. */
  onSaveCommand: (p: Project, cmd: string | null) => void;
  /** null = revient à la détection auto de l'URL. */
  onSaveRepo: (p: Project, url: string | null) => void;
  /** null = URL locale par défaut (http, sans chemin). */
  onSaveServiceUrl: (p: Project, v: ServiceUrl | null) => void;
  onStart: (p: Project) => void;
  onStop: (p: Project) => void;
  onEditEnv: (p: Project) => void;
  onOpenUrl: (url: string) => void;
  onDbConfigure: (p: Project) => void;
  onDbOpenTables: (p: Project) => void;
  onDbRetest: (p: Project) => void;
  onToggleDbDisabled: (p: Project, disabled: boolean) => void;
  /** Clés d'actions du menu dépôt masquées pour ce projet. */
  hiddenRepoActions?: string[];
  onToggleRepoAction: (p: Project, key: string, hidden: boolean) => void;
  /** Retire le projet (source unique) ou l'ignore (sous-dossier d'un dossier parent). */
  removal?: { label: string; desc: string; run: () => void };
}

/**
 * Fiche plein écran regroupant tous les paramètres d'un projet, au style des
 * Réglages : type, démarrage, URL locale, dépôt git, base de données, .env.
 * Montée avec `key={project.id}` : les brouillons se réinitialisent à chaque projet.
 */
export function ProjectDetail({
  project,
  config,
  git,
  dbConn,
  dbDisabled,
  running,
  busy,
  backLabel = "Retour",
  onBack,
  onChangeType,
  onSaveCommand,
  onSaveRepo,
  onSaveServiceUrl,
  onStart,
  onStop,
  onEditEnv,
  onOpenUrl,
  onDbConfigure,
  onDbOpenTables,
  onDbRetest,
  onToggleDbDisabled,
  hiddenRepoActions,
  onToggleRepoAction,
  removal,
}: Props) {
  // Sous-projet d'un fullstack (id "fullstack:<projet>:back|front|common") : son
  // type vient de sa place dans le projet, pas d'une source — le reclasser
  // n'aurait aucun effet sur le scan et casserait son id (donc ses réglages).
  const isFullstackChild = project.id.startsWith("fullstack:");
  const cmdOverride = config.command_overrides?.[project.id] ?? "";
  const repoOverride = config.project_links?.[project.id] ?? "";
  const urlCfg: ServiceUrl = config.service_urls?.[project.id] ?? {};
  const [cmdDraft, setCmdDraft] = useState(cmdOverride);
  const [repoDraft, setRepoDraft] = useState(repoOverride);
  const [pathDraft, setPathDraft] = useState(urlCfg.path ?? "");
  const [portDraft, setPortDraft] = useState(urlCfg.port != null ? String(urlCfg.port) : "");
  const detected = detectedPort(project);

  const effectiveUrl = repoOverride || git?.repo_url || "";
  const repoLinks = effectiveUrl ? buildRepoLinks(effectiveUrl, git?.branch) : null;
  const hidden = hiddenRepoActions ?? [];
  const canStart = project.kind !== "package";
  const localUrl = hasServiceUrl(project) ? serviceUrlFor(project, { ...urlCfg, path: pathDraft }) ?? "" : "";

  const saveUrl = (v: ServiceUrl) => onSaveServiceUrl(project, isDefaultServiceUrl(v) ? null : v);
  // Port vide = retour au port détecté ; saisie invalide = on revient à la valeur enregistrée.
  const commitPort = () => {
    const port = parsePort(portDraft);
    if (portDraft && port == null) return setPortDraft(urlCfg.port != null ? String(urlCfg.port) : "");
    if (port !== urlCfg.port) saveUrl({ ...urlCfg, path: pathDraft, port });
  };
  const status = busy ? "busy" : running ? "run" : "stop";

  return (
    <div className="pdpage">
      <header className="prefs-header pdpage-header">
        <button className="btn btn-ghost btn-sm pdpage-back" onClick={onBack} title="Retour (Échap)">
          ← {backLabel}
        </button>
        <IconBubble icon={KIND_ICON[project.kind]} color={KIND_COLOR[project.kind]} size="lg" />
        <div className="pdpage-title">
          <h2>
            {project.name}
            <span className={"pdpage-status " + status}>
              <span className={"dot dot-" + status} />
              {busy ? busy : running ? "En cours" : "Arrêté"}
            </span>
          </h2>
          <p title={project.path}>{project.path}</p>
        </div>
        {canStart &&
          (running ? (
            <button className="btn btn-stop" onClick={() => onStop(project)}>
              ■ Arrêter
            </button>
          ) : (
            <button
              className="btn btn-start"
              disabled={!project.start_command || !!busy}
              onClick={() => onStart(project)}
            >
              ▶ Démarrer
            </button>
          ))}
      </header>

      <div className="prefs-body">
        <SettingsGroup title="Type">
          {isFullstackChild ? (
            <SettingRow
              title={KIND_LABEL[project.kind]}
              desc="Partie d'un projet full-stack : son type découle de sa place dans le projet. Les dossiers back / front se règlent sur la source (Réglages → Projets)."
            />
          ) : (
            <SettingRow
              stacked
              desc="Reclasse le projet (met à jour sa source). Les réglages liés (commande, lien, base de données) sont conservés."
            >
              <Segmented
                value={project.kind}
                options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
                onChange={(k) => onChangeType(project, k)}
              />
            </SettingRow>
          )}
        </SettingsGroup>

        <SettingsGroup title="Démarrage">
          {!canStart ? (
            <SettingRow desc="Les packages sont des librairies : pas de démarrage." />
          ) : (
            <>
              <SettingRow
                stacked
                title="Commande de démarrage"
                desc={
                  <>
                    Vide : commande par défaut (<code>{config.start_command || "non définie"}</code>).
                  </>
                }
              >
                <input
                  className="plist-mono-input"
                  value={cmdDraft}
                  spellCheck={false}
                  onChange={(e) => setCmdDraft(e.target.value)}
                  placeholder={config.start_command || "npm run start"}
                  onBlur={() => onSaveCommand(project, cmdDraft.trim() || null)}
                  onKeyDown={(e) => {
                    // Entrée = enregistrer tout de suite.
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                />
              </SettingRow>
              <SettingRow title="Détecté" desc={project.scripts.length > 0 ? `Scripts : ${project.scripts.join(", ")}` : undefined}>
                <div className="pdpage-chips">
                  {detected != null && <span className="chip">Port {detected}</span>}
                  {project.has_startup && <span className="chip">startup.sh</span>}
                  {project.has_package_json && <span className="chip">package.json</span>}
                  {detected == null && !project.has_startup && !project.has_package_json && (
                    <span className="muted">rien</span>
                  )}
                </div>
              </SettingRow>
            </>
          )}
        </SettingsGroup>

        {canHavePort(project) && (
          <SettingsGroup title="Port" desc="Utilisé pour l'état du port, « Libérer », l'URL locale et {{baseUrl}} du client API.">
            <SettingRow
              stacked
              title="Port du projet"
              desc={
                detected != null
                  ? `Détecté : ${detected}. Un port saisi ici le remplace ; vide = détection automatique.`
                  : "Aucun port détecté : saisissez-le ici."
              }
            >
              <input
                value={portDraft}
                placeholder={detected != null ? String(detected) : "ex. 3000"}
                inputMode="numeric"
                maxLength={5}
                spellCheck={false}
                onChange={(e) => setPortDraft(e.target.value.replace(/\D/g, ""))}
                onBlur={commitPort}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
            </SettingRow>
          </SettingsGroup>
        )}

        {hasServiceUrl(project) && (
          <SettingsGroup title="URL locale" desc="Ouverte par un clic sur le port du projet dans le tableau de bord.">
            <SettingRow title="Protocole">
              <Segmented
                value={urlCfg.https ? "https" : "http"}
                options={[
                  { value: "http", label: "http" },
                  { value: "https", label: "https" },
                ]}
                onChange={(s) => saveUrl({ ...urlCfg, path: pathDraft, https: s === "https" })}
              />
            </SettingRow>
            <SettingRow stacked title={`Chemin après localhost:${project.port}`}>
              <input
                value={pathDraft}
                placeholder="/"
                spellCheck={false}
                onChange={(e) => setPathDraft(e.target.value)}
                onBlur={() => saveUrl({ ...urlCfg, path: pathDraft })}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
            </SettingRow>
            <SettingRow title={<span className="plist-mono">{localUrl}</span>}>
              <IconButton icon="external" title="Ouvrir dans le navigateur" onClick={() => onOpenUrl(localUrl)} />
            </SettingRow>
          </SettingsGroup>
        )}

        <SettingsGroup title="Dépôt git">
          <SettingRow title="Branche">
            <span className="pdpage-value">{git?.branch ?? "—"}</span>
          </SettingRow>
          <SettingRow
            stacked
            title="Lien du dépôt"
            desc={
              git?.repo_url ? (
                <>
                  Détecté : <span className="plist-mono">{git.repo_url}</span>. Un lien saisi ici le remplace.
                </>
              ) : (
                "Aucun dépôt distant détecté : saisissez son lien pour activer les raccourcis web."
              )
            }
          >
            <input
              value={repoDraft}
              spellCheck={false}
              onChange={(e) => setRepoDraft(e.target.value)}
              placeholder={git?.repo_url || "https://gitlab.com/groupe/projet"}
              onBlur={() => onSaveRepo(project, repoDraft.trim() || null)}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </SettingRow>
          {repoLinks && (
            <SettingRow stacked title="Ouvrir sur le web">
              <div className="pdpage-links">
                {repoActions(repoLinks)
                  .filter((a) => a.url && !hidden.includes(a.key))
                  .map((a) => (
                    <button key={a.key} className="btn btn-sm" onClick={() => onOpenUrl(a.url!)}>
                      {a.label} ↗
                    </button>
                  ))}
              </div>
            </SettingRow>
          )}
        </SettingsGroup>

        {repoLinks && (
          <SettingsGroup title="Menu dépôt" desc="Liens proposés dans le menu dépôt du projet, sur le tableau de bord.">
            {repoActions(repoLinks)
              .filter((a) => a.url && a.key !== "home")
              .map((a) => (
                <SwitchRow
                  key={a.key}
                  title={a.label}
                  checked={!hidden.includes(a.key)}
                  onChange={(v) => onToggleRepoAction(project, a.key, !v)}
                />
              ))}
          </SettingsGroup>
        )}

        {project.kind === "service" && (
          <SettingsGroup title="Base de données">
            <SwitchRow
              title="Ce service a une base de données"
              desc="Désactivé : le bouton base de données est masqué dans la liste des projets."
              checked={!dbDisabled}
              onChange={(v) => onToggleDbDisabled(project, !v)}
            />
            {!dbDisabled &&
              (!project.has_env ? (
                <SettingRow
                  desc={
                    <>
                      Aucun <code>.env</code> à la racine : la connexion lit ses identifiants dans un .env.
                    </>
                  }
                />
              ) : (
                <SettingRow
                  title={
                    <>
                      Connexion
                      <span className={"chip" + (dbConn?.verified ? " chip-db-ok" : "")}>
                        {dbConn ? (dbConn.verified ? "Connectée" : "Non vérifiée") : "Non configurée"}
                      </span>
                    </>
                  }
                >
                  <div className="pdpage-links">
                    <button className="btn btn-sm" onClick={() => onDbConfigure(project)}>
                      Configurer
                    </button>
                    {dbConn && (
                      <button className="btn btn-sm" onClick={() => onDbRetest(project)}>
                        Re-tester
                      </button>
                    )}
                    {dbConn?.verified && (
                      <button className="btn btn-sm btn-primary" onClick={() => onDbOpenTables(project)}>
                        Ouvrir les tables
                      </button>
                    )}
                  </div>
                </SettingRow>
              ))}
          </SettingsGroup>
        )}

        <SettingsGroup title="Fichier .env">
          <SettingRow
            title={project.has_env ? ".env à la racine du projet" : "Aucun .env"}
            desc={project.has_env ? undefined : "Aucun fichier .env à la racine du projet."}
          >
            {project.has_env && (
              <button className="btn btn-sm" onClick={() => onEditEnv(project)}>
                Éditer
              </button>
            )}
          </SettingRow>
        </SettingsGroup>

        {removal && (
          <SettingsGroup title="Retrait">
            <SettingRow title={removal.label} desc={removal.desc}>
              <button className="btn btn-sm menu-danger pdpage-danger" onClick={removal.run}>
                {removal.label}
              </button>
            </SettingRow>
          </SettingsGroup>
        )}
      </div>
    </div>
  );
}
