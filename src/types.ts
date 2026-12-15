export type ProjectKind = "service" | "package" | "front" | "fullstack";

/**
 * Une *source* déclarée par l'utilisateur : d'où viennent les projets.
 * - `mode: "single"` → le dossier `path` est lui-même un projet, de type `type`.
 * - `mode: "parent"` → chaque sous-dossier de `path` devient un projet ; son type
 *   est `overrides[nomSousDossier]` s'il existe (`"ignored"` = exclu), sinon
 *   `defaultType`. Rescannée dynamiquement : un nouveau sous-dossier apparaît seul.
 */
export interface ProjectSource {
  /** Identifiant stable de la source (attribué à la création). */
  id: string;
  /** Dossier choisi par l'utilisateur. */
  path: string;
  mode: "single" | "parent";
  /** Nom d'affichage optionnel (défaut = nom du dossier). */
  label?: string;
  /** (single) Type du projet. */
  type?: ProjectKind;
  /** (parent) Type appliqué aux sous-dossiers sans exception. */
  defaultType?: ProjectKind;
  /** (parent) Type précis, ou exclusion, par nom de sous-dossier. */
  overrides?: Record<string, ProjectKind | "ignored">;
  /**
   * (single, type "fullstack") Nom du sous-dossier back, s'il ne suit pas la
   * convention auto-détectée (back/backend/api…). Vide = auto-détection.
   */
  backDir?: string;
  /** (single, type "fullstack") Nom du sous-dossier front, sinon auto-détecté. */
  frontDir?: string;
}

export interface Project {
  id: string;
  name: string;
  kind: ProjectKind;
  path: string;
  start_command: string | null;
  has_startup: boolean;
  has_package_json: boolean;
  has_env: boolean;
  /** Port effectif : celui réglé à la main, sinon celui détecté. */
  port: number | null;
  /** Port trouvé par le scan (posé par l'interface, voir serviceUrl.withPort). */
  detected_port?: number | null;
  /** Noms des scripts du package.json (ex. ["start", "build", "test"]). */
  scripts: string[];
  /**
   * (fullstack) Sous-projets regroupés sous ce projet : commun (package racine,
   * optionnel), back (service) et front. Chacun est un `Project` normal avec son
   * propre id/chemin/scripts. Absent (undefined) pour les projets classiques.
   */
  children?: Project[];
}

export interface GitInfo {
  branch: string;
  changes: number;
  dirty: boolean;
  /** URL web du dépôt (remote origin ou package.json), vide si introuvable. */
  repo_url: string;
  /** Chemins modifiés (relatifs à la racine du dépôt), non-suivis compris. */
  files?: string[];
  /** Branche distante suivie ("origin/main"), "" s'il n'y en a pas. */
  upstream?: string;
  /** Commits locaux non poussés / distants non récupérés (depuis le dernier fetch). */
  ahead?: number;
  behind?: number;
}

/** Un commit (liste des commits à pousser / à récupérer). */
export interface CommitInfo {
  hash: string;
  subject: string;
  author: string;
  /** Date relative. */
  date: string;
}

/** Commit de l'historique (git log). */
export interface LogCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** Date absolue (jj/mm/aaaa hh:mm) et relative. */
  date: string;
  rel: string;
  /** Branches / tags pointant sur ce commit. */
  refs: string[];
  parents: string[];
}

/** Commits non poussés et commits distants à récupérer. */
export interface Outgoing {
  upstream: string;
  ahead: CommitInfo[];
  behind: CommitInfo[];
}

/** Version HEAD et version de travail d'un fichier modifié (null = absente). */
export interface FileVersions {
  head: string | null;
  work: string | null;
  binary: boolean;
  crlf: boolean;
  /** Image : chaque version en data-URL pour l'aperçu avant / après. */
  head_image?: string | null;
  work_image?: string | null;
  /** Poids en octets de chaque version (null = absente). */
  head_size?: number | null;
  work_size?: number | null;
}

/** Changelist (façon JetBrains) d'un projet. */
export interface Changelist {
  id: string;
  name: string;
  /** Liste « à ne jamais committer » : hors compteur de la carte et de « Tout ajouter ». */
  excluded?: boolean;
  /** Section repliée sur la page git (état mémorisé). */
  collapsed?: boolean;
}

/** Changelists d'un projet et affectation des fichiers (chemin → id de liste). */
export interface ProjectChangelists {
  lists: Changelist[];
  files: Record<string, string>;
}

export interface BranchInfo {
  name: string;
  /** true = branche présente uniquement sur le remote (branche « stale »). */
  remote: boolean;
}

/** Un fichier modifié dans le dépôt (sortie de `git status`). */
export interface GitChange {
  /** Chemin relatif à la racine du dépôt (chemin cible d'un renommage). */
  path: string;
  /** Ancien chemin en cas de renommage/copie (null sinon). */
  orig: string | null;
  /** Code de statut à afficher : "M" | "A" | "D" | "R" | "?" (non suivi). */
  status: string;
  /** true = présent dans l'index git (sera pris par le prochain commit). */
  staged: boolean;
  /** true = fichier non suivi par git (nouveau). */
  untracked: boolean;
  /** true = partiellement indexé (modifié après l'ajout à l'index) : le fichier
   *  a deux entrées, indexée (HEAD ↔ index) et non indexée (index ↔ travail). */
  partial: boolean;
}

/** Branches distantes (refs/remotes) et upstream de la branche courante. */
export interface RemoteBranches {
  branches: { remote: string; name: string }[];
  /** Upstream de la branche courante ("origin/main"), "" s'il n'y en a pas. */
  upstream: string;
  /** Erreur du git fetch (réseau…), "" si OK. */
  fetch_error: string;
}

/** Fichier en conflit (entrées `git ls-files -u`, stages 1/2/3). */
export interface ConflictFile {
  /** Chemin relatif à la racine du dépôt. */
  path: string;
  /** Version ancêtre commune présente (stage 1). */
  base: boolean;
  /** Version « ours » présente (stage 2 : HEAD). */
  ours: boolean;
  /** Version « theirs » présente (stage 3 : ce qui est fusionné). */
  theirs: boolean;
}

/** Opération git en cours (merge, rebase…) et ses fichiers en conflit. */
export interface MergeState {
  /** "merge" | "rebase" | "cherry-pick" | "revert" | "stash" (modifs locales réappliquées en conflit) | "" (aucune). */
  operation: string;
  ours_label: string;
  theirs_label: string;
  /** Rebase : rang du commit en cours de rejeu / nombre total (0 sinon). */
  step: number;
  total: number;
  /** Commit en cours d'application ("abc1234 sujet"), "" pour un merge. */
  commit: string;
  conflicts: ConflictFile[];
}

/** Les trois versions d'un fichier en conflit (null = absente/supprimée). */
export interface ConflictVersions {
  base: string | null;
  ours: string | null;
  theirs: string | null;
  /** Contenu non textuel : seule l'acceptation d'un côté entier est possible. */
  binary: boolean;
  /** Fins de ligne CRLF à restituer à l'écriture. */
  crlf: boolean;
}

export type LogStream = "out" | "err" | "sys";

export interface LogLine {
  target: string;
  line: string;
  stream: LogStream;
  ts: number;
  /** Clé de rendu stable, attribuée côté frontend à la réception. */
  key?: number;
}

export interface StatusEvent {
  id: string;
  running: boolean;
  code: number | null;
}

/** Une action = une commande unitaire jouée dans un projet. */
export interface ActionDef {
  id: string;
  label: string;
  /** Commande bash. `{branch}` est remplacé à l'exécution. */
  command: string;
  needsBranch?: boolean;
  danger?: boolean;
  /** "bash" (défaut), démarrage/arrêt, tests, ou opérations sur les packages. */
  kind?: "bash" | "link" | "restore" | "start" | "stop" | "restart" | "test";
  /** Couleur d'affichage du libellé (dérivée de config.action_colors à l'exécution). */
  color?: string;
  /** true = action réservée aux séquences : masquée du menu Actions des projets. */
  hidden?: boolean;
}

export interface TestResult {
  passed: number;
  failed: number;
  total: number;
  exit_code: number;
}

export type JobStatus = "pending" | "running" | "done" | "failed" | "cancelled";
/** Issue finale d'une tâche (renvoyée à l'appelant une fois terminée). */
export type JobOutcome = "done" | "failed" | "cancelled";

export interface JobStep {
  id: string;
  label: string;
  status: JobStatus;
  /** Horodatages (ms) du passage à « en cours » et de la fin, pour la durée. */
  startedAt?: number;
  endedAt?: number;
}

/** Une tâche de la file d'exécution (action seule ou séquence). */
export interface QJob {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  steps: JobStep[];
  status: JobStatus;
  cancellable: boolean;
  /** Horodatages (ms) du démarrage et de la fin de la tâche, pour la durée. */
  startedAt?: number;
  endedAt?: number;
}

/** Une séquence = un enchaînement ordonné d'étapes. */
export interface Sequence {
  id: string;
  name: string;
  /**
   * Étapes ordonnées : id d'action, ou référence à une autre séquence préfixée
   * par "seq:" (séquences générales). Voir `src/sequences.ts`.
   */
  actionIds: string[];
  /** true = séquence générale, jouable sur plusieurs services à la fois. */
  global?: boolean;
  /** Projets cibles (séquences générales), choisis à la création. */
  targets?: string[];
  /** Couleur d'affichage du nom (menu + réglages). */
  color?: string;
}

export type DbDriver = "mariadb" | "postgres";

/**
 * Connexion BDD d'un service : uniquement les *noms de clés* du .env pour
 * chaque champ (aucun identifiant stocké). À la réouverture, on relit le .env
 * pour résoudre les valeurs et se reconnecter.
 */
export interface DbConnection {
  driver: DbDriver;
  hostKey: string;
  portKey: string;
  userKey: string;
  passwordKey: string;
  databaseKey: string;
  /**
   * true = la dernière tentative de connexion (au dernier enregistrement de ce
   * mapping) a réussi. Sert à colorer le bouton BDD. Repart à false dès que le
   * mapping est ré-enregistré sans succès.
   */
  verified?: boolean;
}

/** Éditeur adapté à une colonne pour la modification en place. */
export type DbEditor = "text" | "number" | "bool" | "enum" | "date" | "time" | "datetime";

/** Référence de clé étrangère : table + colonne cibles. */
export interface DbFkRef {
  table: string;
  column: string;
}

/** Une ligne à modifier : `row` (valeurs actuelles, pour la clé primaire) +
 *  `sets` = colonnes à changer (valeur `null` = NULL SQL). */
export interface DbRowUpdate {
  row: (string | null)[];
  sets: { column: string; value: string | null }[];
}

/** Métadonnées réelles d'une colonne de résultat SQL (lues côté serveur). */
export interface DbSqlColumn {
  name: string;
  /** Type complet : « character varying(255) », « int(11) unsigned »… */
  full_type: string;
  /** Type de base : « varchar », « int4 »… (vide si inconnu). */
  base_type: string;
  editor: DbEditor | "";
  enum_values: string[];
  /** NULL autorisé (null = inconnu : colonne calculée). */
  nullable: boolean | null;
  primary_key: boolean;
  /** Table d'origine (null = expression, agrégat…). */
  table: string | null;
  /** Nom réel de la colonne dans sa table (sans alias). */
  origin: string | null;
}

/** Résultat d'une instruction de l'interpréteur SQL brut. */
export interface DbSqlResult {
  /** Texte de l'instruction (vide sous MariaDB : découpée par le serveur). */
  statement: string;
  columns: DbSqlColumn[];
  rows: (string | null)[][];
  /** true = l'instruction renvoie des lignes (SELECT, SHOW, RETURNING…). */
  has_rows: boolean;
  affected: number;
  /** Plus de lignes que la limite d'affichage : la suite est ignorée. */
  truncated: boolean;
  /** Clé primaire complète de chaque table d'origine des colonnes. */
  tables: { table: string; pk: string[] }[];
  /** Erreur de cette instruction (l'exécution s'est arrêtée là). */
  error: string | null;
}

/** Contenu d'un aperçu de table : colonnes + types SQL + lignes (nullables). */
export interface DbTableData {
  columns: string[];
  /** Type SQL de chaque colonne, aligné sur `columns` (ex. "int4", "varchar"). */
  types: string[];
  /** Éditeur adapté par colonne, aligné sur `columns`. */
  editors: DbEditor[];
  /** Valeurs possibles par colonne enum (vide sinon), aligné sur `columns`. */
  enums: string[][];
  /** Colonne obligatoire à l'insertion (NOT NULL sans défaut/auto), aligné. */
  required: boolean[];
  /** Clé étrangère par colonne (null sinon), aligné sur `columns`. */
  fks: (DbFkRef | null)[];
  rows: (string | null)[][];
}

/** Cible d'une clé étrangère, avec ses règles de propagation. */
export interface DbSchemaFk {
  table: string;
  column: string;
  on_update: string | null;
  on_delete: string | null;
}

/** Description complète d'une colonne (onglet « Structure »). */
export interface DbSchemaColumn {
  name: string;
  /** Position dans la table (1-based). */
  position: number;
  /** Type SQL complet tel que déclaré : "varchar(255)", "numeric(10,2)". */
  full_type: string;
  /** Type de base sans précision : "varchar", "int4". */
  base_type: string;
  nullable: boolean;
  default: string | null;
  /** Mentions supplémentaires : "auto_increment", "identity", "generated"… */
  extra: string;
  comment: string | null;
  primary_key: boolean;
  /** Couverte par une contrainte / un index d'unicité. */
  unique: boolean;
  /** Apparaît dans au moins un index. */
  indexed: boolean;
  fk: DbSchemaFk | null;
  /** Valeurs possibles d'une colonne enum (vide sinon). */
  enum_values: string[];
  collation: string | null;
}

export interface DbSchemaIndex {
  name: string;
  unique: boolean;
  primary: boolean;
  /** Méthode d'indexation : "BTREE", "HASH", "gin"… */
  kind: string;
  columns: string[];
  /** Définition SQL complète (Postgres uniquement). */
  definition: string | null;
}

export interface DbSchemaConstraint {
  name: string;
  /** "PRIMARY KEY" | "UNIQUE" | "FOREIGN KEY" | "CHECK". */
  kind: string;
  columns: string[];
  /** Cible d'une clé étrangère, au format "table(colonne)". */
  references: string | null;
  on_update: string | null;
  on_delete: string | null;
  /** Expression d'un CHECK, ou définition complète de la contrainte. */
  expression: string | null;
}

/** Structure d'une table : colonnes détaillées, index et contraintes. */
export interface DbTableSchema {
  table: string;
  /** Moteur de stockage (MariaDB/MySQL) ou méthode d'accès (Postgres). */
  engine: string | null;
  collation: string | null;
  comment: string | null;
  /** Nombre de lignes *estimé* par le moteur (statistiques, non exact). */
  est_rows: number | null;
  /** Taille totale (données + index), lisible. */
  size: string | null;
  columns: DbSchemaColumn[];
  indexes: DbSchemaIndex[];
  constraints: DbSchemaConstraint[];
}

/** Une relation entre deux tables : une clé étrangère, colonnes comprises. */
export interface DbRelation {
  constraint: string;
  from_table: string;
  from_columns: string[];
  to_table: string;
  to_columns: string[];
}

/** Une colonne telle qu'affichée dans une boîte du schéma. */
export interface DbGraphColumn {
  name: string;
  /** Type de base : pilote l'icône affichée devant le nom. */
  base_type: string;
  /** Type complet, pour l'infobulle. */
  full_type: string;
  nullable: boolean;
  primary_key: boolean;
  /** true = colonne porteuse d'une clé étrangère. */
  foreign_key: boolean;
}

export interface DbGraphTable {
  name: string;
  columns: DbGraphColumn[];
}

/** Le schéma complet de la base : tables avec leurs colonnes, et relations. */
export interface DbGraphData {
  tables: DbGraphTable[];
  relations: DbRelation[];
}

/**
 * Disposition sauvegardée du schéma des relations : positions des tables (par
 * nom) et points de courbure des jointures (par nom de contrainte). Persistée
 * dans la config, par id de projet.
 */
export interface DbGraphLayout {
  /** Position du coin haut-gauche de chaque table, en unités de graphe. */
  positions: Record<string, [number, number]>;
  /** Points de passage intermédiaires d'une jointure (polyligne). */
  waypoints: Record<string, [number, number][]>;
}

/** Type de contrainte gérable depuis l'onglet « Structure ». */
export type DbConstraintKind = "PRIMARY KEY" | "UNIQUE" | "FOREIGN KEY" | "CHECK";

/**
 * Une modification de structure demandée depuis l'onglet « Structure ».
 * Pour une colonne, `type`, `default` et `comment` décrivent l'état *voulu*.
 */
export type DbSchemaChange =
  | {
      op: "col_add";
      name: string;
      type: string;
      nullable: boolean;
      default: string | null;
      comment: string | null;
    }
  | {
      op: "col_modify";
      /** Nom actuel de la colonne (cible de l'ALTER). */
      name: string;
      new_name: string;
      type: string;
      /** Type actuel : si identique, aucune conversion de type n'est émise. */
      old_type: string;
      nullable: boolean;
      default: string | null;
      comment: string | null;
      /** EXTRA MariaDB/MySQL à préserver (auto_increment, on update…). */
      extra: string;
    }
  | { op: "col_drop"; name: string }
  | { op: "idx_add"; name: string; unique: boolean; columns: string[] }
  | { op: "idx_drop"; name: string }
  | {
      op: "con_add";
      name: string;
      kind: DbConstraintKind;
      columns: string[];
      ref_table: string | null;
      ref_columns: string[];
      on_update: string | null;
      on_delete: string | null;
      /** Expression d'un CHECK. */
      expression: string | null;
    }
  | { op: "con_drop"; name: string; kind: string };

export interface DbAlterResult {
  added: number;
  modified: number;
  dropped: number;
  /** Instructions SQL réellement exécutées. */
  statements: string[];
}

/**
 * Dossier *virtuel* d'organisation : n'existe que dans devLauncher (aucune
 * réalité disque). Regroupe des projets pour l'affichage du tableau de bord.
 */
export interface ProjectFolder {
  /** Identifiant stable (attribué à la création), préfixé "folder-". */
  id: string;
  name: string;
  /** Couleur d'affichage de l'entête (CSS "#rrggbb"), optionnelle. */
  color?: string;
  /** true = dossier replié (ses enfants masqués). */
  collapsed?: boolean;
  /**
   * Clés enfants ordonnées : id de projet, ou `"folder:<id>"` pour un sous-dossier
   * (les dossiers peuvent être imbriqués). Nom historique conservé.
   */
  projectIds: string[];
}

export interface Config {
  /** Sources des projets : projets uniques et/ou dossiers parents typés. */
  sources: ProjectSource[];
  git_bash_path: string;
  /** git.exe utilisé en direct par les fonctions git (vide = non renseigné). */
  git_path?: string;
  /** Changelists git par projet : id de projet → listes et affectations. */
  changelists?: Record<string, ProjectChangelists>;
  /** Commande de démarrage par défaut (ex. "npm run start", "./startup.sh"). */
  start_command: string;
  /** Exceptions par projet : id ("service:nom", "front:…") → commande dédiée. */
  command_overrides: Record<string, string>;
  /** Lien de dépôt personnalisé par projet : id → URL web. Prime sur l'URL détectée. */
  project_links: Record<string, string>;
  /** Actions du menu dépôt masquées par projet : id → clés d'actions masquées. */
  repo_actions_hidden?: Record<string, string[]>;
  sequences: Sequence[];
  custom_actions: ActionDef[];
  /** Couleur d'affichage par action : id d'action → couleur CSS ("#rrggbb"). */
  action_colors: Record<string, string>;
  /** Vrai une fois les actions par défaut semées (évite leur réapparition). */
  actions_seeded: boolean;
  /** Connexions BDD par service : id de projet → mapping des clés .env. */
  db_connections: Record<string, DbConnection>;
  /** Nombre de lignes affichées par défaut dans l'aperçu d'une table. */
  db_row_limit: number;
  /** Services déclarés sans base de données : bouton BDD masqué. */
  db_disabled: Record<string, boolean>;
  /** Disposition sauvegardée du schéma des relations, par id de projet. */
  db_layouts?: Record<string, DbGraphLayout>;
  /** Dossiers virtuels d'organisation du tableau de bord (avec leurs membres). */
  folders?: ProjectFolder[];
  /**
   * Ordre des entrées à la racine du tableau de bord : soit un id de projet
   * « libre » (hors dossier), soit "folder:<id>" pour un dossier. Un projet
   * apparaît à un seul endroit (racine OU membres d'un dossier).
   */
  project_layout?: string[];
  /** Raccourcis clavier personnalisés : id d'action (voir keybindings.ts) → combinaison. */
  keybindings?: Record<string, string>;
  /** Console : retour à la ligne des lignes longues (absent = activé). */
  console_wrap?: boolean;
  /** Console : lignes JSON affichées colorées et indentées (absent = activé). */
  console_json?: boolean;
  /** Branches protégées (motifs, « * » accepté) : commit / push direct à confirmer. Absent = défaut. */
  protected_branches?: string[];
  /** URL ouverte au clic sur le port d'un service / front : id de projet → port + schéma + chemin. */
  service_urls?: Record<string, ServiceUrl>;
}

/** Réglage d'URL locale d'un service : port, https (sinon http) et suite de l'URL ("/api"). */
export interface ServiceUrl {
  /** Port réglé à la main (absent = port détecté). */
  port?: number;
  https?: boolean;
  path?: string;
}

export interface PkgMeta {
  name: string;
  version: string;
}

export interface PortInfo {
  port: number;
  in_use: boolean;
  owned: boolean;
  pids: number[];
}

/** État d'un package dans le package.json d'un service. */
export interface ServiceDep {
  id: string;
  name: string;
  path: string;
  present: boolean;
  value: string | null;
  location: string | null;
  linked: boolean;
}
