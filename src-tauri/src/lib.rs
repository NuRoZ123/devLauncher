use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_LOG_LINES: usize = 5000;

// ---------------------------------------------------------------------------
// Accès natif aux process Windows (snapshot + kill) : quelques millisecondes,
// zéro process spawné — remplace PowerShell (Get-CimInstance) et taskkill.
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod winproc {
    use std::collections::HashMap;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32First, Process32Next, PROCESSENTRY32,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    /// Map PID -> PID parent de tous les process du système.
    pub fn parents() -> HashMap<u32, u32> {
        let mut map = HashMap::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return map;
            }
            let mut e: PROCESSENTRY32 = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32>() as u32;
            if Process32First(snap, &mut e) != 0 {
                loop {
                    map.insert(e.th32ProcessID, e.th32ParentProcessID);
                    if Process32Next(snap, &mut e) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
        }
        map
    }

    /// Termine un process par PID (équivalent `taskkill /F`, en natif).
    pub fn kill(pid: u32) {
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !h.is_null() {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Job Object Windows : le kill fiable.
//
// Le parcours PPID (kill_tree) ne suffit pas : git-bash/MSYS intercale des
// process transitoires quand il lance le wrapper sh `npm`. Une fois morts,
// le PPID des petits-enfants (node npm → cmd → nest --watch → node) pointe
// dans le vide et Windows ne re-parente pas : l'arbre est coupé, le watcher
// survit à l'arrêt et se relance à chaque changement de fichier.
//
// Un Job Object suit l'appartenance au niveau du noyau : tout descendant en
// hérite, même orphelin. TerminateJobObject tue tout le monde d'un coup, et
// le flag kill-on-close achève les survivants à la fermeture du handle —
// y compris si le launcher crashe (l'OS ferme alors tous ses handles).
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod winjob {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(HANDLE);

    // Un HANDLE de job est un objet noyau utilisable depuis n'importe quel
    // thread ; seul Drop le ferme.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// Crée un job « kill on close » et y place le process fraîchement
        /// spawné ; tous ses futurs descendants en hériteront.
        pub fn assign(child: &std::process::Child) -> Option<Job> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) != 0
                    && AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) != 0;
                if !ok {
                    CloseHandle(job);
                    return None;
                }
                Some(Job(job))
            }
        }

        /// Tue immédiatement tous les process encore membres du job.
        pub fn kill(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // kill-on-close : fermer le handle tue les process restants.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(not(windows))]
mod winjob {
    /// Stub hors Windows : l'arrêt repose alors sur kill_tree/kill_port.
    pub struct Job;
    impl Job {
        pub fn assign(_child: &std::process::Child) -> Option<Job> {
            None
        }
        pub fn kill(&self) {}
    }
}

// ---------------------------------------------------------------------------
// État partagé de l'application
// ---------------------------------------------------------------------------

/// Process suivi d'un service : PID du bash + port (pour bien le libérer)
/// + job englobant tout l'arbre (la seule garantie d'arrêt complet).
#[derive(Clone)]
struct Tracked {
    pid: u32,
    port: Option<u16>,
    job: Option<Arc<winjob::Job>>,
}

/// Process d'une action/test en cours, avec son job (pour pouvoir l'annuler
/// proprement, arbre complet compris).
#[derive(Clone)]
struct ActionProc {
    pid: u32,
    job: Option<Arc<winjob::Job>>,
}

#[derive(Default)]
struct AppState {
    /// id de projet -> process suivi
    processes: Mutex<HashMap<String, Tracked>>,
    /// runId -> process d'une action/test en cours (pour pouvoir l'annuler)
    actions: Mutex<HashMap<String, ActionProc>>,
    /// id de projet -> tampon de logs
    logs: Mutex<HashMap<String, Vec<LogLine>>>,
    /// lignes en attente d'émission vers le frontend (vidées toutes les 50 ms
    /// par le thread de flush lancé dans `run`)
    pending: Mutex<Vec<LogLine>>,
}

// ---------------------------------------------------------------------------
// Types sérialisés vers le frontend
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize)]
struct LogLine {
    target: String,
    line: String,
    stream: String, // "out" | "err" | "sys"
    ts: u64,
}

#[derive(Clone, Serialize)]
struct StatusEvent {
    id: String,
    running: bool,
    code: Option<i32>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Config {
    /// Sources des projets (projets uniques et dossiers parents typés). Opaque
    /// côté Rust (round-trip JSON) : interprétée par l'interface, et repassée
    /// typée à `scan_projects`.
    #[serde(default)]
    sources: Vec<serde_json::Value>,
    #[serde(default)]
    git_bash_path: String,
    /// Exécutable git utilisé en direct par les fonctions git internes (bien
    /// plus rapide que via bash). Vide = pas encore renseigné.
    #[serde(default)]
    git_path: String,
    /// Commande de démarrage par défaut (ex. "npm run start", "./startup.sh").
    #[serde(default)]
    start_command: String,
    /// Exceptions par projet : id ("service:nom", "front:…") → commande dédiée.
    #[serde(default)]
    command_overrides: HashMap<String, String>,
    /// Lien de dépôt personnalisé par projet : id → URL web. Prime sur l'URL
    /// détectée automatiquement (remote git / package.json).
    #[serde(default)]
    project_links: HashMap<String, String>,
    /// Actions du menu dépôt masquées par projet : id → clés d'actions masquées.
    #[serde(default)]
    repo_actions_hidden: HashMap<String, Vec<String>>,
    #[serde(default)]
    sequences: Vec<serde_json::Value>,
    #[serde(default)]
    custom_actions: Vec<serde_json::Value>,
    /// Couleur d'affichage par action : id d'action → couleur CSS ("#rrggbb").
    #[serde(default)]
    action_colors: HashMap<String, String>,
    /// Vrai une fois les actions par défaut semées : évite de les réinjecter
    /// (sinon elles réapparaissent après suppression à chaque redémarrage).
    #[serde(default)]
    actions_seeded: bool,
    /// Connexions BDD par service : id de projet → mapping des clés .env
    /// (host/port/user/password/database). Aucun identifiant stocké, juste les
    /// noms de clés .env, pour pouvoir se reconnecter à la réouverture.
    #[serde(default)]
    db_connections: HashMap<String, serde_json::Value>,
    /// Nombre de lignes affichées par défaut dans l'aperçu d'une table.
    #[serde(default)]
    db_row_limit: Option<u32>,
    /// Services déclarés sans base de données : leur bouton BDD est masqué.
    #[serde(default)]
    db_disabled: HashMap<String, bool>,
    /// Disposition sauvegardée du schéma des relations, par id de projet :
    /// positions des tables et points de courbure des jointures. Opaque côté
    /// Rust (round-trip JSON), interprétée par l'interface.
    #[serde(default)]
    db_layouts: HashMap<String, serde_json::Value>,
    /// Dossiers virtuels d'organisation du tableau de bord (avec leurs membres).
    /// Opaque côté Rust (round-trip JSON), interprété par l'interface.
    #[serde(default)]
    folders: Vec<serde_json::Value>,
    /// Ordre des entrées à la racine du tableau de bord : id de projet « libre »
    /// ou "folder:<id>". Opaque côté Rust, interprété par l'interface.
    #[serde(default)]
    project_layout: Vec<String>,
    /// Changelists git par projet (façon JetBrains) : id → listes + affectation
    /// des fichiers. Opaque côté Rust, interprété par l'interface.
    #[serde(default)]
    changelists: HashMap<String, serde_json::Value>,
    /// Raccourcis clavier personnalisés (« macros ») : id d'action → combinaison
    /// ("Ctrl+Maj+S"). Interprétés par l'interface.
    #[serde(default)]
    keybindings: HashMap<String, String>,
    /// Console : retour à la ligne des lignes longues (absent = activé).
    #[serde(default)]
    console_wrap: Option<bool>,
    /// Console : lignes JSON rendues colorées et indentées (absent = activé).
    #[serde(default)]
    console_json: Option<bool>,
    /// Branches protégées (motifs, « * » accepté) : commit / push direct à confirmer.
    #[serde(default)]
    protected_branches: Option<Vec<String>>,
    /// URL ouverte au clic sur le port d'un service / front : id → { https, path }.
    /// Opaque côté Rust, interprétée par l'interface.
    #[serde(default)]
    service_urls: HashMap<String, serde_json::Value>,
}

#[derive(Serialize)]
struct Project {
    id: String,
    name: String,
    kind: String, // "service" | "package" | "front" | "fullstack"
    path: String,
    start_command: Option<String>,
    has_startup: bool,
    has_package_json: bool,
    has_env: bool,
    port: Option<u16>,
    /// Noms des scripts définis dans le package.json (dans l'ordre du fichier).
    scripts: Vec<String>,
    /// (fullstack) Sous-projets regroupés : commun (optionnel), back, front.
    /// Omis du JSON pour les projets classiques (interprété `undefined` côté TS).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<Project>,
}

#[derive(Serialize)]
struct GitInfo {
    branch: String,
    changes: u32,
    dirty: bool,
    /// URL web du dépôt (déduite du remote origin, sinon du package.json). Vide
    /// si introuvable. Sert au bouton « ouvrir le dépôt ».
    repo_url: String,
    /// Chemins modifiés (relatifs à la racine du dépôt) : permettent à la carte
    /// de ne pas compter ceux rangés dans une changelist exclue.
    files: Vec<String>,
    /// Branche distante suivie ("origin/main"), vide s'il n'y en a pas.
    upstream: String,
    /// Commits locaux non poussés / commits distants non récupérés (depuis le
    /// dernier fetch). Sans upstream : commits absents de toute branche distante.
    ahead: u32,
    behind: u32,
}

#[derive(Serialize)]
struct CommitInfo {
    hash: String,
    subject: String,
    author: String,
    /// Date relative (« il y a 2 heures »).
    date: String,
}

#[derive(Serialize)]
struct Outgoing {
    upstream: String,
    /// Commits à pousser (récents d'abord).
    ahead: Vec<CommitInfo>,
    /// Commits distants à récupérer (depuis le dernier fetch).
    behind: Vec<CommitInfo>,
}

#[derive(Serialize)]
struct BranchInfo {
    name: String,
    /// true = branche présente uniquement sur le remote (aucune copie locale),
    /// c.-à-d. une branche « stale » à afficher avec un badge.
    remote: bool,
}

#[derive(Serialize)]
struct GitChange {
    /// Chemin du fichier relatif à la racine du dépôt (chemin cible d'un renommage).
    path: String,
    /// Ancien chemin en cas de renommage/copie (None sinon).
    orig: Option<String>,
    /// Code de statut à afficher : "M" | "A" | "D" | "R" | "?" (non suivi).
    status: String,
    /// true = présent dans l'index git (sera pris par le prochain commit).
    staged: bool,
    /// true = fichier non suivi par git (nouveau).
    untracked: bool,
    /// true = fichier partiellement indexé : modifié à nouveau après son ajout
    /// à l'index. Il apparaît alors deux fois : l'entrée indexée (HEAD ↔ index)
    /// et l'entrée non indexée (index ↔ version de travail, les seuls
    /// changements supplémentaires).
    partial: bool,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Construit une commande lancée via git-bash, dans le dossier `cwd`,
/// sans ouvrir de fenêtre console externe.
fn make_bash(bash: &str, cwd: &str, script: &str) -> Command {
    let mut c = Command::new(bash);
    c.arg("-lc").arg(script).current_dir(cwd);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// Ajoute une ligne au tampon de logs et la met en file d'émission.
/// L'émission est faite par un thread unique (toutes les 50 ms, voir `run`) :
/// la console reste à jour même quand un flux se tait (ce que le batch par
/// lecteur ne garantissait pas), et l'ordre sortie process / messages système
/// est global. La purge se fait par gros blocs pour rester O(1) amorti.
fn push_log(app: &AppHandle, target: &str, line: String, stream: &str) {
    let entry = LogLine {
        target: target.to_string(),
        line,
        stream: stream.to_string(),
        ts: now_ms(),
    };
    let state = app.state::<AppState>();
    {
        let mut logs = state.logs.lock().unwrap();
        let buf = logs.entry(target.to_string()).or_default();
        buf.push(entry.clone());
        if buf.len() > MAX_LOG_LINES + 1024 {
            let excess = buf.len() - MAX_LOG_LINES;
            buf.drain(0..excess);
        }
    }
    state.pending.lock().unwrap().push(entry);
}

/// Filtre les séquences d'échappement ANSI et les retours chariot, en un seul
/// passage sans allocation intermédiaire (les lecteurs traitent chaque ligne :
/// c'est le chemin chaud des gros flux de sortie).
/// `keep_colors` conserve les séquences SGR (`ESC[…m`) pour l'affichage couleur.
fn filter_ansi(input: &str, keep_colors: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut it = input.char_indices().peekable();
    while let Some((start, c)) = it.next() {
        if c == '\u{1b}' {
            match it.peek().map(|&(_, n)| n) {
                // CSI : ESC [ ... <octet final 0x40..=0x7e>
                Some('[') => {
                    it.next();
                    let mut fin: Option<(usize, char)> = None;
                    for (j, cj) in it.by_ref() {
                        if (0x40..=0x7e).contains(&(cj as u32)) {
                            fin = Some((j, cj));
                            break;
                        }
                    }
                    // séquence de couleur (SGR) : conservée si demandé
                    if keep_colors {
                        if let Some((j, 'm')) = fin {
                            out.push_str(&input[start..=j]);
                        }
                    }
                }
                // OSC : ESC ] ... (BEL ou ST) -> supprimé
                Some(']') => {
                    it.next();
                    while let Some((_, cj)) = it.next() {
                        if cj == '\u{07}' {
                            break;
                        }
                        if cj == '\u{1b}' {
                            if let Some(&(_, '\\')) = it.peek() {
                                it.next();
                                break;
                            }
                        }
                    }
                }
                // ESC isolé
                _ => {}
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// Retire toutes les séquences ANSI (pour le parsing des résumés de tests).
fn strip_ansi(input: &str) -> String {
    filter_ansi(input, false)
}

/// Retire les séquences ANSI sauf les couleurs, gardées pour la console.
fn clean_ansi(input: &str) -> String {
    filter_ansi(input, true)
}

/// Lit un flux ligne par ligne et pousse chaque ligne dans les logs.
/// L'émission par lots vers le frontend est assurée par le thread de flush
/// global (voir `run`) : pas de ligne « coincée » quand le flux se tait.
fn spawn_reader<R: Read + Send + 'static>(
    app: AppHandle,
    target: String,
    reader: R,
    stream: &'static str,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let bufr = BufReader::new(reader);
        for line in bufr.lines() {
            match line {
                Ok(l) => push_log(&app, &target, clean_ansi(&l), stream),
                Err(_) => break,
            }
        }
    })
}

/// Comme `spawn_reader` mais accumule aussi la sortie (pour analyser les tests).
fn read_stream_collect<R: Read + Send + 'static>(
    app: AppHandle,
    target: String,
    reader: R,
    stream: &'static str,
    collect: std::sync::Arc<Mutex<String>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let bufr = BufReader::new(reader);
        for line in bufr.lines() {
            let l = match line {
                Ok(l) => l,
                Err(_) => break,
            };
            let s = clean_ansi(&l);
            {
                let mut g = collect.lock().unwrap();
                g.push_str(&s);
                g.push('\n');
            }
            push_log(&app, &target, s, stream);
        }
    })
}

// ---------------------------------------------------------------------------
// Git lancé directement (sans passer par bash)
// ---------------------------------------------------------------------------
// Un `bash -lc` coûte ~1,5 s par appel sur un poste Windows d'entreprise
// (lecture du profil de connexion) contre ~150 ms pour git.exe en direct : les
// commandes git internes (tableau de bord, onglet git, conflits) utilisent donc
// l'exécutable configuré. Les services et les actions de la console, eux,
// restent sur Git Bash.

/// Commande git (sans fenêtre console) dans `cwd`. Pas de terminal : toute
/// invite interactive échouerait au lieu de bloquer (GIT_TERMINAL_PROMPT=0) ;
/// l'authentification HTTPS passe par le gestionnaire d'identifiants de git.
fn make_git(git: &str, cwd: &str, args: &[&str]) -> Command {
    let exe = if git.trim().is_empty() { "git" } else { git.trim() };
    let mut c = Command::new(exe);
    c.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// Sortie brute (stdout, stderr, succès) d'une commande git.
fn git_raw(git: &str, cwd: &str, args: &[&str]) -> Result<(Vec<u8>, String, bool), String> {
    let out = make_git(git, cwd, args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Impossible de lancer git ({}) : {}", git, e))?;
    Ok((
        out.stdout,
        String::from_utf8_lossy(&out.stderr).into_owned(),
        out.status.success(),
    ))
}

/// Sortie standard d'une commande git de lecture (code de retour ignoré, comme
/// un `2>/dev/null` : dépôt vide, ref absente… donnent simplement une sortie vide).
fn git_read(git: &str, cwd: &str, args: &[&str]) -> Result<String, String> {
    let (out, _, _) = git_raw(git, cwd, args)?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Lance une commande git et renvoie stdout + stderr fusionnés. Remonte une
/// `Err` si le code de sortie est non nul (commit sans rien à valider, push
/// rejeté…) afin que l'interface affiche l'erreur.
fn git_run(git: &str, cwd: &str, args: &[&str]) -> Result<String, String> {
    git_run_env(git, cwd, args, &[])
}

fn git_run_env(git: &str, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<String, String> {
    let mut cmd = make_git(git, cwd, args);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Impossible de lancer git ({}) : {}", git, e))?;
    let mut s = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !s.trim().is_empty() {
            s.push('\n');
        }
        s.push_str(&err);
    }
    let s = s.trim().to_string();
    if out.status.success() {
        Ok(s)
    } else if s.is_empty() {
        Err("Échec de la commande git.".to_string())
    } else {
        Err(s)
    }
}

/// Pathspec désignant exactement ce chemin relatif à la racine du dépôt, quel
/// que soit le dossier courant (les chemins de `git status` sont relatifs à la
/// racine) et sans interpréter les caractères génériques (`[`, `*`…).
fn top_spec(file: &str) -> String {
    format!(":(top,literal){}", file)
}

/// Tue le(s) process qui écoute(nt) sur ce port (le node détaché, typiquement),
/// avec leurs descendants. netstat + kill natif : pas de PowerShell (lent).
fn kill_port(port: u16) {
    #[cfg(windows)]
    {
        if let Some(pids) = netstat_listen().get(&port) {
            let uniq: HashSet<u32> = pids.iter().copied().collect();
            for pid in uniq {
                let _ = kill_tree(pid);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = port;
    }
}

/// Tue tous les services suivis ET les actions en cours (appelé à la fermeture
/// de l'application pour ne pas laisser de process node orphelins).
fn kill_all_tracked(app: &AppHandle) {
    let (tracked, actions): (Vec<Tracked>, Vec<ActionProc>) = {
        let state = app.state::<AppState>();
        let t = state.processes.lock().unwrap().drain().map(|(_, v)| v).collect();
        let a = state.actions.lock().unwrap().drain().map(|(_, v)| v).collect();
        (t, a)
    };
    for t in tracked {
        if let Some(job) = &t.job {
            job.kill();
        }
        let _ = kill_tree(t.pid);
        if let Some(port) = t.port {
            kill_port(port);
        }
    }
    for a in actions {
        if let Some(job) = &a.job {
            job.kill();
        }
        let _ = kill_tree(a.pid);
    }
}

/// Tous les PID descendant de `root` (enfants, petits-enfants…).
#[cfg(windows)]
fn descendants_of(root: u32, parents: &HashMap<u32, u32>) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&c, &p) in parents.iter() {
        if c != p {
            children.entry(p).or_default().push(c);
        }
    }
    let mut out = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    let mut stack = vec![root];
    while let Some(p) = stack.pop() {
        if let Some(cs) = children.get(&p) {
            for &c in cs {
                if seen.insert(c) {
                    out.push(c);
                    stack.push(c);
                }
            }
        }
    }
    out
}

/// Tue tout l'arbre de processus (bash + node + workers jest…) en natif.
/// La racine d'abord (pour qu'un superviseur ne relance pas ses enfants),
/// puis chaque descendant explicitement (ceux que `taskkill /T` ratait).
fn kill_tree(pid: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        let parents = winproc::parents();
        let descendants = descendants_of(pid, &parents);
        winproc::kill(pid);
        for p in descendants {
            winproc::kill(p);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Config (persistée dans le dossier de config de l'app)
// ---------------------------------------------------------------------------

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn load_config(app: AppHandle) -> Result<Option<Config>, String> {
    let p = config_path(&app)?;
    if !p.exists() {
        return Ok(None);
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let c: Config = serde_json::from_str(&s).map_err(|e| e.to_string())?;
    Ok(Some(c))
}

/// Ouvre une URL dans le navigateur par défaut (Windows).
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    // On n'ouvre que des URL http(s) (garde-fou : évite d'exécuter autre chose).
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL invalide".into());
    }
    // ShellExecuteW direct : le navigateur par défaut s'ouvre sans passer par
    // cmd.exe (plus de console qui clignote, démarrage plus rapide). Lancé sur
    // un thread : l'appel peut prendre un instant sans figer l'interface.
    #[cfg(windows)]
    std::thread::spawn(move || {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let (verb, target) = (wide("open"), wide(&url));
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            );
        }
    });
    #[cfg(not(windows))]
    std::process::Command::new("xdg-open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Télécharge un fichier (installeur de mise à jour) dans le dossier
/// Téléchargements de l'utilisateur, sans passer par le navigateur.
/// Renvoie le chemin complet du fichier écrit.
#[tauri::command]
async fn download_file(app: AppHandle, url: String, filename: String) -> Result<String, String> {
    // Garde-fous : uniquement du HTTPS, et un nom de fichier sans chemin.
    if !url.starts_with("https://") {
        return Err("URL invalide (HTTPS requis)".into());
    }
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        return Err("Nom de fichier invalide".into());
    }
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("Dossier Téléchargements introuvable : {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let dest = dir.join(&filename);
        let resp = ureq::get(&url)
            .set("User-Agent", "DevLauncher")
            .call()
            .map_err(|e| format!("Téléchargement échoué : {e}"))?;
        let mut reader = resp.into_reader();
        // Écriture dans un fichier temporaire puis renommage : pas de fichier
        // partiel exploitable si le téléchargement est interrompu.
        let tmp = dir.join(format!("{filename}.part"));
        let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        std::io::copy(&mut reader, &mut out).map_err(|e| format!("Écriture échouée : {e}"))?;
        drop(out);
        let _ = std::fs::remove_file(&dest);
        std::fs::rename(&tmp, &dest).map_err(|e| format!("Renommage échoué : {e}"))?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ouvre l'explorateur sur un fichier (le sélectionne dans son dossier).
#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("Fichier introuvable".into());
    }
    std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn save_config(app: AppHandle, config: Config) -> Result<(), String> {
    let p = config_path(&app)?;
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&p, json).map_err(|e| e.to_string())?;
    Ok(())
}

/// Statistiques d'usage (temps, compteurs, badges) : fichier séparé de la
/// config, écrit souvent et au format libre (géré côté front).
fn stats_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_path(app)?.with_file_name("stats.json"))
}

#[tauri::command]
fn load_stats(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    let p = stats_path(&app)?;
    if !p.exists() {
        return Ok(None);
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    Ok(serde_json::from_str(&s).ok())
}

#[tauri::command]
fn save_stats(app: AppHandle, stats: serde_json::Value) -> Result<(), String> {
    let p = stats_path(&app)?;
    let json = serde_json::to_string(&stats).map_err(|e| e.to_string())?;
    // Écriture via fichier temporaire : pas de fichier tronqué si l'app est tuée.
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Client HTTP (façon Postman) : collections / environnements / historique dans
// http.json (format libre géré côté front), envoi des requêtes depuis Rust
// (pas de CORS, accès direct à localhost).
// ---------------------------------------------------------------------------

fn http_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_path(app)?.with_file_name("http.json"))
}

#[tauri::command]
fn load_http_store(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    let p = http_store_path(&app)?;
    if !p.exists() {
        return Ok(None);
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    serde_json::from_str(&s).map(Some).map_err(|e| format!("http.json illisible : {e}"))
}

#[tauri::command]
fn save_http_store(app: AppHandle, store: serde_json::Value) -> Result<(), String> {
    let p = http_store_path(&app)?;
    let json = serde_json::to_string_pretty(&store).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

/// Lit un fichier texte choisi par l'utilisateur (import Postman / cURL).
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("Lecture impossible : {e}"))
}

#[derive(Deserialize)]
struct HttpPart {
    name: String,
    value: String,
    /// true : `value` est le chemin d'un fichier à envoyer.
    #[serde(default)]
    file: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum HttpBody {
    None,
    Raw { content: String },
    Form { fields: Vec<(String, String)> },
    Multipart { parts: Vec<HttpPart> },
}

#[derive(Deserialize)]
struct HttpRequest {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: HttpBody,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
struct HttpResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    body: String,
    /// Corps non textuel : `body` est vide.
    binary: bool,
    /// Corps tronqué à HTTP_MAX_BODY.
    truncated: bool,
    size: usize,
    time_ms: u64,
}

const HTTP_MAX_BODY: u64 = 20 * 1024 * 1024;

/// Encodage application/x-www-form-urlencoded.
fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn multipart_body(parts: &[HttpPart]) -> Result<(String, Vec<u8>), String> {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let boundary = format!("----DevLauncherBoundary{nanos:x}");
    let esc = |s: &str| s.replace('"', "%22").replace('\r', "%0D").replace('\n', "%0A");
    let mut out: Vec<u8> = Vec::new();
    for p in parts {
        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        if p.file {
            let bytes = std::fs::read(&p.value)
                .map_err(|e| format!("Fichier « {} » illisible : {e}", p.value))?;
            let fname = Path::new(&p.value)
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".into());
            out.extend_from_slice(
                format!(
                    "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",
                    esc(&p.name),
                    esc(&fname)
                )
                .as_bytes(),
            );
            out.extend_from_slice(&bytes);
        } else {
            out.extend_from_slice(
                format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", esc(&p.name)).as_bytes(),
            );
            out.extend_from_slice(p.value.as_bytes());
        }
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok((format!("multipart/form-data; boundary={boundary}"), out))
}

#[tauri::command]
async fn http_send(req: HttpRequest) -> Result<HttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || http_send_blocking(req))
        .await
        .map_err(|e| e.to_string())?
}

fn http_send_blocking(req: HttpRequest) -> Result<HttpResponse, String> {
    let url = req.url.trim();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("L'URL doit commencer par http:// ou https://".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_millis(req.timeout_ms.unwrap_or(60_000).max(1000)))
        .user_agent("DevLauncher")
        .build();
    let method = req.method.trim().to_uppercase();
    let mut r = agent.request(&method, url);
    let has_ct = req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type"));
    for (k, v) in &req.headers {
        if !k.trim().is_empty() {
            r = r.set(k.trim(), v);
        }
    }
    let (ct, bytes): (Option<String>, Option<Vec<u8>>) = match &req.body {
        HttpBody::None => (None, None),
        HttpBody::Raw { content } => (None, Some(content.as_bytes().to_vec())),
        HttpBody::Form { fields } => {
            let s = fields
                .iter()
                .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
                .collect::<Vec<_>>()
                .join("&");
            (Some("application/x-www-form-urlencoded".into()), Some(s.into_bytes()))
        }
        HttpBody::Multipart { parts } => {
            let (ct, b) = multipart_body(parts)?;
            (Some(ct), Some(b))
        }
    };
    // Multipart : la frontière est générée ici, elle prime sur l'en-tête saisi.
    let force_ct = matches!(req.body, HttpBody::Multipart { .. });
    if let Some(ct) = ct {
        if force_ct || !has_ct {
            r = r.set("Content-Type", &ct);
        }
    }
    let start = std::time::Instant::now();
    let result = match bytes {
        Some(b) => r.send_bytes(&b),
        None => r.call(),
    };
    let resp = match result {
        Ok(resp) => resp,
        Err(ureq::Error::Status(_, resp)) => resp,
        Err(ureq::Error::Transport(t)) => return Err(format!("Échec de la requête : {t}")),
    };
    let status = resp.status();
    let status_text = resp.status_text().to_string();
    let mut headers = Vec::new();
    for name in resp.headers_names() {
        for v in resp.all(&name) {
            headers.push((name.clone(), v.to_string()));
        }
    }
    let mut buf = Vec::new();
    resp.into_reader()
        .take(HTTP_MAX_BODY + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Lecture de la réponse échouée : {e}"))?;
    let time_ms = start.elapsed().as_millis() as u64;
    let truncated = buf.len() as u64 > HTTP_MAX_BODY;
    if truncated {
        buf.truncate(HTTP_MAX_BODY as usize);
    }
    let size = buf.len();
    let (body, binary) = match String::from_utf8(buf) {
        Ok(s) if !s.contains('\0') => (s, false),
        Ok(_) => (String::new(), true),
        Err(e) if truncated && e.utf8_error().error_len().is_none() => {
            // Coupure au milieu d'un caractère multi-octets : on garde le préfixe valide.
            let valid = e.utf8_error().valid_up_to();
            let mut b = e.into_bytes();
            b.truncate(valid);
            (String::from_utf8(b).unwrap_or_default(), false)
        }
        Err(_) => (String::new(), true),
    };
    Ok(HttpResponse { status, status_text, headers, body, binary, truncated, size, time_ms })
}

// ---------------------------------------------------------------------------
// Détection du port d'un service
// ---------------------------------------------------------------------------

/// Renvoie le premier nombre rencontré dans `s` (1..=65535).
fn first_number(s: &str) -> Option<u16> {
    let mut digits = String::new();
    for c in s.chars() {
        if c.is_ascii_digit() {
            digits.push(c);
        } else if !digits.is_empty() {
            break;
        }
    }
    digits.parse::<u16>().ok().filter(|&p| p >= 1)
}

/// Cherche un port dans le contenu d'un fichier (.env, startup.sh, main.ts…).
fn find_port_in(text: &str) -> Option<u16> {
    const KEYS: [&str; 6] = ["port", "app_port", "server_port", "http_port", "api_port", "nest_port"];
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with('#') || l.starts_with("//") {
            continue;
        }
        let ll = l.to_lowercase();
        // --port 3000 / --port=3000
        if let Some(idx) = ll.find("--port") {
            if let Some(p) = first_number(&l[idx + 6..]) {
                return Some(p);
            }
        }
        // KEY=3000 (uniquement des clés de port connues, pas DATABASE_PORT…)
        if let Some(eq) = l.find('=') {
            let key = ll[..eq].trim().trim_start_matches("export ").trim();
            if KEYS.contains(&key) {
                if let Some(p) = first_number(&l[eq + 1..]) {
                    return Some(p);
                }
            }
        }
    }
    // Repli : app.listen(3000)
    if let Some(idx) = text.find("listen(") {
        if let Some(p) = first_number(&text[idx + 7..]) {
            return Some(p);
        }
    }
    None
}

/// Inspecte quelques fichiers du projet pour en déduire le port.
fn detect_port(dir: &Path) -> Option<u16> {
    const FILES: [&str; 6] = [
        ".env",
        ".env.local",
        ".env.development",
        "startup.sh",
        "src/main.ts",
        "main.ts",
    ];
    for f in FILES {
        if let Ok(txt) = std::fs::read_to_string(dir.join(f)) {
            if let Some(port) = find_port_in(&txt) {
                return Some(port);
            }
        }
    }
    None
}

/// Cherche un port dans un fichier de config JS/TS (`port: 5173`, `port = 5173`).
fn find_config_port(text: &str) -> Option<u16> {
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with("//") || l.starts_with('*') || l.starts_with('#') {
            continue;
        }
        let ll = l.to_lowercase();
        if let Some(idx) = ll.find("port") {
            let after = l[idx + 4..].trim_start();
            if let Some(rest) = after.strip_prefix(':').or_else(|| after.strip_prefix('=')) {
                if let Some(p) = first_number(rest) {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Port par défaut d'un front sans port explicite, déduit de l'outil de build.
/// Évite d'imposer 3000 (défaut CRA) à un projet Vite (5173), Angular (4200)…
fn front_fallback_port(dir: &Path) -> Option<u16> {
    // Port explicitement configuré dans un vite.config.*
    for f in [
        "vite.config.ts",
        "vite.config.js",
        "vite.config.mjs",
        "vite.config.mts",
        "vite.config.cjs",
    ] {
        if let Ok(txt) = std::fs::read_to_string(dir.join(f)) {
            if let Some(p) = find_config_port(&txt) {
                return Some(p);
            }
        }
    }
    // Sinon, défaut connu de l'outil (lu dans package.json).
    if let Ok(txt) = std::fs::read_to_string(dir.join("package.json")) {
        let lower = txt.to_lowercase();
        if lower.contains("\"vite\"") {
            return Some(5173); // Vite
        }
        if lower.contains("react-scripts") {
            return Some(3000); // Create React App
        }
        if lower.contains("\"next\"") {
            return Some(3000); // Next.js
        }
        if lower.contains("@angular/") {
            return Some(4200); // Angular
        }
    }
    None
}

#[derive(Serialize)]
struct PortInfo {
    port: u16,
    in_use: bool,
    owned: bool, // le process qui écoute a été lancé par nous
    pids: Vec<u32>,
}

/// `netstat -ano` -> map port -> PID(s) en écoute.
fn netstat_listen() -> HashMap<u16, Vec<u32>> {
    let mut map: HashMap<u16, Vec<u32>> = HashMap::new();
    let mut c = Command::new("netstat");
    c.arg("-ano");
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    if let Ok(out) = c.output() {
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            if !line.contains("LISTENING") {
                continue;
            }
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
                continue;
            }
            let pid: u32 = match cols[cols.len() - 1].parse() {
                Ok(p) => p,
                Err(_) => continue,
            };
            // Adresse locale : "0.0.0.0:3000" ou "[::]:3000" -> port après le dernier ':'
            if let Some(idx) = cols[1].rfind(':') {
                if let Ok(port) = cols[1][idx + 1..].parse::<u16>() {
                    map.entry(port).or_default().push(pid);
                }
            }
        }
    }
    map
}

/// Map enfant -> parent de tous les process (snapshot natif, quasi instantané —
/// cette fonction est appelée par le polling des ports toutes les 4 s).
fn process_parents() -> HashMap<u32, u32> {
    #[cfg(windows)]
    {
        winproc::parents()
    }
    #[cfg(not(windows))]
    {
        HashMap::new()
    }
}

/// Ensemble des PID descendant (directement ou non) d'une de nos racines.
fn owned_pids(roots: &[u32], parents: &HashMap<u32, u32>) -> HashSet<u32> {
    let rootset: HashSet<u32> = roots.iter().copied().collect();
    let mut owned: HashSet<u32> = rootset.clone();
    for &pid in parents.keys() {
        let mut cur = pid;
        let mut guard = 0;
        loop {
            if rootset.contains(&cur) {
                owned.insert(pid);
                break;
            }
            match parents.get(&cur) {
                Some(&pp) if pp != cur => cur = pp,
                _ => break,
            }
            guard += 1;
            if guard > 64 {
                break;
            }
        }
    }
    owned
}

/// Pour une liste de ports : occupé ? par un de nos process ? avec quels PID.
#[tauri::command]
async fn ports_status(app: AppHandle, ports: Vec<u16>) -> Result<Vec<PortInfo>, String> {
    let roots: Vec<u32> = app
        .state::<AppState>()
        .processes
        .lock()
        .unwrap()
        .values()
        .map(|t| t.pid)
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        let listen = netstat_listen();
        let parents = process_parents();
        let owned = owned_pids(&roots, &parents);
        ports
            .into_iter()
            .map(|p| {
                let pids = listen.get(&p).cloned().unwrap_or_default();
                let in_use = !pids.is_empty();
                let is_owned = pids.iter().any(|pid| owned.contains(pid));
                PortInfo {
                    port: p,
                    in_use,
                    owned: is_owned,
                    pids,
                }
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Tue le(s) process qui écoute(nt) sur ce port (orphelin d'une session précédente).
#[tauri::command]
async fn free_port(port: u16) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || kill_port(port))
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Détection des projets
// ---------------------------------------------------------------------------

/// Lit les noms des scripts du package.json d'un dossier (ordre du fichier).
fn read_scripts(dir: &Path) -> Vec<String> {
    let s = match std::fs::read_to_string(dir.join("package.json")) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let v: serde_json::Value = match serde_json::from_str(&s) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    v.get("scripts")
        .and_then(|x| x.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}

/// Une source de projets telle que déclarée dans la config (désérialisée depuis
/// l'interface). Voir `ProjectSource` côté TypeScript. Les clés sont en camelCase.
#[derive(Deserialize)]
struct ProjectSource {
    #[serde(default)]
    path: String,
    /// "single" (le dossier est un projet) ou "parent" (ses sous-dossiers le sont).
    #[serde(default)]
    mode: String,
    /// (single) Type du projet.
    #[serde(default, rename = "type")]
    kind: Option<String>,
    /// (parent) Type appliqué aux sous-dossiers sans exception.
    #[serde(default, rename = "defaultType")]
    default_type: Option<String>,
    /// (parent) Type précis, ou "ignored", par nom de sous-dossier.
    #[serde(default)]
    overrides: HashMap<String, String>,
    /// (single, type "fullstack") Nom du sous-dossier back, sinon auto-détecté.
    #[serde(default, rename = "backDir")]
    back_dir: Option<String>,
    /// (single, type "fullstack") Nom du sous-dossier front, sinon auto-détecté.
    #[serde(default, rename = "frontDir")]
    front_dir: Option<String>,
}

/// Noms de sous-dossiers essayés (dans l'ordre) pour auto-détecter le back et le
/// front d'un projet fullstack, quand la source ne les fixe pas explicitement.
const BACK_DIR_NAMES: &[&str] = &["back", "backend", "api", "server", "serveur"];
const FRONT_DIR_NAMES: &[&str] = &["front", "frontend", "web", "client", "app"];

/// Construit un `Project` pour un dossier donné, avec un id et un nom d'affichage
/// explicites. Renvoie `None` si le dossier n'existe pas. Cœur partagé par
/// `push_project` (projets classiques) et `push_fullstack` (sous-projets).
fn build_project(
    path: &Path,
    kind: &str,
    id: String,
    name: String,
    start_cmd: &str,
    overrides: &HashMap<String, String>,
) -> Option<Project> {
    if !path.is_dir() {
        return None; // dossier absent (source obsolète) : ignoré silencieusement
    }
    let has_startup = path.join("startup.sh").is_file();
    let has_pkg = path.join("package.json").is_file();
    let has_env = path.join(".env").is_file();
    // Commande de démarrage : l'exception du projet si elle existe, sinon la
    // commande par défaut définie par l'utilisateur (config).
    let cmd = overrides.get(&id).map(String::as_str).unwrap_or(start_cmd);
    // Services et fronts sont démarrables (s'il y a de quoi démarrer) ; les
    // packages sont des librairies : pas de démarrage.
    let startable = kind == "service" || kind == "front";
    let start_command = if startable && (has_pkg || has_startup) && !cmd.is_empty() {
        Some(cmd.to_string())
    } else {
        None
    };
    // Port : détecté pour les projets démarrables. Le front, s'il n'expose pas
    // son port dans ses fichiers, retombe sur le défaut de son outil de build
    // (Vite 5173, CRA/Next 3000, Angular 4200) plutôt que 3000 systématique.
    let port = match kind {
        "front" => detect_port(path).or_else(|| front_fallback_port(path)),
        "service" => detect_port(path),
        _ => None,
    };
    let scripts = if has_pkg { read_scripts(path) } else { Vec::new() };
    Some(Project {
        id,
        name,
        kind: kind.to_string(),
        path: path.to_string_lossy().to_string(),
        start_command,
        has_startup,
        has_package_json: has_pkg,
        has_env,
        port,
        scripts,
        children: Vec::new(),
    })
}

/// Construit un `Project` à partir d'un dossier et de son type, et l'ajoute à
/// `out`. Généralise l'ancien `scan_dir` (un seul projet, tout type). Un type
/// `fullstack` est délégué à `push_fullstack`.
fn push_project(
    path: &Path,
    kind: &str,
    start_cmd: &str,
    overrides: &HashMap<String, String>,
    out: &mut Vec<Project>,
) {
    if kind == "fullstack" {
        push_fullstack(path, None, None, start_cmd, overrides, out);
        return;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let id = format!("{}:{}", kind, name);
    if let Some(p) = build_project(path, kind, id, name, start_cmd, overrides) {
        out.push(p);
    }
}

/// Cherche un sous-dossier de `root` : d'abord le nom forcé `forced` (s'il est
/// fourni et existe), sinon la 1re correspondance parmi `candidates`.
fn find_subdir(root: &Path, forced: Option<&str>, candidates: &[&str]) -> Option<String> {
    if let Some(name) = forced {
        let name = name.trim();
        if !name.is_empty() && root.join(name).is_dir() {
            return Some(name.to_string());
        }
    }
    candidates
        .iter()
        .find(|n| root.join(n).is_dir())
        .map(|n| n.to_string())
}

/// Construit un projet `fullstack` : un parent (structurel, non démarrable)
/// portant ses sous-projets — commun (package racine, si `package.json`), back
/// (service) et front. `back_dir`/`front_dir` forcent le nom des sous-dossiers ;
/// sinon ils sont auto-détectés (BACK_DIR_NAMES / FRONT_DIR_NAMES).
fn push_fullstack(
    root: &Path,
    back_dir: Option<&str>,
    front_dir: Option<&str>,
    start_cmd: &str,
    overrides: &HashMap<String, String>,
    out: &mut Vec<Project>,
) {
    if !root.is_dir() {
        return;
    }
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let prefix = format!("fullstack:{}", name);
    let mut children: Vec<Project> = Vec::new();

    // Commun : package.json à la racine du dossier projet (sinon pas de sous-ligne).
    if root.join("package.json").is_file() {
        if let Some(p) = build_project(
            root,
            "package",
            format!("{}:common", prefix),
            "commun".to_string(),
            start_cmd,
            overrides,
        ) {
            children.push(p);
        }
    }
    // Back → service, dans son sous-dossier.
    if let Some(dir) = find_subdir(root, back_dir, BACK_DIR_NAMES) {
        if let Some(p) = build_project(
            &root.join(&dir),
            "service",
            format!("{}:back", prefix),
            dir,
            start_cmd,
            overrides,
        ) {
            children.push(p);
        }
    }
    // Front → front, dans son sous-dossier.
    if let Some(dir) = find_subdir(root, front_dir, FRONT_DIR_NAMES) {
        if let Some(p) = build_project(
            &root.join(&dir),
            "front",
            format!("{}:front", prefix),
            dir,
            start_cmd,
            overrides,
        ) {
            children.push(p);
        }
    }

    // Parent : purement structurel (dépliage). Git/dépôt sont gérés à son niveau
    // (dépôt partagé) ; il n'est pas démarrable et n'a ni scripts ni .env propres.
    out.push(Project {
        id: prefix,
        name,
        kind: "fullstack".to_string(),
        path: root.to_string_lossy().to_string(),
        start_command: None,
        has_startup: false,
        has_package_json: false,
        has_env: false,
        port: None,
        scripts: Vec::new(),
        children,
    });
}

/// Désambiguïse les ids en collision (même type + même nom sur deux sources) :
/// le premier garde l'id nu (préserve la rétrocompat des configs), les suivants
/// reçoivent un suffixe déterministe.
fn dedupe_ids(projects: &mut [Project]) {
    let mut seen: HashMap<String, u32> = HashMap::new();
    for p in projects.iter_mut() {
        let n = seen.entry(p.id.clone()).or_insert(0);
        *n += 1;
        if *n > 1 {
            p.id = format!("{}#{}", p.id, *n);
        }
    }
}

#[tauri::command]
async fn scan_projects(
    sources: Vec<ProjectSource>,
    start_command: String,
    command_overrides: HashMap<String, String>,
) -> Result<Vec<Project>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut projects: Vec<Project> = Vec::new();
        for src in &sources {
            match src.mode.as_str() {
                // Le dossier est lui-même un projet.
                "single" => {
                    let kind = src.kind.as_deref().unwrap_or("service");
                    // Fullstack : on passe les noms de sous-dossiers forcés de la
                    // source (back/front), sinon auto-détection dans push_fullstack.
                    if kind == "fullstack" {
                        push_fullstack(
                            Path::new(&src.path),
                            src.back_dir.as_deref(),
                            src.front_dir.as_deref(),
                            &start_command,
                            &command_overrides,
                            &mut projects,
                        );
                    } else {
                        push_project(
                            Path::new(&src.path),
                            kind,
                            &start_command,
                            &command_overrides,
                            &mut projects,
                        );
                    }
                }
                // Chaque sous-dossier direct devient un projet (rescan dynamique).
                "parent" => {
                    let default_type = src.default_type.as_deref().unwrap_or("service");
                    if let Ok(entries) = std::fs::read_dir(&src.path) {
                        let mut dirs: Vec<_> = entries.flatten().map(|e| e.path()).collect();
                        dirs.sort();
                        for p in dirs {
                            if !p.is_dir() {
                                continue;
                            }
                            let name = p
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_default();
                            if name.starts_with('.') || name == "node_modules" {
                                continue;
                            }
                            // Type : exception par sous-dossier, sinon type par
                            // défaut. "ignored" = sous-dossier exclu.
                            let kind = match src.overrides.get(&name).map(String::as_str) {
                                Some("ignored") => continue,
                                Some(k) => k,
                                None => default_type,
                            };
                            push_project(
                                &p,
                                kind,
                                &start_command,
                                &command_overrides,
                                &mut projects,
                            );
                        }
                    }
                }
                _ => {}
            }
        }
        dedupe_ids(&mut projects);
        Ok(projects)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Liste les noms des sous-dossiers directs d'un dossier (hors cachés et
/// node_modules), triés. Sert à typer les sous-dossiers d'une source « dossier
/// parent » dans l'interface.
#[tauri::command]
async fn list_subdirs(path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entries =
            std::fs::read_dir(&path).map_err(|e| format!("Dossier illisible : {}", e))?;
        let mut names: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().is_dir())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| !n.starts_with('.') && n != "node_modules")
            .collect();
        names.sort();
        Ok(names)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

/// Convertit une URL de dépôt (remote git ou champ `repository` du package.json)
/// en URL web ouvrable. Renvoie None si la forme n'est pas reconnue.
fn normalize_repo_url(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // package.json : "git+https://…", "git+ssh://…"
    let s = s.strip_prefix("git+").unwrap_or(s);
    let strip_git = |u: &str| u.strip_suffix(".git").unwrap_or(u).to_string();

    // scp-like : git@host:group/repo.git
    if let Some(rest) = s.strip_prefix("git@") {
        if let Some((host, path)) = rest.split_once(':') {
            return Some(format!("https://{}/{}", host, strip_git(path.trim_start_matches('/'))));
        }
    }
    // ssh://git@host[:port]/group/repo.git
    if let Some(rest) = s.strip_prefix("ssh://") {
        let rest = rest.strip_prefix("git@").unwrap_or(rest);
        // Retire un éventuel :port entre l'hôte et le chemin.
        if let Some((hostport, path)) = rest.split_once('/') {
            let host = hostport.split(':').next().unwrap_or(hostport);
            return Some(format!("https://{}/{}", host, strip_git(path)));
        }
    }
    // http(s) déjà web : on retire juste le suffixe .git
    if s.starts_with("http://") || s.starts_with("https://") {
        return Some(strip_git(s));
    }
    // Raccourcis npm : github:user/repo, gitlab:group/repo, bitbucket:…
    for (prefix, host) in [
        ("github:", "github.com"),
        ("gitlab:", "gitlab.com"),
        ("bitbucket:", "bitbucket.org"),
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return Some(format!("https://{}/{}", host, strip_git(rest)));
        }
    }
    None
}

/// Cherche l'URL du dépôt dans le champ `repository` du package.json.
fn repo_url_from_package_json(dir: &Path) -> Option<String> {
    let txt = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
    let repo = v.get("repository")?;
    let raw = if let Some(s) = repo.as_str() {
        s.to_string()
    } else {
        repo.get("url")?.as_str()?.to_string()
    };
    normalize_repo_url(&raw)
}

#[tauri::command]
async fn git_info(git: String, path: String) -> Result<GitInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Deux appels en parallèle : l'état (branche + fichiers modifiés, en un
        // seul `status --porcelain=v2 --branch`) et l'URL du remote origin.
        let (status, remote_raw) = std::thread::scope(|s| {
            let remote = s.spawn(|| git_read(&git, &path, &["config", "--get", "remote.origin.url"]));
            // Même comptage que la page git : non-suivis inclus, fichier par fichier.
            // -z : chemins bruts (ni guillemets ni échappement), comparables à
            // ceux de la page git pour l'affectation aux changelists.
            let status = git_read(
                &git,
                &path,
                &["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
            );
            (status, remote.join().unwrap_or_else(|_| Ok(String::new())))
        });
        let status = status?;
        let mut branch = String::new();
        let mut upstream = String::new();
        let (mut ahead, mut behind) = (0u32, 0u32);
        let mut has_commits = true;
        let mut files: Vec<String> = Vec::new();
        let mut it = status.split('\0');
        while let Some(entry) = it.next() {
            if let Some(b) = entry.strip_prefix("# branch.head ") {
                branch = if b.trim() == "(detached)" { "HEAD".to_string() } else { b.trim().to_string() };
                continue;
            }
            if let Some(u) = entry.strip_prefix("# branch.upstream ") {
                upstream = u.trim().to_string();
                continue;
            }
            // « # branch.ab +A -B » : A commits à pousser, B à récupérer.
            if let Some(ab) = entry.strip_prefix("# branch.ab ") {
                for part in ab.split_whitespace() {
                    if let Some(n) = part.strip_prefix('+') {
                        ahead = n.parse().unwrap_or(0);
                    } else if let Some(n) = part.strip_prefix('-') {
                        behind = n.parse().unwrap_or(0);
                    }
                }
                continue;
            }
            if entry.trim() == "# branch.oid (initial)" {
                has_commits = false;
                continue;
            }
            // Le chemin est le dernier champ : sa position dépend du type d'entrée
            // (1 = modifié, 2 = renommé + ancien chemin en entrée suivante,
            // u = conflit, ? = non suivi).
            let file = match entry.as_bytes().first() {
                Some(b'1') => entry.splitn(9, ' ').nth(8),
                Some(b'2') => {
                    let f = entry.splitn(10, ' ').nth(9);
                    it.next(); // ancien chemin du renommage
                    f
                }
                Some(b'u') => entry.splitn(11, ' ').nth(10),
                Some(b'?') => entry.get(2..),
                _ => None,
            };
            if let Some(f) = file.filter(|f| !f.is_empty()) {
                files.push(f.to_string());
            }
        }
        let changes = files.len() as u32;
        // Branche sans upstream : ses commits absents de toute branche distante
        // sont « à pousser » (le prochain push créera la branche distante).
        if upstream.is_empty() && has_commits && branch != "HEAD" {
            ahead = git_read(&git, &path, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
                .ok()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0);
        }
        let remote_raw = remote_raw.unwrap_or_default();
        // Priorité au remote git ; repli sur le package.json si absent/non standard.
        let repo_url = normalize_repo_url(remote_raw.trim())
            .or_else(|| repo_url_from_package_json(Path::new(&path)))
            .unwrap_or_default();
        Ok(GitInfo {
            branch: if branch.is_empty() {
                "—".to_string()
            } else {
                branch
            },
            changes,
            dirty: changes > 0,
            repo_url,
            files,
            upstream,
            ahead,
            behind,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Historique (log des branches, historique d'un fichier, détail d'un commit)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct LogCommit {
    hash: String,
    short: String,
    subject: String,
    author: String,
    /// Date absolue (jj/mm/aaaa hh:mm) et relative.
    date: String,
    rel: String,
    /// Branches / tags pointant sur ce commit.
    refs: Vec<String>,
    /// Hashs des parents (le 1er sert de base au détail du commit).
    parents: Vec<String>,
}

/// Refuse une révision qui ressemblerait à une option git (injection).
fn safe_rev(rev: &str) -> Result<&str, String> {
    let r = rev.trim();
    if r.is_empty() {
        Ok("HEAD")
    } else if r.starts_with('-') {
        Err("Révision invalide.".to_string())
    } else {
        Ok(r)
    }
}

/// Lance un `git log` (format LogCommit + date de commit pour le tri).
fn run_log(git: &str, top: &str, rev: &str, extra: &[&str], file: Option<&str>) -> Result<Vec<(i64, LogCommit)>, String> {
    let mut args: Vec<&str> = vec![
        "-c",
        "core.quotepath=false",
        "log",
        "--date=format:%d/%m/%Y %H:%M",
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ad%x1f%ar%x1f%D%x1f%P%x1f%ct%x1e",
    ];
    args.extend_from_slice(extra);
    if rev == "--all" {
        args.push("--all");
    } else {
        args.push(safe_rev(rev)?);
    }
    if let Some(f) = file {
        args.push("--follow");
        args.push("--");
        args.push(f);
    }
    let out = git_read(git, top, &args)?;
    Ok(out
        .split('\x1e')
        .filter_map(|rec| {
            let rec = rec.trim_matches(|c| c == '\n' || c == '\r');
            if rec.is_empty() {
                return None;
            }
            let f: Vec<&str> = rec.split('\x1f').collect();
            if f.len() < 9 {
                return None;
            }
            let refs = f[6]
                .split(", ")
                .map(|r| r.trim().trim_start_matches("HEAD -> ").to_string())
                .filter(|r| !r.is_empty() && r != "HEAD" && !r.ends_with("/HEAD"))
                .collect();
            Some((
                f[8].trim().parse().unwrap_or(0),
                LogCommit {
                    hash: f[0].to_string(),
                    short: f[1].to_string(),
                    subject: f[2].to_string(),
                    author: f[3].to_string(),
                    date: f[4].to_string(),
                    rel: f[5].to_string(),
                    refs,
                    parents: f[7].split_whitespace().map(String::from).collect(),
                },
            ))
        })
        .collect())
}

/// Historique d'une branche (`rev`, "--all" pour toutes), ou d'un fichier
/// (`--follow` : suit les renommages), par pages. Avec `search` : recherche
/// dans TOUT l'historique (message, auteur ou début de hash), sans pagination.
#[tauri::command]
async fn git_log(
    git: String,
    path: String,
    rev: String,
    file: Option<String>,
    skip: u32,
    limit: u32,
    search: Option<String>,
) -> Result<Vec<LogCommit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let rev = rev.trim().to_string();
        let file = file.filter(|f| !f.is_empty());
        let search = search.map(|q| q.trim().to_string()).filter(|q| !q.is_empty());

        let Some(q) = search else {
            let skip_a = format!("--skip={}", skip);
            let max_a = format!("--max-count={}", limit.clamp(1, 1000));
            return Ok(run_log(&git, &top, &rev, &[&max_a, &skip_a], file.as_deref())?
                .into_iter()
                .map(|(_, c)| c)
                .collect());
        };

        // git combine --grep et --author en ET : on lance les recherches
        // séparément (en parallèle) puis on fusionne, triées par date.
        let grep = format!("--grep={}", q);
        let author = format!("--author={}", q);
        let is_hash = q.len() >= 4 && q.chars().all(|c| c.is_ascii_hexdigit());
        let (by_msg, by_author, by_hash) = std::thread::scope(|s| {
            let (g, t, r, f) = (&git, &top, &rev, file.as_deref());
            let a = s.spawn(move || run_log(g, t, r, &["--max-count=500", "-i", "-F", author.as_str()], f));
            let h = s.spawn(move || {
                // Début de hash : résolu directement par git (rev-parse).
                if !is_hash {
                    return Ok(Vec::new());
                }
                let spec = format!("{}^{{commit}}", q);
                let full = git_read(g, t, &["rev-parse", "--verify", "--quiet", &spec]).unwrap_or_default();
                let full = full.trim();
                if full.is_empty() {
                    return Ok(Vec::new());
                }
                run_log(g, t, full, &["--max-count=1"], None)
            });
            let m = run_log(g, t, r, &["--max-count=500", "-i", "-F", &grep], f);
            (m, a.join().unwrap_or_else(|_| Ok(Vec::new())), h.join().unwrap_or_else(|_| Ok(Vec::new())))
        });
        let mut all: Vec<(i64, LogCommit)> = Vec::new();
        let mut seen = HashSet::new();
        for (t, c) in by_hash?.into_iter().chain(by_msg?).chain(by_author?) {
            if seen.insert(c.hash.clone()) {
                all.push((t, c));
            }
        }
        all.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(all.into_iter().map(|(_, c)| c).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Branches locales et distantes (noms courts : main, origin/feature…).
#[tauri::command]
async fn git_refs(git: String, path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = git_read(
            &git,
            &path,
            &["for-each-ref", "--format=%(refname)%09%(refname:short)", "refs/heads", "refs/remotes"],
        )?;
        Ok(out
            .lines()
            .filter_map(|l| l.split_once('\t'))
            .filter(|(full, _)| !full.ends_with("/HEAD"))
            .map(|(_, short)| short.to_string())
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fichiers suivis du dépôt (recherche d'un fichier dans l'historique).
#[tauri::command]
async fn git_ls_files(git: String, path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let out = git_read(&git, &top.to_string_lossy(), &["-c", "core.quotepath=false", "ls-files", "-z"])?;
        Ok(out.split('\0').filter(|s| !s.is_empty()).map(String::from).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Patch d'un commit (`git format-patch -1 --stdout`, applicable par `git am`).
/// Avec `dest` : écrit le fichier et renvoie son chemin ; sinon renvoie le texte.
#[tauri::command]
async fn git_format_patch(git: String, path: String, hash: String, dest: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let hash = safe_rev(&hash)?.to_string();
        let (out, err, ok) = git_raw(&git, &top, &["format-patch", "-1", "--stdout", "--binary", &hash])?;
        if !ok {
            return Err(if err.trim().is_empty() { "git format-patch a échoué.".into() } else { err.trim().to_string() });
        }
        if out.is_empty() {
            return Err("Ce commit ne produit aucun patch (commit de fusion ou commit vide).".into());
        }
        match dest.filter(|d| !d.trim().is_empty()) {
            Some(d) => {
                std::fs::write(&d, &out).map_err(|e| format!("Écriture de {} impossible : {}", d, e))?;
                Ok(d)
            }
            None => Ok(String::from_utf8_lossy(&out).into_owned()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Patch des modifications locales de fichiers (une changelist) : copie de
/// travail comparée à HEAD pour les fichiers suivis, fichiers complets pour les
/// non suivis. Applicable par `git apply`. Avec `dest` : écrit le fichier et
/// renvoie son chemin ; sinon renvoie le texte.
#[tauri::command]
async fn git_changes_patch(
    git: String,
    path: String,
    files: Vec<String>,
    untracked: Vec<String>,
    dest: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let mut patch: Vec<u8> = Vec::new();
        if !files.is_empty() {
            let has_head = git_raw(&git, &top, &["rev-parse", "--verify", "--quiet", "HEAD"])?.2;
            let mut args: Vec<&str> = vec!["-c", "core.quotepath=false", "diff", "--binary", "--full-index"];
            if has_head {
                args.push("HEAD");
            }
            args.push("--");
            args.extend(files.iter().map(String::as_str));
            let (out, err, ok) = git_raw(&git, &top, &args)?;
            if !ok {
                return Err(if err.trim().is_empty() { "git diff a échoué.".into() } else { err.trim().to_string() });
            }
            patch.extend_from_slice(&out);
        }
        // Non suivis : diff « nouveau fichier » (code 1 = différences, normal).
        for f in &untracked {
            let (out, err, _) = git_raw(
                &git,
                &top,
                &["-c", "core.quotepath=false", "diff", "--no-index", "--binary", "--full-index", "--", "/dev/null", f],
            )?;
            if out.is_empty() && !err.trim().is_empty() {
                return Err(format!("{} : {}", f, err.trim()));
            }
            patch.extend_from_slice(&out);
        }
        if patch.is_empty() {
            return Err("Aucune modification à exporter dans ce patch.".into());
        }
        match dest.filter(|d| !d.trim().is_empty()) {
            Some(d) => {
                std::fs::write(&d, &patch).map_err(|e| format!("Écriture de {} impossible : {}", d, e))?;
                Ok(d)
            }
            None => Ok(String::from_utf8_lossy(&patch).into_owned()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct ApplyPatchResult {
    /// Tous les chemins du patch (à ranger dans la changelist).
    paths: Vec<String>,
    /// Chemins ignorés car leurs modifications étaient déjà présentes.
    skipped: Vec<String>,
    /// Chemins appliqués par fusion 3 voies (le fichier avait changé depuis la
    /// création du patch, sans chevaucher ses modifications).
    merged: Vec<String>,
    /// Chemins en conflit (modifications qui se chevauchent) : à résoudre dans
    /// la boîte « Conflits » (opération "patch").
    conflicts: Vec<String>,
}

/// Fichier d'état (dans le dossier .git) d'une application de patch en conflit.
/// Lignes : `patch\t<nom>`, `F\t<blob brut ou ->\t<chemin>` (copie de travail
/// d'avant, pour annuler), `I\t<mode sha ou ->\t<chemin>` (entrée d'index
/// d'avant des fichiers en conflit).
const PATCH_MARKER: &str = "DEVLAUNCHER_PATCH";

/// Lance git en lui passant `input` sur l'entrée standard.
fn git_stdin(git: &str, cwd: &str, args: &[&str], input: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut child = make_git(git, cwd, args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Impossible de lancer git ({}) : {}", git, e))?;
    if let Some(mut si) = child.stdin.take() {
        si.write_all(input).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

struct PatchMarker {
    name: String,
    /// (chemin, blob brut d'avant ou None si absent).
    files: Vec<(String, Option<String>)>,
    /// (chemin, "mode sha" d'avant ou None si hors index).
    index: Vec<(String, Option<String>)>,
}

fn read_patch_marker(gd: &Path) -> Option<PatchMarker> {
    let text = std::fs::read_to_string(gd.join(PATCH_MARKER)).ok()?;
    let mut m = PatchMarker { name: String::new(), files: Vec::new(), index: Vec::new() };
    for line in text.lines() {
        let mut it = line.splitn(3, '\t');
        let (kind, val) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        let path = it.next().unwrap_or("").to_string();
        let opt = if val == "-" { None } else { Some(val.to_string()) };
        match kind {
            "patch" => m.name = val.to_string(),
            "F" if !path.is_empty() => m.files.push((path, opt)),
            "I" if !path.is_empty() => m.index.push((path, opt)),
            _ => {}
        }
    }
    Some(m)
}

/// Remet les entrées d'index des fichiers en conflit dans leur état d'avant le
/// patch (le résultat de la résolution reste en modification non indexée).
fn restore_patch_index(git: &str, top: &str, m: &PatchMarker) -> Result<(), String> {
    let mut info: Vec<u8> = Vec::new();
    for (p, entry) in &m.index {
        info.extend_from_slice(format!("0 {}\t{}\0", "0".repeat(40), p).as_bytes());
        if let Some(e) = entry {
            info.extend_from_slice(format!("{} 0\t{}\0", e, p).as_bytes());
        }
    }
    if info.is_empty() {
        return Ok(());
    }
    git_stdin(git, top, &["update-index", "-z", "--index-info"], &info)
}

/// Fin d'une application de patch en conflit. "continue" : tous les conflits
/// résolus → les fichiers restent en modifications locales. "abort" : remet
/// tous les fichiers touchés par le patch dans leur état d'avant.
fn patch_conflict_action(git: &str, path: &str, action: &str) -> Result<String, String> {
    let rp = git_read(git, path, &["rev-parse", "--absolute-git-dir", "--show-toplevel"])?;
    let mut rl = rp.lines();
    let (Some(gd), Some(top)) = (rl.next(), rl.next()) else {
        return Err("Dépôt git introuvable.".to_string());
    };
    let gd = PathBuf::from(gd.trim());
    let top = top.trim().to_string();
    let Some(m) = read_patch_marker(&gd) else {
        return Err("Aucune application de patch en cours.".into());
    };
    match action {
        "continue" => {
            let paths: Vec<String> = m.index.iter().map(|(p, _)| top_spec(p)).collect();
            let mut args = vec!["ls-files", "-u", "--"];
            args.extend(paths.iter().map(String::as_str));
            if !git_read(git, &top, &args)?.trim().is_empty() {
                return Err("Il reste des fichiers en conflit.".into());
            }
            restore_patch_index(git, &top, &m)?;
            let _ = std::fs::remove_file(gd.join(PATCH_MARKER));
            Ok(format!("Patch « {} » appliqué : conflits résolus, les fichiers restent dans vos modifications.", m.name))
        }
        "abort" => {
            restore_patch_index(git, &top, &m)?;
            for (p, blob) in &m.files {
                let dest = Path::new(&top).join(p);
                match blob {
                    Some(b) => {
                        let (data, err, ok) = git_raw(git, &top, &["cat-file", "blob", b])?;
                        if !ok {
                            return Err(format!("{} : {}", p, err.trim()));
                        }
                        std::fs::write(&dest, data).map_err(|e| format!("Écriture de {} impossible : {}", p, e))?;
                    }
                    None => {
                        let _ = std::fs::remove_file(&dest);
                    }
                }
            }
            let _ = std::fs::remove_file(gd.join(PATCH_MARKER));
            Ok(format!("Application du patch « {} » annulée : les fichiers sont revenus à leur état d'avant.", m.name))
        }
        _ => Err("Action inconnue.".into()),
    }
}

/// Version d'origine de chaque fichier d'un patch, lue sur ses lignes
/// `index <avant>..<après> [mode]` : chemin (nouveau nom) → (blob, mode).
fn patch_base_blobs(patch: &str) -> HashMap<String, (String, String)> {
    fn flush(map: &mut HashMap<String, (String, String)>, index: &mut Option<(String, String)>, path: &mut Option<String>) {
        if let (Some(i), Some(p)) = (index.take(), path.take()) {
            map.insert(p, i);
        }
    }
    let mut map = HashMap::new();
    let mut index: Option<(String, String)> = None;
    let mut path: Option<String> = None;
    for line in patch.lines() {
        let line = line.trim_end_matches('\r');
        if line.starts_with("diff --git ") {
            flush(&mut map, &mut index, &mut path);
            index = None;
            path = None;
        } else if let Some(rest) = line.strip_prefix("index ") {
            let mut parts = rest.split_whitespace();
            let range = parts.next().unwrap_or("");
            let mode = parts.next().unwrap_or("100644").to_string();
            if let Some((before, _)) = range.split_once("..") {
                index = Some((before.to_string(), mode));
            }
        } else if let Some(p) = line.strip_prefix("+++ b/") {
            path = Some(p.to_string());
        } else if let Some(p) = line.strip_prefix("rename to ") {
            path = Some(p.to_string());
        }
    }
    flush(&mut map, &mut index, &mut path);
    map
}

/// Résultat de la fusion 3 voies d'un fichier du patch.
enum PatchMerge {
    /// Fusion propre : contenu à écrire (format de la copie de travail).
    Clean(Vec<u8>),
    /// Modifications qui se chevauchent : contenu avec marqueurs de conflit et
    /// blobs des trois versions (pour les stages 1/2/3 de l'index).
    Conflict { data: Vec<u8>, mode: String, base: String, ours: String, theirs: String },
}

/// Fusion 3 voies d'un fichier dont le patch ne s'applique plus tel quel :
/// base = version d'origine du patch (blob encore présent dans le dépôt),
/// « patch » = base + patch, « nous » = copie de travail actuelle. None si la
/// fusion est impossible (base absente du dépôt, fichier supprimé…).
fn three_way_patch_file(git: &str, top: &str, patch_file: &str, path: &str, base: &str, mode: &str) -> Result<Option<PatchMerge>, String> {
    if base.chars().all(|c| c == '0') || !Path::new(top).join(path).is_file() {
        return Ok(None);
    }
    let mode = if mode.starts_with("100") || mode == "120000" { mode.to_string() } else { "100644".to_string() };
    let mode = mode.as_str();
    let base = match git_raw(git, top, &["rev-parse", "--verify", "--quiet", &format!("{}^{{blob}}", base)])? {
        (out, _, true) => String::from_utf8_lossy(&out).trim().to_string(),
        _ => return Ok(None), // version d'origine inconnue de ce dépôt
    };
    let stamp = format!(
        "dl-apply-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
    );
    let tmp = std::env::temp_dir();
    let idx = tmp.join(format!("{}.idx", stamp));
    let idx_s = idx.to_string_lossy().into_owned();
    let files: Vec<std::path::PathBuf> = ["o", "b", "t", "m"].iter().map(|x| tmp.join(format!("{}.{}", stamp, x))).collect();
    let res = (|| -> Result<Option<PatchMerge>, String> {
        // « patch » : base + patch, calculé dans un index temporaire (l'index du dépôt n'est pas touché).
        let in_tmp = |args: &[&str]| -> Result<(Vec<u8>, String, bool), String> {
            let out = make_git(git, top, args)
                .env("GIT_INDEX_FILE", &idx_s)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .map_err(|e| format!("Impossible de lancer git ({}) : {}", git, e))?;
            Ok((out.stdout, String::from_utf8_lossy(&out.stderr).into_owned(), out.status.success()))
        };
        if !in_tmp(&["update-index", "--add", "--cacheinfo", &format!("{},{},{}", mode, base, path)])?.2 {
            return Ok(None);
        }
        let inc = format!("--include={}", glob_escape(path));
        if !in_tmp(&["apply", "--cached", "--whitespace=nowarn", &inc, "--", patch_file])?.2 {
            return Ok(None);
        }
        let (ls, _, _) = in_tmp(&["ls-files", "-s", "-z", "--", path])?;
        let ls = String::from_utf8_lossy(&ls).into_owned();
        let theirs = match ls.split_whitespace().nth(1) {
            Some(h) => h.to_string(),
            None => return Ok(None),
        };
        // « nous » : copie de travail normalisée comme dans le dépôt (fins de ligne…).
        let (ours, err, ok) = git_raw(git, top, &["hash-object", "-w", &format!("--path={}", path), "--", path])?;
        if !ok {
            return Err(format!("{} : {}", path, err.trim()));
        }
        let ours = String::from_utf8_lossy(&ours).trim().to_string();
        for (blob, f) in [(&ours, &files[0]), (&base, &files[1]), (&theirs, &files[2])] {
            let (data, err, ok) = git_raw(git, top, &["cat-file", "blob", blob.as_str()])?;
            if !ok {
                return Err(err.trim().to_string());
            }
            std::fs::write(f, data).map_err(|e| e.to_string())?;
        }
        let fs: Vec<String> = files.iter().map(|f| f.to_string_lossy().into_owned()).collect();
        // Code de sortie : 0 = propre, >0 = nombre de conflits, <0 = erreur.
        let out = make_git(
            git,
            top,
            &["merge-file", "-p", "-L", "copie de travail", "-L", "base du patch", "-L", "patch", &fs[0], &fs[1], &fs[2]],
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Impossible de lancer git ({}) : {}", git, e))?;
        let code = out.status.code().unwrap_or(-1);
        if !(0..=127).contains(&code) {
            return Ok(None);
        }
        let merged = out.stdout;
        // Retour au format de la copie de travail (filtres / fins de ligne).
        std::fs::write(&files[3], &merged).map_err(|e| e.to_string())?;
        let (blob, err, ok) = git_raw(git, top, &["hash-object", "-w", "--no-filters", "--", &fs[3]])?;
        if !ok {
            return Err(err.trim().to_string());
        }
        let blob = String::from_utf8_lossy(&blob).trim().to_string();
        let (data, err, ok) = git_raw(git, top, &["cat-file", "--filters", &format!("--path={}", path), &blob])?;
        if !ok {
            return Err(err.trim().to_string());
        }
        Ok(Some(if code == 0 {
            PatchMerge::Clean(data)
        } else {
            PatchMerge::Conflict { data, mode: mode.to_string(), base: base.clone(), ours, theirs }
        }))
    })();
    let _ = std::fs::remove_file(&idx);
    let _ = std::fs::remove_file(tmp.join(format!("{}.idx.lock", stamp)));
    for f in &files {
        let _ = std::fs::remove_file(f);
    }
    res
}

/// Applique un fichier patch (diff ou format-patch) sur la copie de travail,
/// sans toucher à l'index ni committer. Renvoie les chemins touchés (relatifs à
/// la racine du dépôt) pour les ranger dans une changelist.

/// Échappe un chemin pour `git apply --include` (motif glob).
fn glob_escape(p: &str) -> String {
    let mut s = String::with_capacity(p.len());
    for c in p.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            s.push('\\');
        }
        s.push(c);
    }
    s
}

#[tauri::command]
async fn git_apply_patch(git: String, path: String, file: String) -> Result<ApplyPatchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        // Fichiers du patch (-z : "aj\tsup\tchemin\0", renommage : "aj\tsup\t\0ancien\0nouveau\0").
        let (out, err, ok) = git_raw(&git, &top, &["-c", "core.quotepath=false", "apply", "--numstat", "-z", "--", &file])?;
        if !ok {
            return Err(if err.trim().is_empty() { "Patch illisible.".into() } else { err.trim().to_string() });
        }
        let text = String::from_utf8_lossy(&out).into_owned();
        let mut paths = Vec::new();
        let mut it = text.split('\0');
        while let Some(rec) = it.next() {
            if rec.is_empty() {
                continue;
            }
            let p = rec.splitn(3, '\t').nth(2).unwrap_or("");
            if p.is_empty() {
                // Renommage : ancien puis nouveau chemin.
                let _old = it.next();
                if let Some(new) = it.next() {
                    paths.push(new.to_string());
                }
            } else {
                paths.push(p.to_string());
            }
        }
        if paths.is_empty() {
            return Err("Ce patch ne contient aucune modification.".into());
        }
        // Cas simple : tout s'applique d'un bloc.
        if git_raw(&git, &top, &["apply", "--check", "--whitespace=nowarn", "--", &file])?.2 {
            let (_, err, ok) = git_raw(&git, &top, &["apply", "--whitespace=nowarn", "--", &file])?;
            if !ok {
                return Err(format!("Échec de l'application du patch :\n{}", err.trim()));
            }
            return Ok(ApplyPatchResult { paths, skipped: Vec::new(), merged: Vec::new(), conflicts: Vec::new() });
        }
        // Sinon, fichier par fichier : déjà présent dans la copie de travail (le patch
        // s'applique à l'envers → on l'ignore), applicable, ou en conflit.
        let mut to_apply: Vec<String> = Vec::new();
        let mut applied_paths: Vec<String> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        let mut conflicts: Vec<String> = Vec::new();
        for p in &paths {
            let inc = format!("--include={}", glob_escape(p));
            if git_raw(&git, &top, &["apply", "--check", "--whitespace=nowarn", &inc, "--", &file])?.2 {
                to_apply.push(inc);
                applied_paths.push(p.clone());
            } else if git_raw(&git, &top, &["apply", "--check", "--reverse", "--whitespace=nowarn", &inc, "--", &file])?.2 {
                skipped.push(p.clone());
            } else {
                conflicts.push(p.clone());
            }
        }
        // Conflits : fusion 3 voies avec la version d'origine du patch (le fichier a
        // pu changer depuis — montée de version, autre branche… — sans toucher aux
        // mêmes lignes). Rien n'est écrit tant que tout n'est pas résolu.
        let mut merged: Vec<(String, Vec<u8>)> = Vec::new();
        // Modifications qui se chevauchent : à résoudre dans la boîte « Conflits ».
        let mut overlaps: Vec<(String, Vec<u8>, String, String, String, String)> = Vec::new();
        if !conflicts.is_empty() {
            let text = std::fs::read(&file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            let bases = patch_base_blobs(&text);
            let mut real: Vec<String> = Vec::new();
            for p in &conflicts {
                let res = match bases.get(p) {
                    Some((base, mode)) => three_way_patch_file(&git, &top, &file, p, base, mode)?,
                    None => None,
                };
                match res {
                    Some(PatchMerge::Clean(data)) => merged.push((p.clone(), data)),
                    Some(PatchMerge::Conflict { data, mode, base, ours, theirs }) => {
                        overlaps.push((p.clone(), data, mode, base, ours, theirs))
                    }
                    None => real.push(p.clone()),
                }
            }
            if !real.is_empty() {
                return Err(format!(
                    "Le patch ne s'applique pas sur la copie de travail actuelle (rien n'a été modifié).\n\
                     Fichiers impossibles à fusionner (version d'origine du patch absente de ce dépôt, \
                     fichier supprimé ou binaire) :\n  {}",
                    real.join("\n  ")
                ));
            }
        }
        if to_apply.is_empty() && merged.is_empty() && overlaps.is_empty() {
            return Err("Ce patch est déjà appliqué : toutes ses modifications sont déjà présentes dans la copie de travail.".into());
        }
        // Conflits : on mémorise l'état d'avant (copie de travail + index) de tout
        // ce qui va être touché, pour pouvoir annuler toute l'application.
        if !overlaps.is_empty() {
            let gd = git_read(&git, &top, &["rev-parse", "--absolute-git-dir"])?;
            let marker = PathBuf::from(gd.trim()).join(PATCH_MARKER);
            if marker.is_file() {
                return Err("Un patch précédent est encore en conflit : finalisez-le ou annulez-le d'abord.".into());
            }
            let name = Path::new(&file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let mut m = format!("patch\t{}\n", name);
            let touched = applied_paths.iter().chain(merged.iter().map(|(p, _)| p)).chain(overlaps.iter().map(|o| &o.0));
            for p in touched {
                let blob = if Path::new(&top).join(p).is_file() {
                    let (out, err, ok) = git_raw(&git, &top, &["hash-object", "-w", "--no-filters", "--", p])?;
                    if !ok {
                        return Err(format!("{} : {}", p, err.trim()));
                    }
                    String::from_utf8_lossy(&out).trim().to_string()
                } else {
                    "-".to_string()
                };
                m.push_str(&format!("F\t{}\t{}\n", blob, p));
            }
            for (p, ..) in &overlaps {
                let ls = git_read(&git, &top, &["-c", "core.quotepath=false", "ls-files", "-s", "--", &top_spec(p)])?;
                let entry = ls
                    .lines()
                    .find_map(|l| {
                        let (meta, _) = l.split_once('\t')?;
                        let mut it = meta.split_whitespace();
                        let (mode, sha, stage) = (it.next()?, it.next()?, it.next()?);
                        (stage == "0").then(|| format!("{} {}", mode, sha))
                    })
                    .unwrap_or_else(|| "-".to_string());
                m.push_str(&format!("I\t{}\t{}\n", entry, p));
            }
            std::fs::write(&marker, m).map_err(|e| format!("Écriture de {} impossible : {}", marker.display(), e))?;
        }
        if !to_apply.is_empty() {
            let mut args: Vec<&str> = vec!["apply", "--whitespace=nowarn"];
            args.extend(to_apply.iter().map(String::as_str));
            args.push("--");
            args.push(&file);
            let (_, err, ok) = git_raw(&git, &top, &args)?;
            if !ok {
                if !overlaps.is_empty() {
                    let gd = git_read(&git, &top, &["rev-parse", "--absolute-git-dir"]).unwrap_or_default();
                    let _ = std::fs::remove_file(PathBuf::from(gd.trim()).join(PATCH_MARKER));
                }
                return Err(format!("Échec de l'application du patch :\n{}", err.trim()));
            }
        }
        for (p, data) in &merged {
            let dest = Path::new(&top).join(p);
            std::fs::write(&dest, data).map_err(|e| format!("Écriture de {} impossible : {}", p, e))?;
        }
        // Conflits : stages 1/2/3 dans l'index (comme un merge) et fichier avec
        // marqueurs dans la copie de travail.
        let mut info: Vec<u8> = Vec::new();
        for (p, data, mode, base, ours, theirs) in &overlaps {
            info.extend_from_slice(format!("0 {}\t{}\0", "0".repeat(40), p).as_bytes());
            for (stage, blob) in [(1, base), (2, ours), (3, theirs)] {
                info.extend_from_slice(format!("{} {} {}\t{}\0", mode, blob, stage, p).as_bytes());
            }
            std::fs::write(Path::new(&top).join(p), data).map_err(|e| format!("Écriture de {} impossible : {}", p, e))?;
        }
        if !info.is_empty() {
            git_stdin(&git, &top, &["update-index", "-z", "--index-info"], &info)?;
        }
        Ok(ApplyPatchResult {
            paths,
            skipped,
            merged: merged.into_iter().map(|(p, _)| p).collect(),
            conflicts: overlaps.into_iter().map(|o| o.0).collect(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fichiers modifiés par un commit, comparé à son 1er parent (`parent` vide :
/// commit racine).
#[tauri::command]
async fn git_commit_changes(git: String, path: String, hash: String, parent: String) -> Result<Vec<GitChange>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let hash = safe_rev(&hash)?.to_string();
        let out = if parent.trim().is_empty() {
            git_read(
                &git,
                &top,
                &["-c", "core.quotepath=false", "diff-tree", "--root", "--no-commit-id", "-r", "-M", "--name-status", "-z", &hash],
            )?
        } else {
            let parent = safe_rev(&parent)?;
            git_read(&git, &top, &["-c", "core.quotepath=false", "diff", "-M", "--name-status", "-z", parent, &hash])?
        };
        // -z : "STATUT\0chemin\0" ; renommage/copie : "R050\0ancien\0nouveau\0".
        let mut changes = Vec::new();
        let mut it = out.split('\0').filter(|s| !s.is_empty());
        while let Some(st) = it.next() {
            let code = st.chars().next().unwrap_or('M');
            let (orig, file) = if code == 'R' || code == 'C' {
                (it.next().map(String::from), it.next().unwrap_or("").to_string())
            } else {
                (None, it.next().unwrap_or("").to_string())
            };
            if file.is_empty() {
                continue;
            }
            changes.push(GitChange {
                path: file,
                orig,
                status: code.to_string(),
                staged: false,
                untracked: false,
                partial: false,
            });
        }
        Ok(changes)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Les deux versions d'un fichier dans un commit, pour la comparaison côte à
/// côte : `head` = version du 1er parent (ancien chemin si renommé), `work` =
/// version du commit. None = absente (fichier ajouté / supprimé).
#[tauri::command]
async fn git_commit_file_versions(
    git: String,
    path: String,
    hash: String,
    parent: String,
    file: String,
    orig: Option<String>,
) -> Result<FileVersions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let hash = safe_rev(&hash)?.to_string();
        let before_path = orig.filter(|o| !o.is_empty()).unwrap_or_else(|| file.clone());
        let read = |spec: String| match git_raw(&git, &top, &["show", &spec]) {
            Ok((out, _, true)) => Some(out),
            _ => None,
        };
        let head = if parent.trim().is_empty() {
            None
        } else {
            read(format!("{}:{}", safe_rev(&parent)?, before_path))
        };
        let work = read(format!("{}:{}", hash, file));
        Ok(FileVersions::build(&file, head, work, false))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Diff d'un fichier dans un commit (vs 1er parent). `orig` : ancien chemin
/// d'un renommage, pour que git rapproche les deux versions.
#[tauri::command]
async fn git_commit_diff(
    git: String,
    path: String,
    hash: String,
    parent: String,
    file: String,
    orig: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        let hash = safe_rev(&hash)?.to_string();
        let mut args: Vec<String> = vec!["-c".into(), "core.quotepath=false".into()];
        if parent.trim().is_empty() {
            args.extend(["show".into(), "--format=".into(), "-M".into(), hash]);
        } else {
            args.extend(["diff".into(), "-M".into(), safe_rev(&parent)?.to_string(), hash]);
        }
        args.push("--".into());
        if let Some(o) = orig.filter(|o| !o.is_empty()) {
            args.push(o);
        }
        args.push(file);
        let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        git_read(&git, &top, &refs)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Commits d'une plage git (`git log`), récents d'abord, limités à 200.
fn log_range(git: &str, path: &str, range: &[&str]) -> Vec<CommitInfo> {
    let mut args = vec!["log", "--max-count=200", "--format=%h%x1f%s%x1f%an%x1f%cr"];
    args.extend_from_slice(range);
    git_read(git, path, &args)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let mut f = l.split('\x1f');
            Some(CommitInfo {
                hash: f.next()?.to_string(),
                subject: f.next().unwrap_or("").to_string(),
                author: f.next().unwrap_or("").to_string(),
                date: f.next().unwrap_or("").to_string(),
            })
        })
        .collect()
}

/// Détail des commits non poussés et des commits distants à récupérer.
#[tauri::command]
async fn git_outgoing(git: String, path: String) -> Result<Outgoing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let upstream = git_read(&git, &path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?
            .trim()
            .to_string();
        if upstream.is_empty() {
            // Pas de branche distante : tout ce qui n'est sur aucune branche distante.
            return Ok(Outgoing {
                upstream,
                ahead: log_range(&git, &path, &["HEAD", "--not", "--remotes"]),
                behind: Vec::new(),
            });
        }
        let (ahead, behind) = std::thread::scope(|s| {
            let b = s.spawn(|| log_range(&git, &path, &["HEAD..@{u}"]));
            let a = log_range(&git, &path, &["@{u}..HEAD"]);
            (a, b.join().unwrap_or_default())
        });
        Ok(Outgoing { upstream, ahead, behind })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_branches(git: String, path: String) -> Result<Vec<BranchInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // On liste les branches locales (refs/heads) ET distantes (refs/remotes),
        // afin d'inclure aussi les branches « stale » (présentes seulement sur le
        // remote, sans copie locale). Le format %(refname) renvoie le nom complet
        // (ex. refs/heads/main, refs/remotes/origin/feature-x) pour distinguer les
        // deux et retirer proprement le préfixe du remote.
        let out = git_read(
            &git,
            &path,
            &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"],
        )?;

        let mut branches: Vec<BranchInfo> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

        for raw in out.lines() {
            let line = raw.trim();
            if let Some(name) = line.strip_prefix("refs/heads/") {
                if !name.is_empty() && seen.insert(name.to_string()) {
                    branches.push(BranchInfo {
                        name: name.to_string(),
                        remote: false,
                    });
                }
            } else if let Some(rest) = line.strip_prefix("refs/remotes/") {
                // rest = "origin/feature-x" : on retire le nom du remote (1er
                // segment) et on ignore le pointeur symbolique origin/HEAD.
                if let Some((_, name)) = rest.split_once('/') {
                    if name != "HEAD" && !name.is_empty() && seen.insert(name.to_string()) {
                        branches.push(BranchInfo {
                            name: name.to_string(),
                            remote: true,
                        });
                    }
                }
            }
        }

        Ok(branches)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_changes(git: String, path: String) -> Result<Vec<GitChange>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // -z : entrées séparées par NUL, chemins jamais échappés ni quotés (gère
        // proprement espaces et accents). Chaque entrée vaut "XY <chemin>" ; un
        // renommage/copie ajoute une entrée NUL supplémentaire pour l'ancien nom.
        let out = git_read(
            &git,
            &path,
            // --untracked-files=all : chaque fichier non suivi est listé (et pas
            // seulement son dossier parent « dir/ »), même si la config git
            // masque les non-suivis (status.showUntrackedFiles=no).
            &["-c", "core.quotepath=false", "status", "--porcelain", "-z", "--untracked-files=all"],
        )?;
        let mut changes = Vec::new();
        let mut it = out.split('\0');
        while let Some(entry) = it.next() {
            if entry.len() < 3 {
                continue; // ignore l'entrée vide finale (NUL de fin)
            }
            let bytes = entry.as_bytes();
            let x = bytes[0] as char; // statut dans l'index
            let y = bytes[1] as char; // statut dans l'arbre de travail
            let file = entry[3..].to_string();
            // Renommage/copie : l'ancien chemin est l'entrée NUL suivante.
            let orig = if x == 'R' || x == 'C' {
                it.next().map(|s| s.to_string())
            } else {
                None
            };
            let untracked = x == '?';
            let staged = !untracked && x != ' ';
            // Conflit (DD, AU, UD, UA, DU, AA, UU) : une seule entrée, gérée par
            // la boîte « Conflits ».
            let conflict = x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D');
            // Indexé puis modifié à nouveau : deux entrées, pour que les
            // changements ultérieurs ne restent pas invisibles (et hors commit).
            if staged && y != ' ' && !conflict {
                changes.push(GitChange {
                    path: file.clone(),
                    orig,
                    status: x.to_string(),
                    staged: true,
                    untracked: false,
                    partial: true,
                });
                changes.push(GitChange {
                    path: file,
                    orig: None,
                    status: y.to_string(),
                    staged: false,
                    untracked: false,
                    partial: true,
                });
                continue;
            }
            // Code affiché : priorité à l'index, sinon l'arbre de travail.
            let sc = if untracked {
                '?'
            } else if x != ' ' {
                x
            } else {
                y
            };
            changes.push(GitChange {
                path: file,
                orig,
                status: sc.to_string(),
                staged,
                untracked,
                partial: false,
            });
        }
        Ok(changes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_diff(git: String, path: String, file: String, untracked: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if untracked {
            // Fichier non suivi : pas de version HEAD, on diffe contre /dev/null
            // (git renvoie un code non nul mais un diff exploitable sur stdout).
            // --no-index prend des chemins de fichiers : on se place à la racine.
            let top = git_toplevel(&git, &path)?;
            git_read(
                &git,
                &top.to_string_lossy(),
                &["-c", "core.quotepath=false", "diff", "--no-index", "--", "/dev/null", &file],
            )
        } else {
            // Toutes les modifications du fichier vs HEAD (indexées + non indexées).
            git_read(
                &git,
                &path,
                &["-c", "core.quotepath=false", "diff", "HEAD", "--", &top_spec(&file)],
            )
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ajoute aux arguments git les pathspecs exacts des fichiers.
fn with_files<'a>(args: &[&'a str], specs: &'a [String]) -> Vec<&'a str> {
    let mut v: Vec<&str> = args.to_vec();
    v.extend(specs.iter().map(|s| s.as_str()));
    v
}

#[tauri::command]
async fn git_stage(git: String, path: String, files: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if files.is_empty() {
            return Ok(());
        }
        let specs: Vec<String> = files.iter().map(|f| top_spec(f)).collect();
        git_run(&git, &path, &with_files(&["add", "--"], &specs))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_unstage(git: String, path: String, files: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if files.is_empty() {
            return Ok(());
        }
        // reset -q : retire de l'index sans toucher à l'arbre de travail.
        let specs: Vec<String> = files.iter().map(|f| top_spec(f)).collect();
        git_run(&git, &path, &with_files(&["reset", "-q", "HEAD", "--"], &specs))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rollback de fichiers non indexés (bouton d'une changelist) : les fichiers
/// suivis reprennent leur version de l'index (= HEAD s'ils n'y ont rien ;
/// pour un fichier partiellement indexé, seuls les changements ultérieurs sont
/// perdus) ; les fichiers non suivis sont supprimés. Irréversible.
#[tauri::command]
async fn git_rollback(git: String, path: String, tracked: Vec<String>, untracked: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !tracked.is_empty() {
            let specs: Vec<String> = tracked.iter().map(|f| top_spec(f)).collect();
            // checkout -- : restaure l'arbre de travail depuis l'index (toutes versions de git).
            git_run(&git, &path, &with_files(&["checkout", "--"], &specs))?;
        }
        if !untracked.is_empty() {
            let specs: Vec<String> = untracked.iter().map(|f| top_spec(f)).collect();
            git_run(&git, &path, &with_files(&["clean", "-f", "-q", "--"], &specs))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit(git: String, path: String, message: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Ne valide que ce qui est dans l'index (fichiers « stagés »).
        git_run(&git, &path, &["commit", "-m", &message])
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_push(git: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        match git_run(&git, &path, &["push"]) {
            Ok(out) => Ok(out),
            // Branche sans upstream : on le définit (push -u origin HEAD).
            Err(e) if e.contains("has no upstream branch") || e.contains("no upstream") => {
                git_run(&git, &path, &["push", "-u", "origin", "HEAD"])
            }
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Branche courante et branche par défaut de son remote (origin/HEAD) ; la
/// seconde est vide si elle est introuvable (pas de remote, HEAD détaché…).
fn current_and_default_branch(git: &str, path: &str) -> Result<(String, String), String> {
    let cur = git_read(git, path, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    if cur.is_empty() || cur == "HEAD" {
        return Ok((cur, String::new()));
    }
    let remote = {
        let r = git_read(git, path, &["config", &format!("branch.{cur}.remote")])?;
        let r = r.trim();
        if r.is_empty() { "origin".to_string() } else { r.to_string() }
    };
    // Référence locale origin/HEAD (posée au clone) ; sinon on interroge le remote.
    let local = git_read(git, path, &["symbolic-ref", "--short", &format!("refs/remotes/{remote}/HEAD")])?;
    let default = match local.trim().strip_prefix(&format!("{remote}/")) {
        Some(b) if !b.is_empty() => b.to_string(),
        _ => {
            let out = git_read(git, path, &["ls-remote", "--symref", &remote, "HEAD"])?;
            out.lines()
                .find_map(|l| l.strip_prefix("ref: refs/heads/"))
                .and_then(|l| l.split('\t').next())
                .unwrap_or("")
                .to_string()
        }
    };
    Ok((cur, default))
}

/// La branche courante est-elle la branche par défaut du remote (origin/HEAD) ?
/// Sert au succès « Sans filet » (push direct sur la branche par défaut).
#[tauri::command]
async fn git_on_default_branch(git: String, path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (cur, default) = current_and_default_branch(&git, &path)?;
        Ok(!default.is_empty() && default == cur)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Branche par défaut du remote de la branche courante ("" si inconnue) :
/// sert à prévenir avant un commit / push direct sur la branche principale.
#[tauri::command]
async fn git_default_branch(git: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(current_and_default_branch(&git, &path)?.1))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Pull et résolution des conflits (merge / rebase / cherry-pick)
// ---------------------------------------------------------------------------

#[tauri::command]
async fn git_pull(
    git: String,
    path: String,
    rebase: bool,
    remote: Option<String>,
    branch: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // --autostash : met de côté les modifications locales non commitées le
        // temps de la mise à jour (comme le « shelve » de JetBrains). En cas de
        // conflit, elles sont réappliquées à la fin de la fusion.
        match (remote.as_deref(), branch.as_deref()) {
            // Autre branche distante : fetch puis merge/rebase sur la ref de
            // suivi (origin/x) plutôt que `git pull origin x`, qui relit
            // FETCH_HEAD : un autre fetch concurrent (IDE, fetch de la liste
            // des branches…) peut y ajouter l'upstream marqué « à fusionner »
            // → « Cannot rebase onto multiple branches » ou fusion octopus.
            (Some(r), Some(b)) if !r.is_empty() && !b.is_empty() => {
                let fetched = git_run(&git, &path, &["fetch", r, b])?;
                let tracking = format!("refs/remotes/{}/{}", r, b);
                let out = if rebase {
                    git_run(&git, &path, &["rebase", "--autostash", &tracking])
                } else {
                    git_run(&git, &path, &["merge", "--no-edit", "--autostash", &tracking])
                };
                // La sortie du fetch précède celle de la fusion (comme en bash).
                let join = |s: String| {
                    if fetched.is_empty() {
                        s
                    } else {
                        format!("{}\n{}", fetched, s)
                    }
                };
                out.map(join).map_err(join)
            }
            // Upstream de la branche courante.
            _ => git_run(
                &git,
                &path,
                &["pull", if rebase { "--rebase" } else { "--no-rebase" }, "--autostash"],
            ),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct RemoteBranch {
    remote: String,
    name: String,
}

#[derive(Serialize)]
struct RemoteBranches {
    branches: Vec<RemoteBranch>,
    /// Upstream de la branche courante ("origin/main"), vide s'il n'y en a pas.
    upstream: String,
    /// Sortie d'erreur du fetch éventuel (réseau…), vide si OK.
    fetch_error: String,
}

/// Branches distantes (refs/remotes) connues, après un `git fetch` optionnel
/// pour que la liste reflète l'état réel du serveur.
#[tauri::command]
async fn git_remote_branches(git: String, path: String, fetch: bool) -> Result<RemoteBranches, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // --no-write-fetch-head : ce fetch d'affichage ne doit pas toucher
        // FETCH_HEAD, qu'un pull lancé en parallèle est en train d'utiliser.
        let fetch_error = if fetch {
            git_run(&git, &path, &["fetch", "--all", "--prune", "--no-write-fetch-head"])
                .err()
                .unwrap_or_default()
        } else {
            String::new()
        };
        let upstream = git_read(
            &git,
            &path,
            &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        )?;
        let refs = git_read(&git, &path, &["for-each-ref", "--format=%(refname)", "refs/remotes"])?;
        let mut branches = Vec::new();
        for raw in refs.lines() {
            let Some(rest) = raw.trim().strip_prefix("refs/remotes/") else {
                continue;
            };
            if let Some((remote, name)) = rest.split_once('/') {
                if name != "HEAD" && !name.is_empty() {
                    branches.push(RemoteBranch {
                        remote: remote.to_string(),
                        name: name.to_string(),
                    });
                }
            }
        }
        Ok(RemoteBranches {
            branches,
            upstream: upstream.trim().to_string(),
            fetch_error,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct ConflictFile {
    /// Chemin relatif à la racine du dépôt.
    path: String,
    /// Présence de la version ancêtre commune (stage 1).
    base: bool,
    /// Présence de la version « ours » (stage 2 : HEAD).
    ours: bool,
    /// Présence de la version « theirs » (stage 3 : ce qu'on fusionne).
    theirs: bool,
}

#[derive(Serialize)]
struct MergeState {
    /// "merge" | "rebase" | "cherry-pick" | "revert" | "stash" (réapplication
    /// des modifications locales en conflit, ex. après un pull --autostash) |
    /// "" (aucune opération).
    operation: String,
    /// Libellé de HEAD (stage 2).
    ours_label: String,
    /// Libellé de ce qui est fusionné (stage 3).
    theirs_label: String,
    /// Rebase : rang du commit en cours de rejeu et nombre total (0 sinon).
    step: u32,
    total: u32,
    /// Commit en cours d'application ("abc1234 sujet"), vide pour un merge.
    commit: String,
    conflicts: Vec<ConflictFile>,
}

/// Nettoie un nom de ref pour l'affichage (refs/heads/x, remotes/origin/x…).
fn short_ref(s: &str) -> String {
    let s = s.trim();
    let s = s.strip_prefix("refs/heads/").unwrap_or(s);
    let s = s.strip_prefix("refs/remotes/").unwrap_or(s);
    let s = s.strip_prefix("remotes/").unwrap_or(s);
    s.trim_end_matches("~0").to_string()
}

/// Lit un petit fichier de l'état git (MERGE_HEAD, rebase-merge/msgnum…).
fn read_trim(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string())
}

#[tauri::command]
async fn git_merge_state(git: String, path: String) -> Result<MergeState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Dossier .git (propre au worktree) et racine : l'opération en cours se
        // lit directement dans les fichiers d'état de git, sans autre process.
        let rp = git_read(&git, &path, &["rev-parse", "--absolute-git-dir", "--show-toplevel"])?;
        let mut rl = rp.lines();
        let (Some(gd), Some(top)) = (rl.next(), rl.next()) else {
            return Err("Dépôt git introuvable.".to_string());
        };
        let gd = PathBuf::from(gd.trim());
        let top = top.trim().to_string();

        // HEAD : "ref: refs/heads/x" ou un sha (HEAD détachée, ex. en rebase).
        let head = read_trim(&gd.join("HEAD")).unwrap_or_default();
        let mut ours_label = head
            .strip_prefix("ref: ")
            .map(short_ref)
            .unwrap_or_else(|| "HEAD".to_string());
        let mut theirs_label = String::new();
        let mut operation = String::new();
        let (mut step, mut total) = (0u32, 0u32);
        // Commit dont on veut le sujet, et ref à nommer pour le côté entrant / amont.
        let mut subj_of: Option<&str> = None;
        let mut name_of: Option<String> = None;

        let rb = [gd.join("rebase-merge"), gd.join("rebase-apply")]
            .into_iter()
            .find(|d| d.is_dir());
        if let Some(d) = rb {
            operation = "rebase".into();
            if let Some(onto) = read_trim(&d.join("onto")) {
                name_of = Some(onto); // l'amont (stage 2) se nomme d'après onto
            }
            if let Some(h) = read_trim(&d.join("head-name")) {
                theirs_label = short_ref(&h);
            }
            // Progression : msgnum/end (rebase-merge) ou next/last (rebase-apply).
            let num = |a: &str| read_trim(&d.join(a)).and_then(|s| s.parse().ok());
            if let (Some(s), Some(t)) = (num("msgnum"), num("end")) {
                (step, total) = (s, t);
            } else if let (Some(s), Some(t)) = (num("next"), num("last")) {
                (step, total) = (s, t);
            }
            subj_of = Some("REBASE_HEAD");
        } else if gd.join("MERGE_HEAD").is_file() {
            operation = "merge".into();
            name_of = Some("MERGE_HEAD".into());
        } else if gd.join("CHERRY_PICK_HEAD").is_file() {
            operation = "cherry-pick".into();
            subj_of = Some("CHERRY_PICK_HEAD");
        } else if gd.join("REVERT_HEAD").is_file() {
            operation = "revert".into();
            subj_of = Some("REVERT_HEAD");
        }

        // Appels restants en parallèle : fichiers en conflit, nom de ref, sujet.
        let (ls, named, commit) = std::thread::scope(|s| {
            let named = name_of.as_ref().map(|r| {
                let r = r.clone();
                let (g, t) = (&git, &top);
                s.spawn(move || git_read(g, t, &["name-rev", "--name-only", "--always", &r]))
            });
            let subj = subj_of.map(|r| {
                let (g, t) = (&git, &top);
                s.spawn(move || git_read(g, t, &["log", "-1", "--format=%h %s", r]))
            });
            let ls = git_read(&git, &top, &["-c", "core.quotepath=false", "ls-files", "-u", "-z"]);
            let named = named.and_then(|h| h.join().ok()).and_then(|r| r.ok()).unwrap_or_default();
            let subj = subj.and_then(|h| h.join().ok()).and_then(|r| r.ok()).unwrap_or_default();
            (ls, named, subj)
        });
        let ls = ls?;

        match operation.as_str() {
            "rebase" if !named.trim().is_empty() => ours_label = short_ref(&named),
            "merge" => theirs_label = short_ref(&named),
            "cherry-pick" | "revert" => {
                theirs_label = commit.split_whitespace().next().unwrap_or("").to_string()
            }
            _ => {}
        }

        // Entrées "<mode> <sha> <stage>\t<chemin>" séparées par NUL ; on
        // regroupe les stages par chemin en conservant l'ordre d'apparition.
        let mut conflicts: Vec<ConflictFile> = Vec::new();
        for entry in ls.split('\0') {
            let Some((meta, file)) = entry.split_once('\t') else {
                continue;
            };
            let stage = meta.split_whitespace().nth(2).unwrap_or("");
            let idx = match conflicts.iter().position(|c| c.path == file) {
                Some(i) => i,
                None => {
                    conflicts.push(ConflictFile {
                        path: file.to_string(),
                        base: false,
                        ours: false,
                        theirs: false,
                    });
                    conflicts.len() - 1
                }
            };
            let c = &mut conflicts[idx];
            match stage {
                "1" => c.base = true,
                "2" => c.ours = true,
                "3" => c.theirs = true,
                _ => {}
            }
        }
        // Application d'un patch en conflit (DevLauncher) : active tant qu'un de
        // ses fichiers est en conflit ou indexé (résolu, pas encore finalisé).
        if operation.is_empty() {
            if let Some(m) = read_patch_marker(&gd) {
                let specs: Vec<String> = m.index.iter().map(|(p, _)| top_spec(p)).collect();
                let pending = conflicts.iter().any(|c| m.index.iter().any(|(p, _)| p == &c.path)) || {
                    let mut args = vec!["diff", "--cached", "--quiet", "--"];
                    args.extend(specs.iter().map(String::as_str));
                    !specs.is_empty() && !git_raw(&git, &top, &args).map(|r| r.2).unwrap_or(true)
                };
                if pending {
                    operation = "patch".into();
                    ours_label = "copie de travail".into();
                    theirs_label = format!("patch {}", m.name);
                } else {
                    let _ = std::fs::remove_file(gd.join(PATCH_MARKER)); // marqueur périmé
                }
            }
        }
        // Conflits sans opération en cours : réapplication d'un stash (autostash
        // d'un pull / rebase, ou stash apply) : HEAD = à jour, stash = vos modifs.
        if operation.is_empty() && !conflicts.is_empty() {
            operation = "stash".into();
            theirs_label = "vos modifications locales".into();
        }
        Ok(MergeState {
            operation,
            ours_label,
            theirs_label,
            step,
            total,
            commit: commit.trim().to_string(),
            conflicts,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct ConflictVersions {
    base: Option<String>,
    ours: Option<String>,
    theirs: Option<String>,
    /// Contenu non textuel (binaire ou non UTF-8) : seul le choix d'un côté
    /// entier est possible.
    binary: bool,
    /// Fins de ligne CRLF dans l'arbre de travail : à restituer à l'écriture.
    crlf: bool,
}

/// Lit un stage de l'index (`git show :N:chemin`) en octets bruts. `top` est
/// la racine du dépôt (les chemins `:N:` y sont relatifs).
fn read_stage(git: &str, top: &str, stage: u8, file: &str) -> Option<Vec<u8>> {
    let spec = format!(":{}:{}", stage, file);
    match git_raw(git, top, &["show", &spec]) {
        Ok((out, _, true)) => Some(out),
        _ => None,
    }
}

/// Racine du dépôt (chemin Windows utilisable par std::fs, ex. "C:/…").
fn git_toplevel(git: &str, path: &str) -> Result<PathBuf, String> {
    let top = git_read(git, path, &["rev-parse", "--show-toplevel"])?;
    let top = top.trim();
    if top.is_empty() {
        return Err("Dépôt git introuvable.".to_string());
    }
    Ok(PathBuf::from(top))
}

#[tauri::command]
async fn git_conflict_versions(git: String, path: String, file: String) -> Result<ConflictVersions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top_s = top.to_string_lossy().into_owned();
        // Les trois versions sont lues en parallèle.
        let raw: Vec<Option<Vec<u8>>> = std::thread::scope(|s| {
            let hs: Vec<_> = (1..=3u8)
                .map(|st| {
                    let (g, t, f) = (&git, &top_s, &file);
                    s.spawn(move || read_stage(g, t, st, f))
                })
                .collect();
            hs.into_iter().map(|h| h.join().ok().flatten()).collect()
        });
        let mut binary = false;
        let mut texts: Vec<Option<String>> = Vec::new();
        for r in raw {
            texts.push(match r {
                None => None,
                Some(b) => {
                    if b.iter().take(8000).any(|&c| c == 0) {
                        binary = true;
                    }
                    match String::from_utf8(b) {
                        Ok(s) => Some(s),
                        Err(_) => {
                            binary = true;
                            Some(String::new())
                        }
                    }
                }
            });
        }
        // Style de fin de ligne : celui du fichier de travail (qui reflète
        // core.autocrlf), à défaut celui de la version locale.
        let crlf = std::fs::read(top.join(&file))
            .ok()
            .map(|b| b.windows(2).any(|w| w == b"\r\n"))
            .unwrap_or_else(|| texts[1].as_deref().map(|s| s.contains("\r\n")).unwrap_or(false));
        let mut it = texts.into_iter();
        Ok(ConflictVersions {
            base: it.next().flatten(),
            ours: it.next().flatten(),
            theirs: it.next().flatten(),
            binary,
            crlf,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Écrit le résultat de la fusion d'un fichier puis le marque résolu (git add).
#[tauri::command]
async fn git_resolve_file(git: String, path: String, file: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let target = top.join(&file);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&target, content.as_bytes()).map_err(|e| e.to_string())?;
        git_run(&git, &path, &["add", "--", &top_spec(&file)])?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Résout des fichiers en prenant un côté entier ("ours" = stage 2,
/// "theirs" = stage 3). Si ce côté a supprimé le fichier, il est supprimé.
/// Fonctionne aussi pour les binaires (aucune lecture du contenu).
#[tauri::command]
async fn git_resolve_side(git: String, path: String, files: Vec<String>, side: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (flag, stage) = match side.as_str() {
            "ours" => ("--ours", 2),
            "theirs" => ("--theirs", 3),
            _ => return Err("Côté inconnu.".to_string()),
        };
        let top = git_toplevel(&git, &path)?;
        let top = top.to_string_lossy().into_owned();
        for f in &files {
            let spec = top_spec(f);
            let (_, _, exists) = git_raw(&git, &top, &["cat-file", "-e", &format!(":{}:{}", stage, f)])?;
            if exists {
                git_run(&git, &top, &["checkout", flag, "--", &spec])?;
                git_run(&git, &top, &["add", "--", &spec])?;
            } else {
                git_run(&git, &top, &["rm", "-q", "--", &spec])?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Poursuit / annule / saute l'opération en cours (merge, rebase…).
/// `action` : "continue" | "abort" | "skip".
#[tauri::command]
async fn git_merge_action(git: String, path: String, operation: String, action: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if operation == "stash" {
            return stash_conflict_action(&git, &path, &action);
        }
        if operation == "patch" {
            return patch_conflict_action(&git, &path, &action);
        }
        let op = match operation.as_str() {
            "merge" | "rebase" | "cherry-pick" | "revert" => operation.as_str(),
            _ => return Err("Aucune opération git en cours.".to_string()),
        };
        let act = match action.as_str() {
            "continue" | "abort" | "skip" => format!("--{}", action),
            _ => return Err("Action inconnue.".to_string()),
        };
        // GIT_EDITOR=true : accepte le message proposé sans ouvrir d'éditeur.
        git_run_env(&git, &path, &[op, &act], &[("GIT_EDITOR", "true")])
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fin d'une réapplication de stash en conflit (autostash d'un pull).
/// "continue" : tous les conflits résolus → les fichiers sortent de l'index
/// (modifications locales, comme avant le pull) et l'autostash est supprimé.
/// "abort" : remet la copie de travail à HEAD ; les modifications restent dans
/// le stash (refusé si le dernier stash n'est pas l'autostash).
fn stash_conflict_action(git: &str, path: &str, action: &str) -> Result<String, String> {
    let top = git_toplevel(git, path)?;
    let top = top.to_string_lossy().into_owned();
    let unmerged = git_read(git, &top, &["ls-files", "-u"])?;
    let top_stash = git_read(git, &top, &["log", "-g", "-1", "--format=%gs", "refs/stash"]).unwrap_or_default();
    let is_autostash = top_stash.trim() == "autostash";
    match action {
        "continue" => {
            if !unmerged.trim().is_empty() {
                return Err("Il reste des fichiers en conflit.".into());
            }
            git_run(git, &top, &["reset", "-q"])?;
            if is_autostash {
                git_run(git, &top, &["stash", "drop", "-q"])?;
                Ok("Vos modifications locales ont été réappliquées.".into())
            } else {
                Ok("Conflits résolus : les fichiers restent dans vos modifications.".into())
            }
        }
        "abort" => {
            if !is_autostash {
                return Err("Le dernier stash n'est pas l'autostash du pull : annulation refusée pour ne rien perdre. Résolvez les conflits.".into());
            }
            git_run(git, &top, &["reset", "-q", "--hard", "HEAD"])?;
            Ok("Réapplication annulée : vos modifications sont conservées dans le stash (stash@{0}, « git stash pop » pour les reprendre).".into())
        }
        _ => Err("Action inconnue.".into()),
    }
}

#[derive(Serialize)]
struct FileVersions {
    /// Version committée (HEAD), None si le fichier est nouveau.
    head: Option<String>,
    /// Version de travail sur le disque, None si le fichier est supprimé.
    work: Option<String>,
    /// Contenu non textuel : pas de comparaison ligne à ligne.
    binary: bool,
    /// Fins de ligne CRLF dans le fichier de travail : à restituer à l'écriture.
    crlf: bool,
    /// Image (png, jpg…) : versions en data-URL pour un aperçu avant / après.
    head_image: Option<String>,
    work_image: Option<String>,
    /// Poids en octets de chaque version (None = absente).
    head_size: Option<u64>,
    work_size: Option<u64>,
}

impl FileVersions {
    /// Assemble les deux versions brutes : texte décodé, ou aperçu si c'est une image.
    fn build(file: &str, head: Option<Vec<u8>>, work: Option<Vec<u8>>, crlf: bool) -> Self {
        let mut binary = false;
        let head_size = head.as_ref().map(|b| b.len() as u64);
        let work_size = work.as_ref().map(|b| b.len() as u64);
        // Les images ne passent jamais par le décodage texte (un SVG reste comparé en texte).
        let mime = image_mime(file);
        let (head_image, work_image) = match mime {
            Some(m) => {
                binary = true;
                (head.as_deref().map(|b| data_url(m, b)), work.as_deref().map(|b| data_url(m, b)))
            }
            None => (None, None),
        };
        let (head, work) = if mime.is_some() {
            (head.map(|_| String::new()), work.map(|_| String::new()))
        } else {
            (head.map(|b| as_text(b, &mut binary)), work.map(|b| as_text(b, &mut binary)))
        };
        FileVersions { head, work, binary, crlf, head_image, work_image, head_size, work_size }
    }
}

/// Type MIME d'une image matricielle affichable par la WebView, d'après l'extension.
fn image_mime(file: &str) -> Option<&'static str> {
    let ext = Path::new(file).extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// Encode des octets en data-URL base64.
fn data_url(mime: &str, bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(mime.len() + 13 + bytes.len().div_ceil(3) * 4);
    out.push_str("data:");
    out.push_str(mime);
    out.push_str(";base64,");
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Décode un contenu texte ; `binary` passe à vrai s'il ne l'est pas.
fn as_text(b: Vec<u8>, binary: &mut bool) -> String {
    if b.iter().take(8000).any(|&c| c == 0) {
        *binary = true;
    }
    String::from_utf8(b).unwrap_or_else(|_| {
        *binary = true;
        String::new()
    })
}

/// Version HEAD et version de travail d'un fichier modifié (vue de
/// comparaison). `orig` : ancien chemin en cas de renommage (pour HEAD).
#[tauri::command]
async fn git_file_versions(
    git: String,
    path: String,
    file: String,
    orig: Option<String>,
    side: Option<String>,
) -> Result<FileVersions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let top_s = top.to_string_lossy().into_owned();
        let head_path = orig.filter(|o| !o.is_empty()).unwrap_or_else(|| file.clone());
        let show = |spec: String| match git_raw(&git, &top_s, &["show", &spec]) {
            Ok((out, _, true)) => Some(out),
            _ => None,
        };
        // Fichier partiellement indexé : « staged » compare HEAD ↔ index (ce que
        // prendra le commit), « unstaged » index ↔ version de travail (les
        // changements supplémentaires). Sinon : HEAD ↔ version de travail.
        let side = side.unwrap_or_default();
        if side == "staged" {
            let head = show(format!("HEAD:{}", head_path));
            let raw_index = git_raw(&git, &top_s, &["show", &format!(":{}", file)])
                .ok()
                .filter(|r| r.2)
                .map(|r| r.0);
            let crlf = raw_index
                .as_ref()
                .map(|b| b.windows(2).any(|w| w == b"\r\n"))
                .unwrap_or(false);
            return Ok(FileVersions::build(&file, head, raw_index, crlf));
        }
        let head = if side == "unstaged" {
            show(format!(":{}", file))
        } else {
            show(format!("HEAD:{}", head_path))
        };
        let raw_work = std::fs::read(top.join(&file)).ok();
        let crlf = raw_work
            .as_ref()
            .map(|b| b.windows(2).any(|w| w == b"\r\n"))
            .unwrap_or(false);
        Ok(FileVersions::build(&file, head, raw_work, crlf))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Écrit la version de travail d'un fichier (édition depuis la vue de
/// comparaison). Ne touche pas à l'index.
#[tauri::command]
async fn git_write_worktree_file(git: String, path: String, file: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git_toplevel(&git, &path)?;
        let target = top.join(&file);
        // Un fichier supprimé peut être restauré (annulation d'une suppression).
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(target, content.as_bytes()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Vérifie qu'un exécutable git fonctionne ; renvoie sa version.
#[tauri::command]
async fn check_git(git: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = std::env::temp_dir();
        let out = git_run(&git, &cwd.to_string_lossy(), &["--version"])?;
        if out.starts_with("git version") {
            Ok(out)
        } else {
            Err(format!("Ce n'est pas un exécutable git : {}", out))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Propose un chemin de git.exe : à côté du Git Bash configuré (…\Git\cmd\git.exe,
/// qui prépare lui-même son environnement), sinon dans le PATH.
#[tauri::command]
fn suggest_git_path(bash: String) -> String {
    let mut cands: Vec<PathBuf> = Vec::new();
    // …\Git\bin\bash.exe ou …\Git\usr\bin\bash.exe → racine …\Git
    let b = Path::new(bash.trim());
    for root in b.ancestors().skip(1).take(3) {
        cands.push(root.join("cmd").join("git.exe"));
        cands.push(root.join("bin").join("git.exe"));
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&paths) {
            cands.push(d.join("git.exe"));
        }
    }
    cands.push(PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"));
    cands
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Démarrage / arrêt des services
// ---------------------------------------------------------------------------

#[tauri::command]
fn start_service(
    app: AppHandle,
    id: String,
    cwd: String,
    command: String,
    bash: String,
    port: Option<u16>,
) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        if state.processes.lock().unwrap().contains_key(&id) {
            return Err("Le service est déjà démarré".to_string());
        }
    }
    push_log(&app, &id, format!("$ {}", command), "sys");

    let mut child = make_bash(&bash, &cwd, &command)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Échec du démarrage : {}", e))?;

    let pid = child.id();
    // Place le bash (et tous ses futurs descendants : npm, cmd, nest --watch,
    // node) dans un Job : c'est lui qui garantit l'arrêt complet, le parcours
    // PPID étant cassé par les process transitoires de git-bash.
    let job = winjob::Job::assign(&child).map(Arc::new);
    let stdout = child.stdout.take().ok_or("stdout indisponible")?;
    let stderr = child.stderr.take().ok_or("stderr indisponible")?;

    {
        let state = app.state::<AppState>();
        state
            .processes
            .lock()
            .unwrap()
            .insert(id.clone(), Tracked { pid, port, job });
    }
    let _ = app.emit(
        "status",
        StatusEvent {
            id: id.clone(),
            running: true,
            code: None,
        },
    );

    spawn_reader(app.clone(), id.clone(), stdout, "out");
    spawn_reader(app.clone(), id.clone(), stderr, "err");

    // Surveille la fin du process pour mettre à jour le statut.
    let app2 = app.clone();
    let id2 = id.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code());
        {
            // Le remove libère le dernier handle du job (kill-on-close) : si
            // le bash racine meurt en laissant des descendants (watcher…),
            // ils sont achevés ici au lieu de devenir des orphelins.
            let state = app2.state::<AppState>();
            state.processes.lock().unwrap().remove(&id2);
        }
        push_log(&app2, &id2, format!("● process terminé (code {:?})", code), "sys");
        let _ = app2.emit(
            "status",
            StatusEvent {
                id: id2,
                running: false,
                code,
            },
        );
    });

    Ok(())
}

#[tauri::command]
async fn stop_service(app: AppHandle, id: String) -> Result<(), String> {
    let tracked = app
        .state::<AppState>()
        .processes
        .lock()
        .unwrap()
        .get(&id)
        .cloned();
    match tracked {
        Some(t) => {
            push_log(&app, &id, "■ arrêt demandé…".to_string(), "sys");
            // Hors du thread principal : le kill (snapshot + netstat) ne doit
            // pas geler l'interface.
            tauri::async_runtime::spawn_blocking(move || {
                // Le job tue TOUT l'arbre d'un coup, y compris les branches
                // que le parcours PPID ne voit plus (nest --watch notamment).
                if let Some(job) = &t.job {
                    job.kill();
                }
                // Filets de sécurité : job indisponible, ou orphelins d'une
                // session précédente encore accrochés au port.
                let res = kill_tree(t.pid);
                if let Some(port) = t.port {
                    kill_port(port);
                }
                res
            })
            .await
            .map_err(|e| e.to_string())?
        }
        None => Err("Le service n'est pas démarré".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Actions (one-shot, attendues jusqu'à la fin → permet d'enchaîner une séquence)
// ---------------------------------------------------------------------------

#[tauri::command]
async fn run_action(
    app: AppHandle,
    run_id: String,
    target: String,
    cwd: String,
    command: String,
    bash: String,
) -> Result<i32, String> {
    push_log(&app, &target, format!("$ {}", command), "sys");

    tauri::async_runtime::spawn_blocking(move || -> Result<i32, String> {
        let mut child = make_bash(&bash, &cwd, &command)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;

        let pid = child.id();
        let job = winjob::Job::assign(&child).map(Arc::new);
        app.state::<AppState>()
            .actions
            .lock()
            .unwrap()
            .insert(run_id.clone(), ActionProc { pid, job });

        let stdout = child.stdout.take().ok_or("stdout indisponible")?;
        let stderr = child.stderr.take().ok_or("stderr indisponible")?;

        let h1 = spawn_reader(app.clone(), target.clone(), stdout, "out");
        let h2 = spawn_reader(app.clone(), target.clone(), stderr, "err");

        let wait_res = child.wait();
        let _ = h1.join();
        let _ = h2.join();

        // Retiré AVANT le `?` : sinon un échec de wait() laisserait le runId
        // orphelin dans la map des actions.
        app.state::<AppState>().actions.lock().unwrap().remove(&run_id);
        let code = wait_res.map_err(|e| e.to_string())?.code().unwrap_or(-1);

        let mark = if code == 0 { "✔" } else { "✖" };
        push_log(&app, &target, format!("{} terminé (code {})", mark, code), "sys");
        Ok(code)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Annule une action/test en cours (tue son arbre de process).
#[tauri::command]
async fn cancel_action(app: AppHandle, run_id: String) -> Result<(), String> {
    let proc = app
        .state::<AppState>()
        .actions
        .lock()
        .unwrap()
        .get(&run_id)
        .cloned();
    if let Some(p) = proc {
        tauri::async_runtime::spawn_blocking(move || {
            // Le job couvre tout l'arbre (le kill_tree seul ratait le vrai
            // npm, séparé du bash par un process transitoire déjà mort).
            if let Some(job) = &p.job {
                job.kill();
            }
            let _ = kill_tree(p.pid);
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests (npm run test) + parsing du résumé Jest
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct TestResult {
    passed: u32,
    failed: u32,
    total: u32,
    exit_code: i32,
}

/// Récupère le nombre juste avant un mot-clé ("12 passed" -> 12).
fn num_before(tokens: &[&str], keyword: &str) -> u32 {
    for (i, t) in tokens.iter().enumerate() {
        if t.starts_with(keyword) && i > 0 {
            if let Ok(n) = tokens[i - 1].parse::<u32>() {
                return n;
            }
        }
    }
    0
}

/// Parse la ligne "Tests: X failed, Y passed, Z total" de Jest.
fn parse_jest(text: &str) -> (u32, u32, u32) {
    let text = strip_ansi(text); // les chiffres peuvent être colorés
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with("Tests:") {
            let toks: Vec<&str> = l.split_whitespace().collect();
            return (
                num_before(&toks, "passed"),
                num_before(&toks, "failed"),
                num_before(&toks, "total"),
            );
        }
    }
    (0, 0, 0)
}

#[tauri::command]
async fn run_tests(
    app: AppHandle,
    run_id: String,
    target: String,
    cwd: String,
    command: String,
    bash: String,
) -> Result<TestResult, String> {
    push_log(&app, &target, format!("$ {}", command), "sys");
    tauri::async_runtime::spawn_blocking(move || -> Result<TestResult, String> {
        let mut child = make_bash(&bash, &cwd, &command)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id();
        let job = winjob::Job::assign(&child).map(Arc::new);
        app.state::<AppState>()
            .actions
            .lock()
            .unwrap()
            .insert(run_id.clone(), ActionProc { pid, job });
        let stdout = child.stdout.take().ok_or("stdout indisponible")?;
        let stderr = child.stderr.take().ok_or("stderr indisponible")?;

        let collected = std::sync::Arc::new(Mutex::new(String::new()));

        let h1 = read_stream_collect(app.clone(), target.clone(), stdout, "out", collected.clone());
        let h2 = read_stream_collect(app.clone(), target.clone(), stderr, "err", collected.clone());

        let wait_res = child.wait();
        let _ = h1.join();
        let _ = h2.join();
        app.state::<AppState>().actions.lock().unwrap().remove(&run_id);
        let code = wait_res.map_err(|e| e.to_string())?.code().unwrap_or(-1);

        let text = collected.lock().unwrap().clone();
        let (passed, failed, total) = parse_jest(&text);
        let mark = if failed == 0 && total > 0 { "✔" } else { "✖" };
        push_log(
            &app,
            &target,
            format!(
                "{} tests : {} passés, {} échoués, {} total (code {})",
                mark, passed, failed, total, code
            ),
            "sys",
        );
        Ok(TestResult {
            passed,
            failed,
            total,
            exit_code: code,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Packages : lier / délier dans le package.json d'un service
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct PkgMeta {
    name: String,
    version: String,
}

#[derive(Serialize)]
struct ServiceDep {
    id: String,
    name: String,
    path: String,
    present: bool,
    value: Option<String>,
    location: Option<String>, // "dependencies" | "devDependencies"
    linked: bool,
}

/// Lit le `name` et la `version` d'un package.json.
#[tauri::command]
async fn read_package_json(path: String) -> Result<PkgMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path).join("package.json");
        let s = std::fs::read_to_string(&p)
            .map_err(|e| format!("package.json introuvable : {}", e))?;
        let v: serde_json::Value = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        Ok(PkgMeta {
            name: v.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            version: v.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Lit le contenu brut du fichier `.env` d'un projet.
#[tauri::command]
async fn read_env(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path).join(".env");
        std::fs::read_to_string(&p).map_err(|e| format!(".env introuvable : {}", e))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Écrit le contenu du fichier `.env` d'un projet.
#[tauri::command]
async fn save_env(path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path).join(".env");
        std::fs::write(&p, content).map_err(|e| format!("écriture .env impossible : {}", e))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Une dépendance pointe-t-elle vers un dossier local (lien) plutôt que vers une
/// version publiée ? `file:<chemin absolu>` est ce que pose l'application ; les
/// autres formes couvrent les liens posés à la main ou par une ancienne version
/// (chemins relatifs, chemin absolu nu — « C:\… », « C:/… » ou « /… »).
fn is_linked_value(v: &str) -> bool {
    let abs_win = {
        let b = v.as_bytes();
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
    };
    v.starts_with("file:")
        || v.starts_with("..")
        || v.starts_with("./")
        || v.starts_with('/')
        || abs_win
        || v.contains("packages/")
}

fn dep_lookup(pkg: &Path, dep: &str) -> (bool, Option<String>, Option<String>) {
    let s = match std::fs::read_to_string(pkg) {
        Ok(s) => s,
        Err(_) => return (false, None, None),
    };
    let v: serde_json::Value = match serde_json::from_str(&s) {
        Ok(v) => v,
        Err(_) => return (false, None, None),
    };
    for loc in ["dependencies", "devDependencies"] {
        if let Some(val) = v.get(loc).and_then(|d| d.get(dep)).and_then(|x| x.as_str()) {
            return (true, Some(val.to_string()), Some(loc.to_string()));
        }
    }
    (false, None, None)
}

/// Référence d'un service transmise par l'interface (elle possède déjà la liste
/// des projets scannés) : évite de re-scanner un dossier en dur.
#[derive(Deserialize)]
struct ServiceRef {
    id: String,
    name: String,
    path: String,
}

/// Pour un package donné, indique son état dans chaque service fourni.
#[tauri::command]
async fn package_links(
    services: Vec<ServiceRef>,
    dep_name: String,
) -> Result<Vec<ServiceDep>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for svc in services {
            let pkg = Path::new(&svc.path).join("package.json");
            if !pkg.is_file() {
                continue;
            }
            let (present, value, location) = dep_lookup(&pkg, &dep_name);
            let linked = value.as_deref().map(is_linked_value).unwrap_or(false);
            out.push(ServiceDep {
                id: svc.id,
                name: svc.name,
                path: svc.path,
                present,
                value,
                location,
                linked,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Modifie la valeur d'une dépendance dans le package.json d'un service.
/// Ne fait RIEN (erreur) si la dépendance n'y est pas déclarée.
#[tauri::command]
async fn set_dep_version(
    service_path: String,
    dep_name: String,
    value: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pkg = Path::new(&service_path).join("package.json");
        let s = std::fs::read_to_string(&pkg).map_err(|e| e.to_string())?;
        let mut v: serde_json::Value = serde_json::from_str(&s).map_err(|e| e.to_string())?;

        let mut done = false;
        for loc in ["dependencies", "devDependencies"] {
            if let Some(obj) = v.get_mut(loc).and_then(|d| d.as_object_mut()) {
                if obj.contains_key(&dep_name) {
                    obj.insert(dep_name.clone(), serde_json::Value::String(value.clone()));
                    done = true;
                    break;
                }
            }
        }
        if !done {
            return Err(format!(
                "{} n'est pas présent dans le package.json — aucune modification",
                dep_name
            ));
        }

        let mut out = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
        out.push('\n');
        std::fs::write(&pkg, out).map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_logs(app: AppHandle, id: String) -> Vec<LogLine> {
    app.state::<AppState>()
        .logs
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .unwrap_or_default()
}

#[tauri::command]
fn clear_logs(app: AppHandle, id: String) {
    app.state::<AppState>().logs.lock().unwrap().remove(&id);
}

#[tauri::command]
fn running_ids(app: AppHandle) -> Vec<String> {
    app.state::<AppState>()
        .processes
        .lock()
        .unwrap()
        .keys()
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// Connexion base de données (test) : MariaDB/MySQL et PostgreSQL
// ---------------------------------------------------------------------------

/// Teste une connexion à la base d'un service. Les valeurs (host, identifiants…)
/// sont résolues côté front depuis le .env et passées ici en clair le temps du
/// test ; rien n'est stocké côté Rust. Renvoie la version du serveur si OK.
#[tauri::command]
async fn db_connect(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_connect(&host, port, &user, &password, &database),
        "mariadb" | "mysql" => my_connect(&host, port, &user, &password, &database),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Liste les tables (BASE TABLE) de la base d'un service.
#[tauri::command]
async fn db_tables(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_tables(&host, port, &user, &password, &database),
        "mariadb" | "mysql" => my_tables(&host, port, &user, &password, &database),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Métadonnées réelles d'une colonne de résultat (lues côté serveur).
#[derive(Serialize, Clone, Default)]
struct SqlColumn {
    /// Nom tel que renvoyé (alias compris).
    name: String,
    /// Type complet lisible : « character varying(255) », « int(11) unsigned »…
    full_type: String,
    /// Type de base : « varchar », « int4 »…
    base_type: String,
    /// Éditeur adapté : text, number, bool, enum, date, time, datetime.
    editor: String,
    /// Valeurs possibles d'un enum (vide sinon).
    enum_values: Vec<String>,
    /// NULL autorisé (None = inconnu : colonne calculée).
    nullable: Option<bool>,
    /// Colonne de la clé primaire de sa table d'origine.
    primary_key: bool,
    /// Table d'origine (None = expression, agrégat…), au format attendu par
    /// les commandes d'écriture (« schema.table » hors public sous Postgres).
    table: Option<String>,
    /// Nom réel de la colonne dans la table d'origine (sans alias).
    origin: Option<String>,
}

/// Clé primaire complète d'une table touchée par un résultat.
#[derive(Serialize, Clone)]
struct SqlTablePk {
    table: String,
    pk: Vec<String>,
}

/// Résultat d'une instruction exécutée par l'interpréteur SQL brut.
#[derive(Serialize, Default)]
struct SqlResult {
    /// Texte de l'instruction (Postgres ; vide sous MariaDB, découpé par le serveur).
    statement: String,
    columns: Vec<SqlColumn>,
    /// Lignes (texte ou `null`), bornées à `SQL_MAX_ROWS`.
    rows: Vec<Vec<Option<String>>>,
    /// true = l'instruction renvoie des lignes (SELECT, SHOW, RETURNING…).
    has_rows: bool,
    /// Lignes affectées (ou lues) selon le serveur.
    affected: u64,
    /// true = plus de lignes que `SQL_MAX_ROWS`, la suite est ignorée.
    truncated: bool,
    /// Clés primaires des tables d'origine des colonnes.
    tables: Vec<SqlTablePk>,
    /// Erreur de cette instruction : l'exécution s'arrête là.
    error: Option<String>,
}

const SQL_MAX_ROWS: usize = 5000;

/// Interpréteur SQL brut : exécute le script (plusieurs instructions séparées
/// par « ; » acceptées) et renvoie un résultat par instruction, typé.
#[tauri::command]
async fn db_query(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    sql: String,
) -> Result<Vec<SqlResult>, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_query(&host, port, &user, &password, &database, &sql),
        "mariadb" | "mysql" => my_query(&host, port, &user, &password, &database, &sql),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Découpe un script Postgres en instructions : « ; » hors chaînes, identifiants
/// cités, chaînes dollar ($$…$$, $tag$…$tag$) et commentaires.
fn split_sql(sql: &str) -> Vec<String> {
    let b: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let n = b.get(i + 1).copied();
        let end = if c == '-' && n == Some('-') {
            (i..b.len()).find(|&j| b[j] == '\n').unwrap_or(b.len())
        } else if c == '/' && n == Some('*') {
            (i + 2..b.len().saturating_sub(1))
                .find(|&j| b[j] == '*' && b[j + 1] == '/')
                .map(|j| j + 2)
                .unwrap_or(b.len())
        } else if c == '\'' || c == '"' {
            let mut j = i + 1;
            while j < b.len() {
                if b[j] == c && b.get(j + 1) == Some(&c) {
                    j += 2;
                } else if b[j] == c {
                    break;
                } else {
                    j += 1;
                }
            }
            (j + 1).min(b.len())
        } else if c == '$' {
            // Chaîne dollar : $tag$ … $tag$ (tag vide ou identifiant ; $1 = paramètre).
            let mut j = i + 1;
            while j < b.len() && (b[j].is_alphanumeric() || b[j] == '_') {
                j += 1;
            }
            let is_tag = j < b.len() && b[j] == '$' && !(j > i + 1 && b[i + 1].is_ascii_digit());
            if is_tag {
                let tag = &b[i..=j];
                let body = j + 1;
                (body..b.len())
                    .find(|&k| b[k..].starts_with(tag))
                    .map(|k| k + tag.len())
                    .unwrap_or(b.len())
            } else {
                i + 1
            }
        } else if c == ';' {
            out.push(std::mem::take(&mut cur));
            i += 1;
            continue;
        } else {
            i + 1
        };
        cur.extend(&b[i..end]);
        i = end;
    }
    out.push(cur);
    out.into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| {
            // Ignore les morceaux vides ou faits uniquement de commentaires.
            let mut rest = s.as_str();
            loop {
                rest = rest.trim_start();
                if let Some(r) = rest.strip_prefix("--") {
                    rest = r.split_once('\n').map(|x| x.1).unwrap_or("");
                } else if let Some(r) = rest.strip_prefix("/*") {
                    rest = r.split_once("*/").map(|x| x.1).unwrap_or("");
                } else {
                    break;
                }
            }
            !rest.is_empty()
        })
        .collect()
}

fn pg_query(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    sql: &str,
) -> Result<Vec<SqlResult>, String> {
    use postgres::SimpleQueryMessage;
    let mut client = pg_client(host, port, user, password, database)?;
    let mut out: Vec<SqlResult> = Vec::new();
    for stmt in split_sql(sql) {
        // 1) Préparation (sans exécution) : types réels des colonnes renvoyées.
        //    Un échec ici n'est pas bloquant : l'exécution dira la vraie erreur.
        let prepared = client.prepare(&stmt).ok();
        // 2) Exécution en protocole simple : valeurs en texte, telles qu'affichées
        //    par psql. Chaque instruction est validée seule (autocommit), sauf
        //    BEGIN … COMMIT explicite dans le script.
        let msgs = match client.simple_query(&stmt) {
            Ok(m) => m,
            Err(e) => {
                out.push(SqlResult {
                    statement: stmt,
                    error: Some(pg_err_msg(&e)),
                    ..Default::default()
                });
                break;
            }
        };
        let mut r = SqlResult { statement: stmt, ..Default::default() };
        let named = |names: Vec<String>| {
            names.into_iter().map(|name| SqlColumn { name, ..Default::default() }).collect()
        };
        for m in msgs {
            match m {
                SimpleQueryMessage::RowDescription(cols) => {
                    r.has_rows = true;
                    r.columns = named(cols.iter().map(|c| c.name().to_string()).collect());
                }
                SimpleQueryMessage::Row(row) => {
                    if !r.has_rows {
                        r.has_rows = true;
                        r.columns =
                            named(row.columns().iter().map(|c| c.name().to_string()).collect());
                    }
                    if r.rows.len() >= SQL_MAX_ROWS {
                        r.truncated = true;
                    } else {
                        r.rows.push((0..row.len()).map(|i| row.get(i).map(str::to_string)).collect());
                    }
                }
                SimpleQueryMessage::CommandComplete(n) => r.affected = n,
                _ => {}
            }
        }
        if r.has_rows {
            if let Some(p) = prepared.as_ref().filter(|p| p.columns().len() == r.columns.len()) {
                // Métadonnées indisponibles : le résultat reste affiché sans elles.
                let _ = pg_describe(&mut client, p, &mut r);
            }
        }
        out.push(r);
    }
    Ok(out)
}

/// Complète les colonnes d'un résultat avec leur type exact, leur nullabilité,
/// leur table/colonne d'origine et la clé primaire des tables concernées.
fn pg_describe(
    client: &mut postgres::Client,
    prepared: &postgres::Statement,
    r: &mut SqlResult,
) -> Result<(), String> {
    use postgres::types::Kind;
    let mut oids: Vec<u32> = Vec::new();
    for (col, pc) in r.columns.iter_mut().zip(prepared.columns()) {
        let ty = pc.type_();
        col.base_type = ty.name().to_string();
        col.full_type = ty.name().to_string();
        match ty.kind() {
            Kind::Enum(vals) => {
                col.editor = "enum".to_string();
                col.enum_values = vals.clone();
            }
            _ => col.editor = pg_editor(ty.name()).to_string(),
        }
        if let Some(oid) = pc.table_oid() {
            if !oids.contains(&oid) {
                oids.push(oid);
            }
        }
    }
    if oids.is_empty() {
        return Ok(());
    }
    // Toutes les colonnes des tables d'origine : type complet (typmod compris),
    // NOT NULL, appartenance à la clé primaire.
    let rows = client
        .query(
            "SELECT c.oid, n.nspname::text, c.relname::text, a.attnum, a.attname::text, \
             format_type(a.atttypid, a.atttypmod), a.attnotnull, \
             COALESCE(a.attnum = ANY(i.indkey), false) \
             FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
             LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary \
             WHERE c.oid = ANY($1)",
            &[&oids],
        )
        .map_err(|e| pg_err_msg(&e))?;
    struct Att {
        oid: u32,
        table: String,
        num: i16,
        name: String,
        full: String,
        notnull: bool,
        pk: bool,
    }
    let atts: Vec<Att> = rows
        .iter()
        .map(|row| {
            let schema: String = row.get(1);
            let rel: String = row.get(2);
            Att {
                oid: row.get(0),
                table: if schema == "public" { rel } else { format!("{schema}.{rel}") },
                num: row.get(3),
                name: row.get(4),
                full: row.get(5),
                notnull: row.get(6),
                pk: row.get(7),
            }
        })
        .collect();
    for (col, pc) in r.columns.iter_mut().zip(prepared.columns()) {
        let (Some(oid), Some(num)) = (pc.table_oid(), pc.column_id()) else { continue };
        if let Some(a) = atts.iter().find(|a| a.oid == oid && a.num == num) {
            col.full_type = a.full.clone();
            col.nullable = Some(!a.notnull);
            col.primary_key = a.pk;
            col.table = Some(a.table.clone());
            col.origin = Some(a.name.clone());
        }
    }
    for oid in oids {
        if let Some(a) = atts.iter().find(|a| a.oid == oid) {
            let pk = atts.iter().filter(|x| x.oid == oid && x.pk).map(|x| x.name.clone()).collect();
            r.tables.push(SqlTablePk { table: a.table.clone(), pk });
        }
    }
    Ok(())
}

/// Nom lisible d'un type de colonne MySQL tel que renvoyé par le protocole
/// (colonnes calculées, sans table d'origine à interroger).
fn my_wire_type(t: mysql::consts::ColumnType) -> &'static str {
    use mysql::consts::ColumnType::*;
    match t {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB
        | MYSQL_TYPE_BLOB => "text",
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => "varchar",
        MYSQL_TYPE_STRING => "char",
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_NULL => "null",
        _ => "?",
    }
}

fn my_query(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    sql: &str,
) -> Result<Vec<SqlResult>, String> {
    use mysql::consts::ColumnFlags;
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let mut out: Vec<SqlResult> = Vec::new();
    // Le serveur découpe lui-même le script (multi-statements) : les blocs
    // BEGIN … END des procédures restent intacts.
    match conn.query_iter(sql) {
        Err(e) => out.push(SqlResult { error: Some(e.to_string()), ..Default::default() }),
        Ok(mut res) => {
            while let Some(set) = res.iter() {
                let columns: Vec<SqlColumn> = set
                    .columns()
                    .as_ref()
                    .iter()
                    .map(|c| {
                        let org_table = c.org_table_str().into_owned();
                        // Écriture possible seulement dans la base courante.
                        let same_db = c.schema_str().eq_ignore_ascii_case(database);
                        let base = my_wire_type(c.column_type()).to_string();
                        SqlColumn {
                            name: c.name_str().into_owned(),
                            full_type: base.clone(),
                            base_type: base,
                            primary_key: c.flags().contains(ColumnFlags::PRI_KEY_FLAG),
                            table: Some(org_table).filter(|t| !t.is_empty() && same_db),
                            origin: Some(c.org_name_str().into_owned()).filter(|s| !s.is_empty()),
                            ..Default::default()
                        }
                    })
                    .collect();
                let has_rows = !columns.is_empty();
                // Instruction sans lignes : le paquet OK (lignes affectées) est déjà lu.
                let affected = if has_rows { 0 } else { set.affected_rows() };
                let mut r = SqlResult { columns, has_rows, affected, ..Default::default() };
                for row in set {
                    let row = match row {
                        Ok(row) => row,
                        Err(e) => {
                            // Instruction en échec : on garde les résultats précédents.
                            r.error = Some(e.to_string());
                            break;
                        }
                    };
                    if has_rows {
                        r.affected += 1;
                    }
                    if r.rows.len() >= SQL_MAX_ROWS {
                        r.truncated = true;
                        continue;
                    }
                    r.rows.push((0..row.len()).map(|i| my_value_to_string(row.as_ref(i))).collect());
                }
                let failed = r.error.is_some();
                out.push(r);
                if failed {
                    break;
                }
            }
        }
    }
    // Métadonnées réelles des tables d'origine (type complet, NULL, clé primaire).
    let mut tables: Vec<String> = Vec::new();
    for c in out.iter().flat_map(|r| &r.columns) {
        if let Some(t) = &c.table {
            if !tables.contains(t) {
                tables.push(t.clone());
            }
        }
    }
    // (TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY)
    type Meta = (String, String, String, String, String, String);
    let mut meta: Vec<Meta> = Vec::new();
    for t in &tables {
        let rows: Vec<Meta> = conn
            .exec(
                "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
                (t,),
            )
            .unwrap_or_default();
        meta.extend(rows);
    }
    for r in &mut out {
        for c in &mut r.columns {
            let found = match (&c.table, &c.origin) {
                (Some(t), Some(o)) => meta
                    .iter()
                    .find(|m| m.0.eq_ignore_ascii_case(t) && m.1.eq_ignore_ascii_case(o)),
                _ => None,
            };
            match found {
                Some((_, _, dt, ct, nullable, key)) => {
                    c.base_type = dt.clone();
                    c.full_type = ct.clone();
                    c.editor = my_editor(dt, ct);
                    c.enum_values = if dt == "enum" { parse_mysql_enum(ct) } else { vec![] };
                    c.nullable = Some(nullable.eq_ignore_ascii_case("YES"));
                    c.primary_key = key == "PRI";
                }
                None => {
                    // Colonne calculée (ou table hors base courante) : lecture seule.
                    c.editor = my_editor(&c.base_type, &c.full_type);
                    c.table = None;
                }
            }
        }
        let mut seen: Vec<String> = Vec::new();
        for c in &r.columns {
            if let Some(t) = &c.table {
                if !seen.contains(t) {
                    seen.push(t.clone());
                }
            }
        }
        r.tables = seen
            .into_iter()
            .map(|t| {
                let pk = meta
                    .iter()
                    .filter(|m| m.0.eq_ignore_ascii_case(&t) && m.5 == "PRI")
                    .map(|m| m.1.clone())
                    .collect();
                SqlTablePk { table: t, pk }
            })
            .collect();
    }
    Ok(out)
}

/// Message d'erreur Postgres lisible : le `Display` de l'erreur ne dit que
/// « db error », le vrai message SQL se trouve dans `as_db_error()`.
fn pg_err_msg(e: &postgres::Error) -> String {
    match e.as_db_error() {
        Some(db) => {
            let mut s = db.message().to_string();
            if let Some(detail) = db.detail() {
                s.push_str(" — ");
                s.push_str(detail);
            }
            if let Some(hint) = db.hint() {
                s.push_str(" (");
                s.push_str(hint);
                s.push(')');
            }
            s
        }
        None => e.to_string(),
    }
}

fn pg_client(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<postgres::Client, String> {
    use postgres::{Config as PgConfig, NoTls};
    let mut cfg = PgConfig::new();
    cfg.host(host)
        .port(port)
        .user(user)
        .dbname(database)
        .connect_timeout(std::time::Duration::from_secs(5));
    if !password.is_empty() {
        cfg.password(password);
    }
    cfg.connect(NoTls)
        .map_err(|e| format!("Connexion PostgreSQL échouée : {}", pg_err_msg(&e)))
}

fn my_conn(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<mysql::Conn, String> {
    use mysql::{Conn, OptsBuilder};
    let opts = OptsBuilder::new()
        .ip_or_hostname(Some(host.to_string()))
        .tcp_port(port)
        .user(Some(user.to_string()))
        .pass(Some(password.to_string()))
        .db_name(Some(database.to_string()))
        .tcp_connect_timeout(Some(std::time::Duration::from_secs(5)));
    Conn::new(opts).map_err(|e| format!("Connexion MariaDB échouée : {e}"))
}

fn pg_connect(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<String, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let row = client
        .query_one("SELECT version()", &[])
        .map_err(|e| format!("Connecté mais requête échouée : {e}"))?;
    Ok(row.get::<_, String>(0))
}

fn pg_tables(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<String>, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let rows = client
        .query(
            "SELECT table_schema, table_name FROM information_schema.tables \
             WHERE table_type = 'BASE TABLE' \
             AND table_schema NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY table_schema, table_name",
            &[],
        )
        .map_err(|e| format!("Lecture des tables échouée : {e}"))?;
    Ok(rows
        .iter()
        .map(|r| {
            let schema: String = r.get(0);
            let name: String = r.get(1);
            if schema == "public" {
                name
            } else {
                format!("{schema}.{name}")
            }
        })
        .collect())
}

fn my_connect(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<String, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let version: Option<String> = conn
        .query_first("SELECT VERSION()")
        .map_err(|e| format!("Connecté mais requête échouée : {e}"))?;
    Ok(version.unwrap_or_else(|| "MariaDB/MySQL".to_string()))
}

fn my_tables(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<String>, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let tables: Vec<String> = conn
        .query("SHOW TABLES")
        .map_err(|e| format!("Lecture des tables échouée : {e}"))?;
    Ok(tables)
}

/// Référence de clé étrangère : table + colonne cibles.
#[derive(Serialize, Clone)]
struct FkRef {
    table: String,
    column: String,
}

#[derive(Serialize)]
struct TableData {
    columns: Vec<String>,
    /// Type SQL de chaque colonne (aligné sur `columns`) : ex. "int4", "varchar".
    types: Vec<String>,
    /// Éditeur adapté par colonne : "text", "number", "bool" ou "enum".
    editors: Vec<String>,
    /// Valeurs possibles par colonne enum (vide sinon), aligné sur `columns`.
    enums: Vec<Vec<String>>,
    /// Colonne obligatoire à l'insertion (NOT NULL, sans défaut ni auto-généré).
    required: Vec<bool>,
    /// Clé étrangère par colonne (None sinon), aligné sur `columns`.
    fks: Vec<Option<FkRef>>,
    /// Chaque cellule est une chaîne, ou `null` pour un NULL SQL.
    rows: Vec<Vec<Option<String>>>,
}

/// Catégorie de comparaison déduite du type SQL de la colonne : pilote la façon
/// de comparer dans le filtre (numérique, booléen, ou texte lexicographique).
#[derive(Clone, Copy, PartialEq)]
enum ColKind {
    Num,
    Bool,
    Text,
}

#[derive(Clone)]
struct ColInfo {
    name: String,
    kind: ColKind,
}

fn pg_kind(type_name: &str) -> ColKind {
    match type_name {
        "int2" | "int4" | "int8" | "float4" | "float8" | "numeric" | "money" | "oid" => ColKind::Num,
        "bool" => ColKind::Bool,
        _ => ColKind::Text,
    }
}

/// Éditeur adapté au type Postgres (piloté par le nom du type SQL).
fn pg_editor(type_name: &str) -> &'static str {
    match type_name {
        "int2" | "int4" | "int8" | "float4" | "float8" | "numeric" | "money" | "oid" => "number",
        "bool" => "bool",
        "date" => "date",
        "time" | "timetz" => "time",
        "timestamp" | "timestamptz" => "datetime",
        _ => "text",
    }
}

/// Catégorie de comparaison MySQL à partir du DATA_TYPE d'information_schema.
fn my_kind_dt(data_type: &str) -> ColKind {
    match data_type {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal"
        | "numeric" | "float" | "double" | "year" | "bit" => ColKind::Num,
        _ => ColKind::Text,
    }
}

/// Éditeur MySQL adapté au type. `tinyint(1)` → booléen ; `enum` → liste.
fn my_editor(data_type: &str, column_type: &str) -> String {
    match data_type {
        "tinyint" if column_type.eq_ignore_ascii_case("tinyint(1)") => "bool",
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal"
        | "numeric" | "float" | "double" | "year" | "bit" => "number",
        "enum" => "enum",
        "date" => "date",
        "time" => "time",
        "datetime" | "timestamp" => "datetime",
        _ => "text",
    }
    .to_string()
}

/// Extrait les valeurs d'un type enum MySQL (« enum('a','b','c') »).
fn parse_mysql_enum(column_type: &str) -> Vec<String> {
    let start = match column_type.find('(') {
        Some(i) => i + 1,
        None => return vec![],
    };
    let end = column_type.rfind(')').unwrap_or(column_type.len());
    let chars: Vec<char> = column_type[start..end].chars().collect();
    let mut vals = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i] == ',' || chars[i].is_whitespace()) {
            i += 1;
        }
        if i >= chars.len() || chars[i] != '\'' {
            break;
        }
        i += 1;
        let mut s = String::new();
        loop {
            if i >= chars.len() {
                break;
            }
            if chars[i] == '\'' {
                if i + 1 < chars.len() && chars[i + 1] == '\'' {
                    s.push('\'');
                    i += 2;
                    continue;
                }
                i += 1;
                break;
            }
            s.push(chars[i]);
            i += 1;
        }
        vals.push(s);
    }
    vals
}

// ---------------------------------------------------------------------------
// Filtre simple → clause WHERE paramétrée
//
// Grammaire (mots-clés insensibles à la casse) :
//   filtre    := condition ( (AND|OR) condition )*
//   condition := col = valeur | col (!=|<>) valeur | col LIKE valeur
//              | col [NOT] IN ( valeur, ... ) | col IS [NOT] NULL
//   valeur    := nombre | 'texte' | "texte" | true | false | mot
//
// Sécurité : les noms de colonnes sont validés contre les colonnes réelles de
// la table (liste blanche) ; toutes les valeurs sont liées en paramètres.
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum FDriver {
    Pg,
    My,
}

enum Tok {
    Ident(String),
    Num(String),
    Str(String),
    Op(String),
}

fn ftokenize(s: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = s.chars().collect();
    let mut toks = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '\'' || c == '"' {
            let quote = c;
            i += 1;
            let mut val = String::new();
            loop {
                if i >= chars.len() {
                    return Err("Chaîne non terminée".into());
                }
                let ch = chars[i];
                if ch == quote {
                    if i + 1 < chars.len() && chars[i + 1] == quote {
                        val.push(quote);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                val.push(ch);
                i += 1;
            }
            toks.push(Tok::Str(val));
            continue;
        }
        if c.is_ascii_digit()
            || ((c == '-' || c == '+' || c == '.')
                && i + 1 < chars.len()
                && chars[i + 1].is_ascii_digit())
        {
            let mut num = String::new();
            if c == '-' || c == '+' {
                num.push(c);
                i += 1;
            }
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                num.push(chars[i]);
                i += 1;
            }
            toks.push(Tok::Num(num));
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let mut id = String::new();
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                id.push(chars[i]);
                i += 1;
            }
            toks.push(Tok::Ident(id));
            continue;
        }
        match c {
            '=' | '(' | ')' | ',' => {
                toks.push(Tok::Op(c.to_string()));
                i += 1;
            }
            '!' if i + 1 < chars.len() && chars[i + 1] == '=' => {
                toks.push(Tok::Op("!=".into()));
                i += 2;
            }
            '<' => {
                let n = chars.get(i + 1).copied();
                if n == Some('>') {
                    toks.push(Tok::Op("<>".into()));
                    i += 2;
                } else if n == Some('=') {
                    toks.push(Tok::Op("<=".into()));
                    i += 2;
                } else {
                    toks.push(Tok::Op("<".into()));
                    i += 1;
                }
            }
            '>' => {
                if chars.get(i + 1).copied() == Some('=') {
                    toks.push(Tok::Op(">=".into()));
                    i += 2;
                } else {
                    toks.push(Tok::Op(">".into()));
                    i += 1;
                }
            }
            _ => return Err(format!("Caractère inattendu : « {c} »")),
        }
    }
    Ok(toks)
}

enum FVal {
    Num(String),
    Str(String),
    Bool(bool),
}

fn fparse_value(tok: Option<&Tok>) -> Result<FVal, String> {
    match tok {
        Some(Tok::Num(s)) => Ok(FVal::Num(s.clone())),
        Some(Tok::Str(s)) => Ok(FVal::Str(s.clone())),
        Some(Tok::Ident(id)) if id.eq_ignore_ascii_case("true") => Ok(FVal::Bool(true)),
        Some(Tok::Ident(id)) if id.eq_ignore_ascii_case("false") => Ok(FVal::Bool(false)),
        Some(Tok::Ident(id)) => Ok(FVal::Str(id.clone())),
        _ => Err("Valeur attendue".into()),
    }
}

// Rend un paramètre lié en texte. Les booléens sont normalisés selon le pilote
// et le type de colonne : 'true'/'false' pour un booléen Postgres, sinon 1/0.
fn render_param(driver: FDriver, kind: ColKind, v: FVal) -> String {
    match v {
        FVal::Num(s) | FVal::Str(s) => s,
        FVal::Bool(b) => match (driver, kind) {
            (FDriver::Pg, ColKind::Bool) | (FDriver::Pg, ColKind::Text) => {
                if b { "true" } else { "false" }.to_string()
            }
            _ => if b { "1" } else { "0" }.to_string(),
        },
    }
}

fn fresolve_col(columns: &[ColInfo], name: &str) -> Result<ColInfo, String> {
    columns
        .iter()
        .find(|c| c.name.eq_ignore_ascii_case(name))
        .cloned()
        .ok_or_else(|| format!("Colonne inconnue : « {name} »"))
}

fn fquote_col(driver: FDriver, col: &str) -> String {
    match driver {
        FDriver::Pg => format!("\"{}\"", col.replace('"', "\"\"")),
        FDriver::My => format!("`{}`", col.replace('`', "``")),
    }
}

fn fcast_col(driver: FDriver, col: &str) -> String {
    match driver {
        FDriver::Pg => format!("\"{}\"::text", col.replace('"', "\"\"")),
        FDriver::My => format!("CAST(`{}` AS CHAR)", col.replace('`', "``")),
    }
}

fn fplaceholder(driver: FDriver, n: usize) -> String {
    match driver {
        FDriver::Pg => format!("${n}"),
        FDriver::My => "?".into(),
    }
}

/// Expression du paramètre lié selon le type de colonne. Le paramètre est
/// toujours envoyé en texte (le driver sérialise une `String`) ; côté Postgres
/// on le force en texte avant de le caster (`($1::text)::numeric`), sinon
/// Postgres infère le type du paramètre depuis le cast et rejette la String
/// (« error serializing parameter »).
fn fplaceholder_expr(driver: FDriver, kind: ColKind, n: usize) -> String {
    let ph = fplaceholder(driver, n);
    match (driver, kind) {
        (FDriver::Pg, ColKind::Num) => format!("({ph}::text)::numeric"),
        (FDriver::Pg, ColKind::Bool) => format!("({ph}::text)::boolean"),
        _ => ph,
    }
}

/// Membre gauche d'une comparaison : la colonne native pour num/bool (comparaison
/// typée, donc correcte pour l'ordre), ou castée en texte pour le reste.
fn fcmp_lhs(driver: FDriver, col: &ColInfo) -> String {
    match col.kind {
        ColKind::Num | ColKind::Bool => fquote_col(driver, &col.name),
        ColKind::Text => fcast_col(driver, &col.name),
    }
}

/// Le token en position `i` est-il l'un des mots-clés donnés (casse ignorée) ?
/// Sert à distinguer « NOT IN » de « NOT LIKE » avant d'entrer dans la branche.
fn fkw_at(toks: &[Tok], i: usize, kws: &[&str]) -> bool {
    matches!(toks.get(i), Some(Tok::Ident(k)) if kws.iter().any(|w| k.eq_ignore_ascii_case(w)))
}

/// Construit la clause WHERE (sans le mot « WHERE ») et les paramètres liés.
/// La comparaison est choisie d'après le type SQL de la colonne (`ColInfo`) :
/// numérique/booléen → comparaison typée (ordre correct), texte → lexicographique.
/// Filtre vide → ("", []).
fn build_where(
    columns: &[ColInfo],
    filter: &str,
    driver: FDriver,
) -> Result<(String, Vec<String>), String> {
    let toks = ftokenize(filter)?;
    if toks.is_empty() {
        return Ok((String::new(), vec![]));
    }
    let mut sql = String::new();
    let mut params: Vec<String> = Vec::new();
    let mut p = 0usize;
    // Ajoute « lhs op $n[cast] » avec le paramètre lié (valeur → texte).
    let push_binary =
        |sql: &mut String, params: &mut Vec<String>, col: &ColInfo, op: &str, v: FVal| {
            params.push(render_param(driver, col.kind, v));
            let ph = fplaceholder_expr(driver, col.kind, params.len());
            sql.push_str(&fcmp_lhs(driver, col));
            sql.push(' ');
            sql.push_str(op);
            sql.push(' ');
            sql.push_str(&ph);
        };
    loop {
        let col_name = match toks.get(p) {
            Some(Tok::Ident(s)) => s.clone(),
            _ => return Err("Nom de colonne attendu".into()),
        };
        let col = fresolve_col(columns, &col_name)?;
        p += 1;
        match toks.get(p) {
            Some(Tok::Ident(kw)) if kw.eq_ignore_ascii_case("is") => {
                p += 1;
                let mut not = false;
                if let Some(Tok::Ident(n)) = toks.get(p) {
                    if n.eq_ignore_ascii_case("not") {
                        not = true;
                        p += 1;
                    }
                }
                match toks.get(p) {
                    Some(Tok::Ident(nl)) if nl.eq_ignore_ascii_case("null") => p += 1,
                    _ => return Err("NULL attendu après IS".into()),
                }
                sql.push_str(&fquote_col(driver, &col.name));
                sql.push_str(if not { " IS NOT NULL" } else { " IS NULL" });
            }
            Some(Tok::Ident(kw))
                if kw.eq_ignore_ascii_case("in")
                    || (kw.eq_ignore_ascii_case("not") && fkw_at(&toks, p + 1, &["in"])) =>
            {
                let is_not = kw.eq_ignore_ascii_case("not");
                p += 1;
                if is_not {
                    p += 1; // le « IN » qui suit le NOT (vérifié par la garde)
                }
                match toks.get(p) {
                    Some(Tok::Op(o)) if o == "(" => p += 1,
                    _ => return Err("« ( » attendu après IN".into()),
                }
                let mut placeholders = Vec::new();
                loop {
                    let v = fparse_value(toks.get(p))?;
                    p += 1;
                    params.push(render_param(driver, col.kind, v));
                    placeholders.push(fplaceholder_expr(driver, col.kind, params.len()));
                    match toks.get(p) {
                        Some(Tok::Op(o)) if o == "," => p += 1,
                        Some(Tok::Op(o)) if o == ")" => {
                            p += 1;
                            break;
                        }
                        _ => return Err("« , » ou « ) » attendu dans IN".into()),
                    }
                }
                sql.push_str(&fcmp_lhs(driver, &col));
                sql.push_str(if is_not { " NOT IN (" } else { " IN (" });
                sql.push_str(&placeholders.join(", "));
                sql.push(')');
            }
            Some(Tok::Ident(kw))
                if kw.eq_ignore_ascii_case("like")
                    || kw.eq_ignore_ascii_case("ilike")
                    || (kw.eq_ignore_ascii_case("not")
                        && fkw_at(&toks, p + 1, &["like", "ilike"])) =>
            {
                let is_not = kw.eq_ignore_ascii_case("not");
                if is_not {
                    p += 1; // on passe au LIKE / ILIKE (vérifié par la garde)
                }
                let insensitive = fkw_at(&toks, p, &["ilike"]);
                p += 1;
                let v = fparse_value(toks.get(p))?;
                p += 1;
                // LIKE : toujours sur la représentation texte.
                params.push(match v {
                    FVal::Num(s) | FVal::Str(s) => s,
                    FVal::Bool(b) => if b { "true" } else { "false" }.to_string(),
                });
                let lhs = fcast_col(driver, &col.name);
                let ph = fplaceholder(driver, params.len());
                // ILIKE (insensible à la casse) est natif sous Postgres. MySQL /
                // MariaDB ne le connaît pas — son LIKE suit la collation de la
                // colonne, insensible à la casse le plus souvent mais pas
                // toujours : on met les deux côtés en minuscules pour que le
                // résultat soit le même quelle que soit la collation.
                if insensitive && matches!(driver, FDriver::My) {
                    sql.push_str(&format!("LOWER({lhs})"));
                    sql.push_str(if is_not { " NOT LIKE " } else { " LIKE " });
                    sql.push_str(&format!("LOWER({ph})"));
                } else {
                    sql.push_str(&lhs);
                    sql.push_str(match (insensitive, is_not) {
                        (true, true) => " NOT ILIKE ",
                        (true, false) => " ILIKE ",
                        (false, true) => " NOT LIKE ",
                        (false, false) => " LIKE ",
                    });
                    sql.push_str(&ph);
                }
            }
            Some(Tok::Op(o))
                if matches!(o.as_str(), "=" | "!=" | "<>" | "<" | "<=" | ">" | ">=") =>
            {
                let op = if o == "!=" { "<>" } else { o.as_str() };
                p += 1;
                let v = fparse_value(toks.get(p))?;
                p += 1;
                push_binary(&mut sql, &mut params, &col, op, v);
            }
            _ => {
                return Err(
                    "Opérateur attendu : =, !=, <, <=, >, >=, IN, NOT IN, LIKE, ILIKE, \
                     NOT LIKE, NOT ILIKE ou IS [NOT] NULL"
                        .into(),
                )
            }
        }
        match toks.get(p) {
            None => break,
            Some(Tok::Ident(kw)) if kw.eq_ignore_ascii_case("and") => {
                sql.push_str(" AND ");
                p += 1;
            }
            Some(Tok::Ident(kw)) if kw.eq_ignore_ascii_case("or") => {
                sql.push_str(" OR ");
                p += 1;
            }
            _ => return Err("AND / OR attendu entre les conditions".into()),
        }
    }
    Ok((sql, params))
}

/// Lit les premières lignes d'une table (bornées par `limit`). Les valeurs sont
/// renvoyées sous forme de texte (cast en base) pour un affichage uniforme.
#[tauri::command]
async fn db_table_rows(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
    limit: u32,
    offset: u32,
    filter: String,
    order_by: Option<String>,
    order_dir: Option<String>,
) -> Result<TableData, String> {
    let limit = limit.clamp(1, 100_000);
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_table_rows(
            &host, port, &user, &password, &database, &table, limit, offset, &filter, &order_by,
            &order_dir,
        ),
        "mariadb" | "mysql" => my_table_rows(
            &host, port, &user, &password, &database, &table, limit, offset, &filter, &order_by,
            &order_dir,
        ),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Construit la clause `ORDER BY` sécurisée : la colonne demandée doit exister
/// dans `cols` (comparaison exacte sur le nom) sinon elle est ignorée. Renvoie
/// « » si aucun tri valide.
///
/// Postgres : la colonne est **qualifiée par la table** (`table."col"`). Sans
/// cela, `ORDER BY "col"` se lierait à la colonne de sortie du SELECT — qui est
/// castée en `::text` pour l'affichage — et trierait donc tout façon chaîne
/// (1, 10, 100…), y compris les colonnes numériques. La qualification force la
/// liaison sur la vraie colonne typée.
///
/// Tri « naturel » des colonnes textuelles : une colonne de type caractère peut
/// contenir des nombres (« 1 », « 2 », « 11 »). Un ORDER BY brut les classerait
/// façon chaîne (1, 11, 2). Pour ces colonnes, on trie d'abord par valeur
/// numérique quand le contenu est un nombre, puis par texte en repli — les
/// colonnes déjà numériques/booléennes/dates gardent leur tri natif.
fn build_order_by(
    cols: &[ColInfo],
    order_by: &Option<String>,
    order_dir: &Option<String>,
    driver: FDriver,
    table_ref: &str,
) -> String {
    let col = match order_by {
        Some(c) => match cols.iter().find(|x| &x.name == c) {
            Some(ci) => ci,
            None => return String::new(),
        },
        None => return String::new(),
    };
    let dir = match order_dir.as_deref() {
        Some(d) if d.eq_ignore_ascii_case("desc") => "DESC",
        _ => "ASC",
    };
    let is_text = matches!(col.kind, ColKind::Text);
    match driver {
        FDriver::Pg => {
            // Référence qualifiée : {table}."col" → vraie colonne typée.
            let q = format!("{table_ref}.\"{}\"", col.name.replace('"', "\"\""));
            if is_text {
                // Cast en texte avant le test : sûr même pour un type non-texte
                // rangé en catégorie « texte » (dates, uuid…), qui retombent
                // alors sur un tri lexicographique (chronologique pour l'ISO).
                format!(
                    " ORDER BY CASE WHEN {q}::text ~ '^[[:space:]]*-?[0-9]+([.][0-9]+)?[[:space:]]*$' \
                     THEN ({q}::text)::numeric END {dir} NULLS LAST, {q}::text {dir}"
                )
            } else {
                format!(" ORDER BY {q} {dir}")
            }
        }
        FDriver::My => {
            // MySQL fait « SELECT * » (pas de cast) : la vraie colonne est déjà
            // référencée, pas besoin de qualifier.
            let q = format!("`{}`", col.name.replace('`', "``"));
            if is_text {
                // « col + 0 » convertit les chaînes numériques en nombre
                // (non numérique → 0), puis départage par texte.
                format!(" ORDER BY ({q} + 0) {dir}, {q} {dir}")
            } else {
                format!(" ORDER BY {q} {dir}")
            }
        }
    }
}

/// Qualifie un nom de table Postgres (« schema.name » ou « name ») en identifiant
/// cité, avec échappement des guillemets — évite toute injection via le nom.
fn pg_qualify(table: &str) -> String {
    let quote = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    match table.split_once('.') {
        Some((schema, name)) => format!("{}.{}", quote(schema), quote(name)),
        None => quote(table),
    }
}

#[allow(clippy::too_many_arguments)]
fn pg_table_rows(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    limit: u32,
    offset: u32,
    filter: &str,
    order_by: &Option<String>,
    order_dir: &Option<String>,
) -> Result<TableData, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let qualified = pg_qualify(table);
    // 1) Noms de colonnes (dans l'ordre) via un statement préparé « vide ».
    let stmt = client
        .prepare(&format!("SELECT * FROM {qualified} LIMIT 0"))
        .map_err(|e| format!("Table introuvable : {}", pg_err_msg(&e)))?;
    let cols_info: Vec<ColInfo> = stmt
        .columns()
        .iter()
        .map(|c| ColInfo {
            name: c.name().to_string(),
            kind: pg_kind(c.type_().name()),
        })
        .collect();
    let types: Vec<String> = stmt.columns().iter().map(|c| c.type_().name().to_string()).collect();
    // Éditeurs + valeurs enum (les enums Postgres exposent leurs variantes).
    let mut editors: Vec<String> = Vec::new();
    let mut enums: Vec<Vec<String>> = Vec::new();
    for c in stmt.columns() {
        match c.type_().kind() {
            postgres::types::Kind::Enum(vals) => {
                editors.push("enum".to_string());
                enums.push(vals.clone());
            }
            _ => {
                editors.push(pg_editor(c.type_().name()).to_string());
                enums.push(vec![]);
            }
        }
    }
    let columns: Vec<String> = cols_info.iter().map(|c| c.name.clone()).collect();
    // Colonnes obligatoires : NOT NULL, sans défaut, non-identity (serial inclus,
    // car ils ont un défaut nextval).
    let req_rows = client
        .query(
            "SELECT a.attname, a.attnotnull, \
             (pg_get_expr(d.adbin, d.adrelid) IS NOT NULL) AS has_default, \
             (a.attidentity <> '') AS is_identity \
             FROM pg_attribute a \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE a.attrelid = ($1::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture des contraintes échouée : {}", pg_err_msg(&e)))?;
    let mut req_map: HashMap<String, bool> = HashMap::new();
    for r in &req_rows {
        let name: String = r.get(0);
        let notnull: bool = r.get(1);
        let has_default: bool = r.get(2);
        let is_identity: bool = r.get(3);
        req_map.insert(name.to_lowercase(), notnull && !has_default && !is_identity);
    }
    let required: Vec<bool> =
        columns.iter().map(|c| *req_map.get(&c.to_lowercase()).unwrap_or(&false)).collect();
    // Clés étrangères (mono-colonne) : colonne → table.colonne cibles.
    let fk_rows = client
        .query(
            "SELECT a.attname, ns.nspname, cl.relname, af.attname \
             FROM pg_constraint c \
             JOIN pg_class cl ON cl.oid = c.confrelid \
             JOIN pg_namespace ns ON ns.oid = cl.relnamespace \
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] \
             JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = c.confkey[1] \
             WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1 \
             AND c.conrelid = ($1::text)::regclass",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture des clés étrangères échouée : {}", pg_err_msg(&e)))?;
    let mut fk_map: HashMap<String, FkRef> = HashMap::new();
    for r in &fk_rows {
        let col: String = r.get(0);
        let fschema: String = r.get(1);
        let ftable: String = r.get(2);
        let fcol: String = r.get(3);
        let table = if fschema == "public" { ftable } else { format!("{fschema}.{ftable}") };
        fk_map.insert(col.to_lowercase(), FkRef { table, column: fcol });
    }
    let fks: Vec<Option<FkRef>> =
        columns.iter().map(|c| fk_map.get(&c.to_lowercase()).cloned()).collect();
    if columns.is_empty() {
        return Ok(TableData { columns, types, editors, enums, required, fks, rows: vec![] });
    }
    // 2) Valeurs castées en texte : lecture uniforme quel que soit le type.
    let cols_sql = columns
        .iter()
        .map(|c| format!("\"{}\"::text", c.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(", ");
    let (where_sql, params) = build_where(&cols_info, filter, FDriver::Pg)?;
    let where_clause = if where_sql.is_empty() {
        String::new()
    } else {
        format!(" WHERE {where_sql}")
    };
    let order_clause = build_order_by(&cols_info, order_by, order_dir, FDriver::Pg, &qualified);
    let sql = format!(
        "SELECT {cols_sql} FROM {qualified}{where_clause}{order_clause} LIMIT {limit} OFFSET {offset}"
    );
    let param_refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
        params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
    let rows = client
        .query(&sql, &param_refs)
        .map_err(|e| format!("Lecture échouée : {}", pg_err_msg(&e)))?;
    let data = rows
        .iter()
        .map(|r| (0..columns.len()).map(|i| r.get::<_, Option<String>>(i)).collect())
        .collect();
    Ok(TableData { columns, types, editors, enums, required, fks, rows: data })
}

fn my_value_to_string(v: Option<&mysql::Value>) -> Option<String> {
    use mysql::Value;
    match v? {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::Int(i) => Some(i.to_string()),
        Value::UInt(u) => Some(u.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Double(d) => Some(d.to_string()),
        Value::Date(y, mo, d, h, mi, s, us) => {
            let frac = if *us > 0 { format!(".{us:06}") } else { String::new() };
            Some(format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}{frac}"))
        }
        Value::Time(neg, days, h, mi, s, us) => {
            let sign = if *neg { "-" } else { "" };
            let hours = *days * 24 + u32::from(*h);
            let frac = if *us > 0 { format!(".{us:06}") } else { String::new() };
            Some(format!("{sign}{hours:02}:{mi:02}:{s:02}{frac}"))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn my_table_rows(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    limit: u32,
    offset: u32,
    filter: &str,
    order_by: &Option<String>,
    order_dir: &Option<String>,
) -> Result<TableData, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let quoted = format!("`{}`", table.replace('`', "``"));
    // 1) Colonnes ordonnées (SELECT *) pour l'ordre d'affichage.
    let columns: Vec<String> = {
        let cols_res = conn
            .query_iter(format!("SELECT * FROM {quoted} LIMIT 0"))
            .map_err(|e| format!("Table introuvable : {e}"))?;
        cols_res.columns().as_ref().iter().map(|c| c.name_str().into_owned()).collect()
    };
    // 2) Métadonnées (type, éditeur, enum, obligatoire) depuis information_schema.
    //    (COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA)
    let meta: Vec<(String, String, String, String, Option<String>, String)> = conn
        .exec(
            "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            (table,),
        )
        .map_err(|e| format!("Lecture des colonnes échouée : {e}"))?;
    let find_meta = |name: &str| {
        meta.iter()
            .find(|(n, ..)| n.eq_ignore_ascii_case(name))
            .cloned()
            .unwrap_or_else(|| {
                ("text".into(), "text".into(), String::new(), "YES".into(), None, String::new())
            })
    };
    let mut cols_info: Vec<ColInfo> = Vec::new();
    let mut types: Vec<String> = Vec::new();
    let mut editors: Vec<String> = Vec::new();
    let mut enums: Vec<Vec<String>> = Vec::new();
    let mut required: Vec<bool> = Vec::new();
    for name in &columns {
        let (_, dt, ct, nullable, default, extra) = find_meta(name);
        cols_info.push(ColInfo { name: name.clone(), kind: my_kind_dt(&dt) });
        editors.push(my_editor(&dt, &ct));
        enums.push(if dt == "enum" { parse_mysql_enum(&ct) } else { vec![] });
        let extra_lc = extra.to_lowercase();
        required.push(
            nullable.eq_ignore_ascii_case("NO")
                && default.is_none()
                && !extra_lc.contains("auto_increment")
                && !extra_lc.contains("default_generated"),
        );
        types.push(dt);
    }
    // Clés étrangères : colonne → table.colonne référencées.
    let fk_rows: Vec<(String, String, String)> = conn
        .exec(
            "SELECT COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? \
             AND REFERENCED_TABLE_NAME IS NOT NULL",
            (table,),
        )
        .map_err(|e| format!("Lecture des clés étrangères échouée : {e}"))?;
    let mut fk_map: HashMap<String, FkRef> = HashMap::new();
    for (col, ftable, fcol) in fk_rows {
        fk_map.insert(col.to_lowercase(), FkRef { table: ftable, column: fcol });
    }
    let fks: Vec<Option<FkRef>> =
        columns.iter().map(|c| fk_map.get(&c.to_lowercase()).cloned()).collect();
    // 3) Requête filtrée et paramétrée.
    let (where_sql, params) = build_where(&cols_info, filter, FDriver::My)?;
    let where_clause = if where_sql.is_empty() {
        String::new()
    } else {
        format!(" WHERE {where_sql}")
    };
    let order_clause = build_order_by(&cols_info, order_by, order_dir, FDriver::My, "");
    let sql =
        format!("SELECT * FROM {quoted}{where_clause}{order_clause} LIMIT {limit} OFFSET {offset}");
    let my_params = if params.is_empty() {
        mysql::Params::Empty
    } else {
        mysql::Params::Positional(params.iter().map(|s| mysql::Value::from(s.as_str())).collect())
    };
    let mut result = conn
        .exec_iter(sql, my_params)
        .map_err(|e| format!("Lecture échouée : {e}"))?;
    let mut rows = Vec::new();
    for row in result.by_ref() {
        let row = row.map_err(|e| e.to_string())?;
        let cells = (0..columns.len())
            .map(|i| my_value_to_string(row.as_ref(i)))
            .collect();
        rows.push(cells);
    }
    Ok(TableData { columns, types, editors, enums, required, fks, rows })
}

// ---------------------------------------------------------------------------
// Structure d'une table : colonnes détaillées, index et contraintes
// ---------------------------------------------------------------------------

/// Cible d'une clé étrangère, avec ses règles de propagation.
#[derive(Serialize, Clone)]
struct SchemaFk {
    table: String,
    column: String,
    on_update: Option<String>,
    on_delete: Option<String>,
}

/// Description complète d'une colonne (onglet « Structure »).
#[derive(Serialize)]
struct SchemaColumn {
    name: String,
    /// Position dans la table (1-based).
    position: u32,
    /// Type SQL complet tel que déclaré : « varchar(255) », « numeric(10,2) ».
    full_type: String,
    /// Type de base sans précision : « varchar », « int4 ».
    base_type: String,
    nullable: bool,
    default: Option<String>,
    /// Mentions supplémentaires : « auto_increment », « identity », « generated »…
    extra: String,
    comment: Option<String>,
    primary_key: bool,
    /// Couverte par une contrainte d'unicité (seule ou en tête d'index unique).
    unique: bool,
    /// Apparaît dans au moins un index.
    indexed: bool,
    fk: Option<SchemaFk>,
    /// Valeurs possibles d'une colonne enum (vide sinon).
    enum_values: Vec<String>,
    collation: Option<String>,
}

#[derive(Serialize)]
struct SchemaIndex {
    name: String,
    unique: bool,
    primary: bool,
    /// Méthode d'indexation : « BTREE », « HASH », « gin »…
    kind: String,
    columns: Vec<String>,
    /// Définition SQL complète (Postgres uniquement).
    definition: Option<String>,
}

#[derive(Serialize)]
struct SchemaConstraint {
    name: String,
    /// « PRIMARY KEY », « UNIQUE », « FOREIGN KEY » ou « CHECK ».
    kind: String,
    columns: Vec<String>,
    /// Cible d'une clé étrangère, au format « table(colonne) ».
    references: Option<String>,
    on_update: Option<String>,
    on_delete: Option<String>,
    /// Expression d'un CHECK, ou définition complète de la contrainte.
    expression: Option<String>,
}

#[derive(Serialize)]
struct TableSchema {
    table: String,
    /// Moteur de stockage (MariaDB/MySQL) ou type de relation (Postgres).
    engine: Option<String>,
    collation: Option<String>,
    comment: Option<String>,
    /// Nombre de lignes *estimé* par le moteur (statistiques, non exact).
    est_rows: Option<i64>,
    /// Taille totale (données + index), lisible.
    size: Option<String>,
    columns: Vec<SchemaColumn>,
    indexes: Vec<SchemaIndex>,
    constraints: Vec<SchemaConstraint>,
}

/// Taille en octets → texte lisible (« 12,4 Mo »).
fn human_size(bytes: i64) -> String {
    if bytes < 0 {
        return String::new();
    }
    const UNITS: [&str; 5] = ["o", "Ko", "Mo", "Go", "To"];
    let mut v = bytes as f64;
    let mut u = 0;
    while v >= 1024.0 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{bytes} o")
    } else {
        format!("{v:.1} {}", UNITS[u])
    }
}

/// Lit la structure d'une table : colonnes (type, nullabilité, défaut, clés,
/// commentaire…), index et contraintes.
#[tauri::command]
async fn db_table_schema(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
) -> Result<TableSchema, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_table_schema(&host, port, &user, &password, &database, &table),
        "mariadb" | "mysql" => my_table_schema(&host, port, &user, &password, &database, &table),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

fn pg_table_schema(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
) -> Result<TableSchema, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let qualified = pg_qualify(table);

    // --- Informations sur la relation elle-même ---
    let rel = client
        .query_one(
            "SELECT obj_description(c.oid, 'pg_class'), \
             c.reltuples::bigint, \
             pg_total_relation_size(c.oid)::bigint, \
             am.amname::text, \
             (SELECT d.datcollate FROM pg_database d WHERE d.datname = current_database()) \
             FROM pg_class c \
             LEFT JOIN pg_am am ON am.oid = c.relam \
             WHERE c.oid = ($1::text)::regclass",
            &[&qualified],
        )
        .map_err(|e| format!("Table introuvable : {}", pg_err_msg(&e)))?;
    let comment: Option<String> = rel.get(0);
    let est_rows: Option<i64> = rel.get(1);
    let size_bytes: Option<i64> = rel.get(2);
    let engine: Option<String> = rel.get(3);
    // Collation de la base : c'est elle que résout la collation « default » des
    // colonnes, affichée une seule fois dans le résumé de la table.
    let db_collation: Option<String> = rel.get(4);

    // --- Colonnes ---
    let col_rows = client
        .query(
            "SELECT a.attnum::int, \
             a.attname::text, \
             format_type(a.atttypid, a.atttypmod), \
             t.typname::text, \
             a.attnotnull, \
             pg_get_expr(d.adbin, d.adrelid), \
             (a.attidentity <> ''), \
             col_description(a.attrelid, a.attnum), \
             CASE WHEN t.typtype = 'e' THEN \
               ARRAY(SELECT e.enumlabel::text FROM pg_enum e \
                     WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) \
               ELSE ARRAY[]::text[] END, \
             (SELECT co.collname::text FROM pg_collation co WHERE co.oid = a.attcollation) \
             FROM pg_attribute a \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE a.attrelid = ($1::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture des colonnes échouée : {}", pg_err_msg(&e)))?;

    // --- Contraintes (définition complète fournie par Postgres) ---
    let con_rows = client
        .query(
            "SELECT c.conname::text, \
             c.contype::text, \
             pg_get_constraintdef(c.oid), \
             ARRAY(SELECT a.attname::text \
                   FROM unnest(c.conkey) WITH ORDINALITY AS u(num, ord) \
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.num \
                   ORDER BY u.ord), \
             ns.nspname::text, cl.relname::text, \
             ARRAY(SELECT af.attname::text \
                   FROM unnest(c.confkey) WITH ORDINALITY AS uf(num, ord) \
                   JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = uf.num \
                   ORDER BY uf.ord), \
             c.confupdtype::text, c.confdeltype::text \
             FROM pg_constraint c \
             LEFT JOIN pg_class cl ON cl.oid = c.confrelid \
             LEFT JOIN pg_namespace ns ON ns.oid = cl.relnamespace \
             WHERE c.conrelid = ($1::text)::regclass \
             ORDER BY CASE c.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, \
             c.conname",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture des contraintes échouée : {}", pg_err_msg(&e)))?;

    // Règle de propagation Postgres : lettre → libellé SQL.
    let fk_rule = |c: &str| match c {
        "a" => "NO ACTION",
        "r" => "RESTRICT",
        "c" => "CASCADE",
        "n" => "SET NULL",
        "d" => "SET DEFAULT",
        _ => "NO ACTION",
    };

    let mut constraints: Vec<SchemaConstraint> = Vec::new();
    let mut pk_cols: HashSet<String> = HashSet::new();
    let mut uniq_cols: HashSet<String> = HashSet::new();
    let mut fk_map: HashMap<String, SchemaFk> = HashMap::new();
    for r in &con_rows {
        let name: String = r.get(0);
        let ctype: String = r.get(1);
        let def: String = r.get(2);
        let cols: Vec<String> = r.get(3);
        let fschema: Option<String> = r.get(4);
        let ftable: Option<String> = r.get(5);
        let fcols: Vec<String> = r.get(6);
        let upd: Option<String> = r.get(7);
        let del: Option<String> = r.get(8);
        let kind = match ctype.as_str() {
            "p" => "PRIMARY KEY",
            "u" => "UNIQUE",
            "f" => "FOREIGN KEY",
            "c" => "CHECK",
            _ => "AUTRE",
        };
        match ctype.as_str() {
            "p" => pk_cols.extend(cols.iter().map(|c| c.to_lowercase())),
            "u" => uniq_cols.extend(cols.iter().map(|c| c.to_lowercase())),
            _ => {}
        }
        // Cible d'une clé étrangère : « table(col1, col2) », schéma préfixé hors public.
        let mut references = None;
        if let (Some(ftable), false) = (&ftable, fcols.is_empty()) {
            let full = match fschema.as_deref() {
                Some("public") | None => ftable.clone(),
                Some(s) => format!("{s}.{ftable}"),
            };
            references = Some(format!("{full}({})", fcols.join(", ")));
            // Suivi de FK côté colonne : mono-colonne uniquement.
            if ctype == "f" && cols.len() == 1 && fcols.len() == 1 {
                fk_map.insert(
                    cols[0].to_lowercase(),
                    SchemaFk {
                        table: full,
                        column: fcols[0].clone(),
                        on_update: upd.as_deref().map(|c| fk_rule(c).to_string()),
                        on_delete: del.as_deref().map(|c| fk_rule(c).to_string()),
                    },
                );
            }
        }
        constraints.push(SchemaConstraint {
            name,
            kind: kind.to_string(),
            columns: cols,
            references,
            on_update: if ctype == "f" {
                upd.as_deref().map(|c| fk_rule(c).to_string())
            } else {
                None
            },
            on_delete: if ctype == "f" {
                del.as_deref().map(|c| fk_rule(c).to_string())
            } else {
                None
            },
            expression: Some(def),
        });
    }

    // --- Index ---
    let idx_rows = client
        .query(
            "SELECT i.relname::text, ix.indisunique, ix.indisprimary, am.amname::text, \
             pg_get_indexdef(ix.indexrelid), \
             ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k, true) \
                   FROM generate_series(1, ix.indnatts::int) AS k) \
             FROM pg_index ix \
             JOIN pg_class i ON i.oid = ix.indexrelid \
             LEFT JOIN pg_am am ON am.oid = i.relam \
             WHERE ix.indrelid = ($1::text)::regclass \
             ORDER BY ix.indisprimary DESC, ix.indisunique DESC, i.relname",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture des index échouée : {}", pg_err_msg(&e)))?;
    let mut indexes: Vec<SchemaIndex> = Vec::new();
    let mut indexed_cols: HashSet<String> = HashSet::new();
    for r in &idx_rows {
        let cols: Vec<String> = r.get(5);
        let unique: bool = r.get(1);
        indexed_cols.extend(cols.iter().map(|c| c.to_lowercase()));
        // Index unique mono-colonne : la colonne est unique même sans contrainte.
        if unique && cols.len() == 1 {
            uniq_cols.insert(cols[0].to_lowercase());
        }
        indexes.push(SchemaIndex {
            name: r.get(0),
            unique,
            primary: r.get(2),
            kind: r.get::<_, Option<String>>(3).unwrap_or_default(),
            columns: cols,
            definition: r.get(4),
        });
    }

    let mut columns: Vec<SchemaColumn> = Vec::new();
    for r in &col_rows {
        let position: i32 = r.get(0);
        let name: String = r.get(1);
        let full_type: String = r.get(2);
        let base_type: String = r.get(3);
        let notnull: bool = r.get(4);
        let default: Option<String> = r.get(5);
        let is_identity: bool = r.get(6);
        let comment: Option<String> = r.get(7);
        let enum_values: Vec<String> = r.get(8);
        let collation: Option<String> = r.get(9);
        let key = name.to_lowercase();
        let mut extra: Vec<&str> = Vec::new();
        if is_identity {
            extra.push("identity");
        }
        if default.as_deref().is_some_and(|d| d.starts_with("nextval(")) {
            extra.push("auto-incrément");
        }
        columns.push(SchemaColumn {
            position: position.max(0) as u32,
            primary_key: pk_cols.contains(&key),
            unique: uniq_cols.contains(&key),
            indexed: indexed_cols.contains(&key),
            fk: fk_map.get(&key).cloned(),
            nullable: !notnull,
            default,
            extra: extra.join(", "),
            comment,
            enum_values,
            collation,
            name,
            full_type,
            base_type,
        });
    }

    Ok(TableSchema {
        table: table.to_string(),
        engine,
        collation: db_collation,
        comment,
        est_rows: est_rows.filter(|n| *n >= 0),
        size: size_bytes.map(human_size),
        columns,
        indexes,
        constraints,
    })
}

fn my_table_schema(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
) -> Result<TableSchema, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    // Toutes les valeurs passent par `my_value_to_string` : conversion tolérante,
    // quel que soit le type renvoyé par le serveur (bytes, entiers…).
    let cell = |row: &mysql::Row, i: usize| my_value_to_string(row.as_ref(i));
    let num = |row: &mysql::Row, i: usize| cell(row, i).and_then(|s| s.parse::<i64>().ok());

    // --- Informations sur la table ---
    let info: Option<mysql::Row> = conn
        .exec_first(
            "SELECT ENGINE, TABLE_COLLATION, TABLE_COMMENT, TABLE_ROWS, \
             (IFNULL(DATA_LENGTH, 0) + IFNULL(INDEX_LENGTH, 0)) \
             FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
            (table,),
        )
        .map_err(|e| format!("Lecture de la table échouée : {e}"))?;
    let (engine, collation, comment, est_rows, size) = match &info {
        Some(r) => (
            cell(r, 0),
            cell(r, 1),
            cell(r, 2).filter(|s| !s.is_empty()),
            num(r, 3),
            num(r, 4).map(human_size),
        ),
        None => (None, None, None, None, None),
    };

    // --- Contraintes (PK / UNIQUE / FK) ---
    let con_rows: Vec<mysql::Row> = conn
        .exec(
            "SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, kcu.COLUMN_NAME, \
             kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME, \
             rc.UPDATE_RULE, rc.DELETE_RULE \
             FROM information_schema.TABLE_CONSTRAINTS tc \
             JOIN information_schema.KEY_COLUMN_USAGE kcu \
               ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA \
              AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
              AND kcu.TABLE_NAME = tc.TABLE_NAME \
             LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc \
               ON rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA \
              AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
              AND rc.TABLE_NAME = tc.TABLE_NAME \
             WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? \
             ORDER BY FIELD(tc.CONSTRAINT_TYPE, 'PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY'), \
             tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION",
            (table,),
        )
        .map_err(|e| format!("Lecture des contraintes échouée : {e}"))?;

    // Les lignes arrivent à plat (une par colonne) : on regroupe par contrainte
    // en conservant l'ordre de tri.
    let mut constraints: Vec<SchemaConstraint> = Vec::new();
    let mut pk_cols: HashSet<String> = HashSet::new();
    let mut uniq_cols: HashSet<String> = HashSet::new();
    let mut fk_map: HashMap<String, SchemaFk> = HashMap::new();
    for r in &con_rows {
        let name = cell(r, 0).unwrap_or_default();
        let kind = cell(r, 1).unwrap_or_default();
        let col = cell(r, 2).unwrap_or_default();
        let ftable = cell(r, 3);
        let fcol = cell(r, 4);
        let upd = cell(r, 5);
        let del = cell(r, 6);
        match kind.as_str() {
            "PRIMARY KEY" => {
                pk_cols.insert(col.to_lowercase());
            }
            "UNIQUE" => {
                uniq_cols.insert(col.to_lowercase());
            }
            "FOREIGN KEY" => {
                if let (Some(t), Some(fc)) = (&ftable, &fcol) {
                    fk_map.insert(
                        col.to_lowercase(),
                        SchemaFk {
                            table: t.clone(),
                            column: fc.clone(),
                            on_update: upd.clone(),
                            on_delete: del.clone(),
                        },
                    );
                }
            }
            _ => {}
        }
        match constraints.last_mut() {
            // Même contrainte que la ligne précédente : on ajoute la colonne.
            Some(last) if last.name == name && last.kind == kind => {
                last.columns.push(col);
                if let (Some(t), Some(fc)) = (&ftable, &fcol) {
                    last.references = Some(format!("{t}({fc})"));
                }
            }
            _ => constraints.push(SchemaConstraint {
                name,
                kind,
                columns: vec![col],
                references: match (&ftable, &fcol) {
                    (Some(t), Some(fc)) => Some(format!("{t}({fc})")),
                    _ => None,
                },
                on_update: upd,
                on_delete: del,
                expression: None,
            }),
        }
    }

    // --- Contraintes CHECK (MariaDB 10.2+ / MySQL 8.0.16+) : absentes des
    //     serveurs plus anciens, l'erreur est alors ignorée. ---
    let check_rows: Vec<mysql::Row> = conn
        .exec(
            "SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE \
             FROM information_schema.TABLE_CONSTRAINTS tc \
             JOIN information_schema.CHECK_CONSTRAINTS cc \
               ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA \
              AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
             WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? \
             AND tc.CONSTRAINT_TYPE = 'CHECK'",
            (table,),
        )
        .unwrap_or_default();
    for r in &check_rows {
        constraints.push(SchemaConstraint {
            name: cell(r, 0).unwrap_or_default(),
            kind: "CHECK".into(),
            columns: vec![],
            references: None,
            on_update: None,
            on_delete: None,
            expression: cell(r, 1),
        });
    }

    // --- Index ---
    let idx_rows: Vec<mysql::Row> = conn
        .exec(
            "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE \
             FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? \
             ORDER BY (INDEX_NAME = 'PRIMARY') DESC, INDEX_NAME, SEQ_IN_INDEX",
            (table,),
        )
        .map_err(|e| format!("Lecture des index échouée : {e}"))?;
    let mut indexes: Vec<SchemaIndex> = Vec::new();
    let mut indexed_cols: HashSet<String> = HashSet::new();
    for r in &idx_rows {
        let name = cell(r, 0).unwrap_or_default();
        let unique = num(r, 1).unwrap_or(1) == 0;
        // NULL pour un index fonctionnel (MySQL 8) : on affiche l'expression.
        let col = cell(r, 2).unwrap_or_else(|| "(expression)".into());
        indexed_cols.insert(col.to_lowercase());
        match indexes.last_mut() {
            Some(last) if last.name == name => last.columns.push(col),
            _ => indexes.push(SchemaIndex {
                primary: name == "PRIMARY",
                name,
                unique,
                kind: cell(r, 3).unwrap_or_default(),
                columns: vec![col],
                definition: None,
            }),
        }
    }
    // Index unique mono-colonne : la colonne est unique même sans contrainte.
    for idx in &indexes {
        if idx.unique && idx.columns.len() == 1 {
            uniq_cols.insert(idx.columns[0].to_lowercase());
        }
    }

    // --- Colonnes ---
    let col_rows: Vec<mysql::Row> = conn
        .exec(
            "SELECT COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, \
             COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, COLLATION_NAME \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? \
             ORDER BY ORDINAL_POSITION",
            (table,),
        )
        .map_err(|e| format!("Lecture des colonnes échouée : {e}"))?;
    if col_rows.is_empty() {
        return Err(format!("Table introuvable : {table}"));
    }
    // MariaDB renvoie COLUMN_DEFAULT comme une *expression* SQL (« 'abc' ») ;
    // MySQL 8 renvoie le littéral brut (« abc ») sauf pour les défauts calculés
    // (marqués DEFAULT_GENERATED). On normalise pour que la valeur affichée soit
    // toujours une expression SQL valide, réutilisable telle quelle en ALTER.
    let is_mariadb = conn
        .query_first::<String, _>("SELECT VERSION()")
        .ok()
        .flatten()
        .is_some_and(|v| v.to_lowercase().contains("mariadb"));

    let mut columns: Vec<SchemaColumn> = Vec::new();
    for r in &col_rows {
        let name = cell(r, 0).unwrap_or_default();
        let full_type = cell(r, 2).unwrap_or_default();
        let base_type = cell(r, 3).unwrap_or_default();
        let key = name.to_lowercase();
        let extra = cell(r, 6).unwrap_or_default();
        let default = cell(r, 5).map(|d| {
            let literal = !is_mariadb
                && !extra.to_lowercase().contains("default_generated")
                && my_kind_dt(&base_type) == ColKind::Text;
            if literal {
                my_quote_str(&d)
            } else {
                d
            }
        });
        columns.push(SchemaColumn {
            position: num(r, 1).unwrap_or(0).max(0) as u32,
            nullable: cell(r, 4).is_some_and(|s| s.eq_ignore_ascii_case("YES")),
            default,
            extra,
            comment: cell(r, 7).filter(|s| !s.is_empty()),
            collation: cell(r, 8),
            primary_key: pk_cols.contains(&key),
            unique: uniq_cols.contains(&key),
            indexed: indexed_cols.contains(&key),
            fk: fk_map.get(&key).cloned(),
            enum_values: if base_type == "enum" || base_type == "set" {
                parse_mysql_enum(&full_type)
            } else {
                vec![]
            },
            name,
            full_type,
            base_type,
        });
    }

    Ok(TableSchema {
        table: table.to_string(),
        engine,
        collation,
        comment,
        est_rows,
        size,
        columns,
        indexes,
        constraints,
    })
}

/// Une relation entre deux tables : une clé étrangère, colonnes comprises.
#[derive(Serialize)]
struct DbRelation {
    constraint: String,
    from_table: String,
    from_columns: Vec<String>,
    to_table: String,
    to_columns: Vec<String>,
}

/// Une colonne telle qu'affichée dans une boîte du schéma.
#[derive(Serialize)]
struct GraphColumn {
    name: String,
    /// Type de base : pilote l'icône affichée devant le nom.
    base_type: String,
    /// Type complet, pour l'infobulle.
    full_type: String,
    nullable: bool,
    primary_key: bool,
    /// true = colonne porteuse d'une clé étrangère.
    foreign_key: bool,
}

#[derive(Serialize)]
struct GraphTable {
    name: String,
    columns: Vec<GraphColumn>,
}

/// Le schéma complet de la base : tables avec leurs colonnes, et relations.
#[derive(Serialize)]
struct DbGraphData {
    tables: Vec<GraphTable>,
    relations: Vec<DbRelation>,
}

/// Lit le schéma de la base (colonnes de chaque table + clés étrangères).
/// Alimente le schéma général et la vue des relations d'une table.
#[tauri::command]
async fn db_graph(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
) -> Result<DbGraphData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (mut tables, relations) = match driver.as_str() {
            "postgres" => (
                pg_graph_tables(&host, port, &user, &password, &database)?,
                pg_relations(&host, port, &user, &password, &database)?,
            ),
            "mariadb" | "mysql" => (
                my_graph_tables(&host, port, &user, &password, &database)?,
                my_relations(&host, port, &user, &password, &database)?,
            ),
            other => return Err(format!("Pilote inconnu : {other}")),
        };
        // Marque les colonnes porteuses d'une clé étrangère à partir des
        // relations : évite une requête de plus par table.
        let fk: HashSet<(String, String)> = relations
            .iter()
            .flat_map(|r| {
                r.from_columns
                    .iter()
                    .map(|c| (r.from_table.clone(), c.to_lowercase()))
            })
            .collect();
        for t in &mut tables {
            for c in &mut t.columns {
                c.foreign_key = fk.contains(&(t.name.clone(), c.name.to_lowercase()));
            }
        }
        Ok(DbGraphData { tables, relations })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn pg_graph_tables(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<GraphTable>, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let rows = client
        .query(
            "SELECT ns.nspname::text, cl.relname::text, a.attname::text, \
             format_type(a.atttypid, a.atttypmod), t.typname::text, a.attnotnull, \
             EXISTS (SELECT 1 FROM pg_constraint pc \
                     WHERE pc.conrelid = cl.oid AND pc.contype = 'p' \
                     AND a.attnum = ANY(pc.conkey)) \
             FROM pg_attribute a \
             JOIN pg_class cl ON cl.oid = a.attrelid \
             JOIN pg_namespace ns ON ns.oid = cl.relnamespace \
             JOIN pg_type t ON t.oid = a.atttypid \
             WHERE cl.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped \
             AND ns.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY ns.nspname, cl.relname, a.attnum",
            &[],
        )
        .map_err(|e| format!("Lecture des colonnes échouée : {}", pg_err_msg(&e)))?;
    let mut out: Vec<GraphTable> = Vec::new();
    for r in &rows {
        let schema: String = r.get(0);
        let relname: String = r.get(1);
        // Même convention de nommage que `pg_tables`.
        let table = if schema == "public" {
            relname
        } else {
            format!("{schema}.{relname}")
        };
        let notnull: bool = r.get(5);
        let col = GraphColumn {
            name: r.get(2),
            full_type: r.get(3),
            base_type: r.get(4),
            nullable: !notnull,
            primary_key: r.get(6),
            foreign_key: false,
        };
        match out.last_mut() {
            Some(last) if last.name == table => last.columns.push(col),
            _ => out.push(GraphTable {
                name: table,
                columns: vec![col],
            }),
        }
    }
    Ok(out)
}

fn my_graph_tables(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<GraphTable>, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let cell = |row: &mysql::Row, i: usize| my_value_to_string(row.as_ref(i));
    let rows: Vec<mysql::Row> = conn
        .query(
            "SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.COLUMN_TYPE, \
             c.IS_NULLABLE, c.COLUMN_KEY \
             FROM information_schema.COLUMNS c \
             JOIN information_schema.TABLES t \
               ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME \
              AND t.TABLE_TYPE = 'BASE TABLE' \
             WHERE c.TABLE_SCHEMA = DATABASE() \
             ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION",
        )
        .map_err(|e| format!("Lecture des colonnes échouée : {e}"))?;
    let mut out: Vec<GraphTable> = Vec::new();
    for r in &rows {
        let table = cell(r, 0).unwrap_or_default();
        let col = GraphColumn {
            name: cell(r, 1).unwrap_or_default(),
            base_type: cell(r, 2).unwrap_or_default(),
            full_type: cell(r, 3).unwrap_or_default(),
            nullable: cell(r, 4).is_some_and(|s| s.eq_ignore_ascii_case("YES")),
            primary_key: cell(r, 5).is_some_and(|s| s == "PRI"),
            foreign_key: false,
        };
        match out.last_mut() {
            Some(last) if last.name == table => last.columns.push(col),
            _ => out.push(GraphTable {
                name: table,
                columns: vec![col],
            }),
        }
    }
    Ok(out)
}

fn pg_relations(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<DbRelation>, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let rows = client
        .query(
            "SELECT c.conname::text, \
             ns.nspname::text, cl.relname::text, \
             fns.nspname::text, fcl.relname::text, \
             ARRAY(SELECT a.attname::text \
                   FROM unnest(c.conkey) WITH ORDINALITY AS u(num, ord) \
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.num \
                   ORDER BY u.ord), \
             ARRAY(SELECT af.attname::text \
                   FROM unnest(c.confkey) WITH ORDINALITY AS uf(num, ord) \
                   JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = uf.num \
                   ORDER BY uf.ord) \
             FROM pg_constraint c \
             JOIN pg_class cl ON cl.oid = c.conrelid \
             JOIN pg_namespace ns ON ns.oid = cl.relnamespace \
             JOIN pg_class fcl ON fcl.oid = c.confrelid \
             JOIN pg_namespace fns ON fns.oid = fcl.relnamespace \
             WHERE c.contype = 'f' \
             AND ns.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY 2, 3, 1",
            &[],
        )
        .map_err(|e| format!("Lecture des relations échouée : {}", pg_err_msg(&e)))?;
    // Même convention de nommage que `pg_tables` : schéma omis pour « public ».
    let name = |schema: String, table: String| {
        if schema == "public" {
            table
        } else {
            format!("{schema}.{table}")
        }
    };
    Ok(rows
        .iter()
        .map(|r| DbRelation {
            constraint: r.get(0),
            from_table: name(r.get(1), r.get(2)),
            to_table: name(r.get(3), r.get(4)),
            from_columns: r.get(5),
            to_columns: r.get(6),
        })
        .collect())
}

fn my_relations(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
) -> Result<Vec<DbRelation>, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let cell = |row: &mysql::Row, i: usize| my_value_to_string(row.as_ref(i));
    let rows: Vec<mysql::Row> = conn
        .query(
            "SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, \
             REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL \
             ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
        )
        .map_err(|e| format!("Lecture des relations échouée : {e}"))?;
    // Une ligne par colonne : on regroupe les clés composites par contrainte.
    let mut out: Vec<DbRelation> = Vec::new();
    for r in &rows {
        let constraint = cell(r, 0).unwrap_or_default();
        let from_table = cell(r, 1).unwrap_or_default();
        let from_col = cell(r, 2).unwrap_or_default();
        let to_table = cell(r, 3).unwrap_or_default();
        let to_col = cell(r, 4).unwrap_or_default();
        match out.last_mut() {
            Some(last) if last.constraint == constraint && last.from_table == from_table => {
                last.from_columns.push(from_col);
                last.to_columns.push(to_col);
            }
            _ => out.push(DbRelation {
                constraint,
                from_table,
                from_columns: vec![from_col],
                to_table,
                to_columns: vec![to_col],
            }),
        }
    }
    Ok(out)
}

/// Liste les noms de colonnes d'une table, dans l'ordre de déclaration. Sert à
/// alimenter les listes déroulantes de l'onglet « Structure » (cible d'une clé
/// étrangère notamment) sans relire toute la structure.
#[tauri::command]
async fn db_table_columns(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => {
            let mut client = pg_client(&host, port, &user, &password, &database)?;
            let stmt = client
                .prepare(&format!("SELECT * FROM {} LIMIT 0", pg_qualify(&table)))
                .map_err(|e| format!("Table introuvable : {}", pg_err_msg(&e)))?;
            Ok(stmt.columns().iter().map(|c| c.name().to_string()).collect())
        }
        "mariadb" | "mysql" => {
            use mysql::prelude::Queryable;
            let mut conn = my_conn(&host, port, &user, &password, &database)?;
            let res = conn
                .query_iter(format!("SELECT * FROM {} LIMIT 0", my_quote_ident(&table)))
                .map_err(|e| format!("Table introuvable : {e}"))?;
            Ok(res
                .columns()
                .as_ref()
                .iter()
                .map(|c| c.name_str().into_owned())
                .collect())
        }
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Modification de la structure : colonnes, index et contraintes
// ---------------------------------------------------------------------------

/// Une modification demandée depuis l'onglet « Structure ». Pour une colonne,
/// `col_type`, `default` et `comment` décrivent l'état *voulu*.
#[derive(Deserialize)]
#[serde(tag = "op")]
enum SchemaChange {
    #[serde(rename = "col_add")]
    ColAdd {
        name: String,
        #[serde(rename = "type")]
        col_type: String,
        nullable: bool,
        default: Option<String>,
        comment: Option<String>,
    },
    #[serde(rename = "col_modify")]
    ColModify {
        /// Nom actuel de la colonne (cible de l'ALTER).
        name: String,
        new_name: String,
        #[serde(rename = "type")]
        col_type: String,
        /// Type actuel : si identique, aucune conversion de type n'est émise.
        old_type: String,
        nullable: bool,
        default: Option<String>,
        comment: Option<String>,
        /// EXTRA MariaDB/MySQL à préserver (auto_increment, on update…).
        extra: String,
    },
    #[serde(rename = "col_drop")]
    ColDrop { name: String },
    #[serde(rename = "idx_add")]
    IdxAdd {
        name: String,
        unique: bool,
        columns: Vec<String>,
    },
    #[serde(rename = "idx_drop")]
    IdxDrop { name: String },
    #[serde(rename = "con_add")]
    ConAdd {
        name: String,
        /// « PRIMARY KEY », « UNIQUE », « FOREIGN KEY » ou « CHECK ».
        kind: String,
        columns: Vec<String>,
        ref_table: Option<String>,
        ref_columns: Vec<String>,
        on_update: Option<String>,
        on_delete: Option<String>,
        /// Expression d'un CHECK.
        expression: Option<String>,
    },
    #[serde(rename = "con_drop")]
    ConDrop { name: String, kind: String },
}

/// Ordre d'exécution : on libère (contraintes puis index) avant de toucher aux
/// colonnes, et on recrée à la fin, une fois les colonnes en place.
fn change_rank(c: &SchemaChange) -> u8 {
    match c {
        SchemaChange::ConDrop { .. } => 0,
        SchemaChange::IdxDrop { .. } => 1,
        SchemaChange::ColModify { .. } => 2,
        SchemaChange::ColAdd { .. } => 3,
        SchemaChange::ColDrop { .. } => 4,
        SchemaChange::IdxAdd { .. } => 5,
        SchemaChange::ConAdd { .. } => 6,
    }
}

/// Trie les modifications dans l'ordre d'exécution (tri stable : à rang égal,
/// l'ordre de saisie est conservé).
fn ordered_changes(changes: &[SchemaChange]) -> Vec<&SchemaChange> {
    let mut v: Vec<&SchemaChange> = changes.iter().collect();
    v.sort_by_key(|c| change_rank(c));
    v
}

/// Valide le type d'une contrainte et le normalise en majuscules.
fn check_con_kind(kind: &str) -> Result<String, String> {
    let k = kind.trim().to_uppercase();
    match k.as_str() {
        "PRIMARY KEY" | "UNIQUE" | "FOREIGN KEY" | "CHECK" => Ok(k),
        _ => Err(format!("Type de contrainte inconnu : « {kind} »")),
    }
}

/// Valide une règle de propagation de clé étrangère (liste blanche).
fn check_fk_rule(rule: &str) -> Result<String, String> {
    let r = rule.trim().to_uppercase();
    match r.as_str() {
        "CASCADE" | "RESTRICT" | "SET NULL" | "SET DEFAULT" | "NO ACTION" => Ok(r),
        _ => Err(format!("Règle de clé étrangère inconnue : « {rule} »")),
    }
}

/// Liste de colonnes citées, refusant une liste vide.
fn quote_cols(cols: &[String], quote: fn(&str) -> String) -> Result<String, String> {
    if cols.is_empty() {
        return Err("Aucune colonne indiquée.".into());
    }
    for c in cols {
        check_ident(c)?;
    }
    Ok(cols.iter().map(|c| quote(c)).collect::<Vec<_>>().join(", "))
}

/// Corps d'une contrainte : « PRIMARY KEY (…) », « FOREIGN KEY (…) REFERENCES … ».
/// `quote_ident` cite une colonne, `quote_table` la table référencée.
fn constraint_body(
    kind: &str,
    columns: &[String],
    ref_table: Option<&str>,
    ref_columns: &[String],
    on_update: Option<&str>,
    on_delete: Option<&str>,
    expression: Option<&str>,
    quote_ident: fn(&str) -> String,
    quote_table: fn(&str) -> String,
) -> Result<String, String> {
    match kind {
        "PRIMARY KEY" => Ok(format!("PRIMARY KEY ({})", quote_cols(columns, quote_ident)?)),
        "UNIQUE" => Ok(format!("UNIQUE ({})", quote_cols(columns, quote_ident)?)),
        "CHECK" => {
            let e = expression.unwrap_or("").trim();
            check_sql_fragment("Expression du CHECK", e)?;
            Ok(format!("CHECK ({e})"))
        }
        "FOREIGN KEY" => {
            let rt = ref_table
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .ok_or("Clé étrangère sans table référencée.")?;
            check_ident(rt)?;
            let mut s = format!(
                "FOREIGN KEY ({}) REFERENCES {} ({})",
                quote_cols(columns, quote_ident)?,
                quote_table(rt),
                quote_cols(ref_columns, quote_ident)?
            );
            if let Some(r) = on_delete.map(str::trim).filter(|r| !r.is_empty()) {
                s.push_str(" ON DELETE ");
                s.push_str(&check_fk_rule(r)?);
            }
            if let Some(r) = on_update.map(str::trim).filter(|r| !r.is_empty()) {
                s.push_str(" ON UPDATE ");
                s.push_str(&check_fk_rule(r)?);
            }
            Ok(s)
        }
        _ => Err(format!("Type de contrainte inconnu : « {kind} »")),
    }
}

#[derive(Serialize)]
struct AlterResult {
    added: u32,
    modified: u32,
    dropped: u32,
    /// Instructions réellement exécutées (journalisées côté interface).
    statements: Vec<String>,
}

/// Littéral texte MariaDB/MySQL.
fn my_quote_str(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}

/// Littéral texte Postgres.
fn pg_quote_str(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Identifiant Postgres cité.
fn pg_quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// Identifiant MariaDB/MySQL cité.
fn my_quote_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

/// Garde-fou sur un fragment SQL saisi à la main (type, expression par défaut) :
/// ces morceaux ne peuvent pas être passés en paramètre lié dans du DDL, on
/// interdit donc tout ce qui permettrait d'enchaîner une autre instruction.
fn check_sql_fragment(what: &str, s: &str) -> Result<(), String> {
    let t = s.trim();
    if t.is_empty() {
        return Err(format!("{what} vide."));
    }
    if t.contains(';') || t.contains("--") || t.contains("/*") || t.contains('\0') {
        return Err(format!("{what} invalide : « {s} »"));
    }
    Ok(())
}

/// Vérifie qu'un nom de colonne est utilisable tel quel (le citer suffit à le
/// rendre sûr, mais on écarte les cas manifestement erronés).
fn check_ident(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("Nom de colonne vide.".into());
    }
    if name.contains('\0') {
        return Err(format!("Nom de colonne invalide : « {name} »"));
    }
    Ok(())
}

/// Applique des modifications de structure (colonnes, index, contraintes).
/// Postgres : le tout dans une transaction. MariaDB/MySQL : le DDL déclenche un
/// commit implicite, les instructions sont donc jouées en série et l'exécution
/// s'arrête à la première erreur (les précédentes restent acquises).
#[tauri::command]
async fn db_alter_table(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
    changes: Vec<SchemaChange>,
) -> Result<AlterResult, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_alter_table(&host, port, &user, &password, &database, &table, &changes),
        "mariadb" | "mysql" => {
            my_alter_table(&host, port, &user, &password, &database, &table, &changes)
        }
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Définition complète d'une colonne MariaDB/MySQL (utilisée par ADD et CHANGE).
fn my_col_def(
    col_type: &str,
    nullable: bool,
    default: Option<&str>,
    comment: Option<&str>,
    extra: &str,
) -> Result<String, String> {
    check_sql_fragment("Type", col_type)?;
    let mut s = col_type.trim().to_string();
    s.push_str(if nullable { " NULL" } else { " NOT NULL" });
    if let Some(d) = default.map(str::trim).filter(|d| !d.is_empty()) {
        check_sql_fragment("Valeur par défaut", d)?;
        s.push_str(" DEFAULT ");
        s.push_str(d);
    }
    // EXTRA n'est pas modifiable ici mais doit être reconduit, sinon CHANGE
    // COLUMN le supprimerait silencieusement.
    let extra_lc = extra.to_lowercase();
    if extra_lc.contains("auto_increment") {
        s.push_str(" AUTO_INCREMENT");
    }
    if extra_lc.contains("on update current_timestamp") {
        s.push_str(" ON UPDATE CURRENT_TIMESTAMP");
    }
    if let Some(c) = comment {
        s.push_str(" COMMENT ");
        s.push_str(&my_quote_str(c));
    }
    Ok(s)
}

fn my_alter_table(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    changes: &[SchemaChange],
) -> Result<AlterResult, String> {
    use mysql::prelude::Queryable;
    let quoted = my_quote_ident(table);
    // Construction de toutes les instructions d'abord : une saisie invalide
    // échoue avant d'avoir touché la base.
    let mut stmts: Vec<String> = Vec::new();
    let (mut added, mut modified, mut dropped) = (0u32, 0u32, 0u32);
    for ch in ordered_changes(changes) {
        match ch {
            SchemaChange::ColAdd {
                name,
                col_type,
                nullable,
                default,
                comment,
            } => {
                check_ident(name)?;
                let def = my_col_def(col_type, *nullable, default.as_deref(), comment.as_deref(), "")?;
                stmts.push(format!(
                    "ALTER TABLE {quoted} ADD COLUMN {} {def}",
                    my_quote_ident(name)
                ));
                added += 1;
            }
            SchemaChange::ColModify {
                name,
                new_name,
                col_type,
                nullable,
                default,
                comment,
                extra,
                ..
            } => {
                check_ident(name)?;
                check_ident(new_name)?;
                let def = my_col_def(
                    col_type,
                    *nullable,
                    default.as_deref(),
                    comment.as_deref(),
                    extra,
                )?;
                stmts.push(format!(
                    "ALTER TABLE {quoted} CHANGE COLUMN {} {} {def}",
                    my_quote_ident(name),
                    my_quote_ident(new_name)
                ));
                modified += 1;
            }
            SchemaChange::ColDrop { name } => {
                check_ident(name)?;
                stmts.push(format!(
                    "ALTER TABLE {quoted} DROP COLUMN {}",
                    my_quote_ident(name)
                ));
                dropped += 1;
            }
            SchemaChange::IdxAdd {
                name,
                unique,
                columns,
            } => {
                check_ident(name)?;
                stmts.push(format!(
                    "CREATE {}INDEX {} ON {quoted} ({})",
                    if *unique { "UNIQUE " } else { "" },
                    my_quote_ident(name),
                    quote_cols(columns, my_quote_ident)?
                ));
                added += 1;
            }
            SchemaChange::IdxDrop { name } => {
                check_ident(name)?;
                stmts.push(format!(
                    "DROP INDEX {} ON {quoted}",
                    my_quote_ident(name)
                ));
                dropped += 1;
            }
            SchemaChange::ConAdd {
                name,
                kind,
                columns,
                ref_table,
                ref_columns,
                on_update,
                on_delete,
                expression,
            } => {
                let k = check_con_kind(kind)?;
                let body = constraint_body(
                    &k,
                    columns,
                    ref_table.as_deref(),
                    ref_columns,
                    on_update.as_deref(),
                    on_delete.as_deref(),
                    expression.as_deref(),
                    my_quote_ident,
                    my_quote_ident,
                )?;
                // MariaDB/MySQL nomme toujours la clé primaire « PRIMARY » :
                // un nom de contrainte y serait ignoré.
                if k == "PRIMARY KEY" {
                    stmts.push(format!("ALTER TABLE {quoted} ADD {body}"));
                } else {
                    check_ident(name)?;
                    stmts.push(format!(
                        "ALTER TABLE {quoted} ADD CONSTRAINT {} {body}",
                        my_quote_ident(name)
                    ));
                }
                added += 1;
            }
            SchemaChange::ConDrop { name, kind } => {
                // Chaque type de contrainte a sa propre syntaxe de suppression.
                let k = check_con_kind(kind)?;
                stmts.push(match k.as_str() {
                    "PRIMARY KEY" => format!("ALTER TABLE {quoted} DROP PRIMARY KEY"),
                    "FOREIGN KEY" => {
                        check_ident(name)?;
                        format!(
                            "ALTER TABLE {quoted} DROP FOREIGN KEY {}",
                            my_quote_ident(name)
                        )
                    }
                    "CHECK" => {
                        check_ident(name)?;
                        format!("ALTER TABLE {quoted} DROP CHECK {}", my_quote_ident(name))
                    }
                    // UNIQUE est porté par un index du même nom.
                    _ => {
                        check_ident(name)?;
                        format!("ALTER TABLE {quoted} DROP INDEX {}", my_quote_ident(name))
                    }
                });
                dropped += 1;
            }
        }
    }
    let mut conn = my_conn(host, port, user, password, database)?;
    let mut done: Vec<String> = Vec::new();
    for s in stmts {
        conn.query_drop(&s).map_err(|e| {
            format!(
                "{e}\n(instruction : {s})\n{} modification(s) déjà appliquée(s).",
                done.len()
            )
        })?;
        done.push(s);
    }
    Ok(AlterResult {
        added,
        modified,
        dropped,
        statements: done,
    })
}

fn pg_alter_table(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    changes: &[SchemaChange],
) -> Result<AlterResult, String> {
    let qualified = pg_qualify(table);
    // Un index vit dans le schéma de sa table : DROP INDEX doit le qualifier.
    let index_ref = |name: &str| match table.split_once('.') {
        Some((schema, _)) => format!("{}.{}", pg_quote_ident(schema), pg_quote_ident(name)),
        None => pg_quote_ident(name),
    };
    let mut stmts: Vec<String> = Vec::new();
    let (mut added, mut modified, mut dropped) = (0u32, 0u32, 0u32);
    for ch in ordered_changes(changes) {
        match ch {
            SchemaChange::ColAdd {
                name,
                col_type,
                nullable,
                default,
                comment,
            } => {
                check_ident(name)?;
                check_sql_fragment("Type", col_type)?;
                let col = pg_quote_ident(name);
                let mut s = format!(
                    "ALTER TABLE {qualified} ADD COLUMN {col} {}",
                    col_type.trim()
                );
                if !*nullable {
                    s.push_str(" NOT NULL");
                }
                if let Some(d) = default.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
                    check_sql_fragment("Valeur par défaut", d)?;
                    s.push_str(" DEFAULT ");
                    s.push_str(d);
                }
                stmts.push(s);
                if let Some(c) = comment {
                    stmts.push(format!(
                        "COMMENT ON COLUMN {qualified}.{col} IS {}",
                        pg_quote_str(c)
                    ));
                }
                added += 1;
            }
            SchemaChange::ColModify {
                name,
                new_name,
                col_type,
                old_type,
                nullable,
                default,
                comment,
                ..
            } => {
                check_ident(name)?;
                check_ident(new_name)?;
                check_sql_fragment("Type", col_type)?;
                // Le renommage passe en premier : les instructions suivantes
                // désignent la colonne par son nouveau nom.
                if new_name != name {
                    stmts.push(format!(
                        "ALTER TABLE {qualified} RENAME COLUMN {} TO {}",
                        pg_quote_ident(name),
                        pg_quote_ident(new_name)
                    ));
                }
                let col = pg_quote_ident(new_name);
                // Une conversion de type réécrit la table : uniquement si besoin.
                if col_type.trim() != old_type.trim() {
                    let t = col_type.trim();
                    stmts.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {col} TYPE {t} USING {col}::{t}"
                    ));
                }
                stmts.push(format!(
                    "ALTER TABLE {qualified} ALTER COLUMN {col} {} NOT NULL",
                    if *nullable { "DROP" } else { "SET" }
                ));
                match default.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
                    Some(d) => {
                        check_sql_fragment("Valeur par défaut", d)?;
                        stmts.push(format!(
                            "ALTER TABLE {qualified} ALTER COLUMN {col} SET DEFAULT {d}"
                        ));
                    }
                    None => stmts.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {col} DROP DEFAULT"
                    )),
                }
                stmts.push(format!(
                    "COMMENT ON COLUMN {qualified}.{col} IS {}",
                    match comment {
                        Some(c) => pg_quote_str(c),
                        None => "NULL".to_string(),
                    }
                ));
                modified += 1;
            }
            SchemaChange::ColDrop { name } => {
                check_ident(name)?;
                stmts.push(format!(
                    "ALTER TABLE {qualified} DROP COLUMN {}",
                    pg_quote_ident(name)
                ));
                dropped += 1;
            }
            SchemaChange::IdxAdd {
                name,
                unique,
                columns,
            } => {
                check_ident(name)?;
                stmts.push(format!(
                    "CREATE {}INDEX {} ON {qualified} ({})",
                    if *unique { "UNIQUE " } else { "" },
                    pg_quote_ident(name),
                    quote_cols(columns, pg_quote_ident)?
                ));
                added += 1;
            }
            SchemaChange::IdxDrop { name } => {
                check_ident(name)?;
                stmts.push(format!("DROP INDEX {}", index_ref(name)));
                dropped += 1;
            }
            SchemaChange::ConAdd {
                name,
                kind,
                columns,
                ref_table,
                ref_columns,
                on_update,
                on_delete,
                expression,
            } => {
                check_ident(name)?;
                let k = check_con_kind(kind)?;
                let body = constraint_body(
                    &k,
                    columns,
                    ref_table.as_deref(),
                    ref_columns,
                    on_update.as_deref(),
                    on_delete.as_deref(),
                    expression.as_deref(),
                    pg_quote_ident,
                    |t| pg_qualify(t),
                )?;
                stmts.push(format!(
                    "ALTER TABLE {qualified} ADD CONSTRAINT {} {body}",
                    pg_quote_ident(name)
                ));
                added += 1;
            }
            SchemaChange::ConDrop { name, .. } => {
                check_ident(name)?;
                stmts.push(format!(
                    "ALTER TABLE {qualified} DROP CONSTRAINT {}",
                    pg_quote_ident(name)
                ));
                dropped += 1;
            }
        }
    }
    let mut client = pg_client(host, port, user, password, database)?;
    // Le DDL Postgres est transactionnel : tout passe, ou rien.
    let mut tx = client
        .transaction()
        .map_err(|e| format!("Transaction impossible : {}", pg_err_msg(&e)))?;
    for s in &stmts {
        tx.batch_execute(s)
            .map_err(|e| format!("{}\n(instruction : {s})", pg_err_msg(&e)))?;
    }
    tx.commit()
        .map_err(|e| format!("Validation échouée : {}", pg_err_msg(&e)))?;
    Ok(AlterResult {
        added,
        modified,
        dropped,
        statements: stmts,
    })
}

// ---------------------------------------------------------------------------
// Suppression de lignes sélectionnées (par clé primaire)
// ---------------------------------------------------------------------------

/// Supprime les lignes sélectionnées. Chaque ligne est identifiée par la valeur
/// (texte, telle qu'affichée) de sa clé primaire — la table doit en avoir une.
/// Renvoie le nombre de lignes réellement supprimées.
#[tauri::command]
async fn db_delete_rows(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
) -> Result<u64, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => {
            pg_delete_rows(&host, port, &user, &password, &database, &table, &columns, &rows)
        }
        "mariadb" | "mysql" => {
            my_delete_rows(&host, port, &user, &password, &database, &table, &columns, &rows)
        }
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Indices, dans `columns`, des colonnes de clé primaire `pk_cols`.
fn pk_indices(columns: &[String], pk_cols: &[String]) -> Result<Vec<usize>, String> {
    pk_cols
        .iter()
        .map(|pk| {
            columns
                .iter()
                .position(|c| c.eq_ignore_ascii_case(pk))
                .ok_or_else(|| format!("Colonne de clé primaire « {pk} » absente des données."))
        })
        .collect()
}

fn pg_delete_rows(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    rows: &[Vec<Option<String>>],
) -> Result<u64, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let qualified = pg_qualify(table);
    let pk_rows = client
        .query(
            "SELECT a.attname FROM pg_index i \
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
             WHERE i.indrelid = ($1::text)::regclass AND i.indisprimary \
             ORDER BY array_position(i.indkey, a.attnum)",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture de la clé primaire échouée : {e}"))?;
    let pk_cols: Vec<String> = pk_rows.iter().map(|r| r.get::<_, String>(0)).collect();
    if pk_cols.is_empty() {
        return Err("Table sans clé primaire : suppression impossible.".into());
    }
    let pk_idx = pk_indices(columns, &pk_cols)?;
    let mut params: Vec<String> = Vec::new();
    let mut ors: Vec<String> = Vec::new();
    for row in rows {
        let mut conds = Vec::new();
        for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
            let val = row
                .get(idx)
                .and_then(|v| v.clone())
                .ok_or("Valeur de clé primaire manquante.")?;
            params.push(val);
            conds.push(format!(
                "\"{}\"::text = ${}",
                pk_name.replace('"', "\"\""),
                params.len()
            ));
        }
        ors.push(format!("({})", conds.join(" AND ")));
    }
    let sql = format!("DELETE FROM {qualified} WHERE {}", ors.join(" OR "));
    let param_refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
        params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
    client
        .execute(&sql, &param_refs)
        .map_err(|e| format!("Suppression échouée : {e}"))
}

fn my_delete_rows(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    rows: &[Vec<Option<String>>],
) -> Result<u64, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let quoted = format!("`{}`", table.replace('`', "``"));
    let pk_cols: Vec<String> = conn
        .exec(
            "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' \
             ORDER BY ORDINAL_POSITION",
            (table,),
        )
        .map_err(|e| format!("Lecture de la clé primaire échouée : {e}"))?;
    if pk_cols.is_empty() {
        return Err("Table sans clé primaire : suppression impossible.".into());
    }
    let pk_idx = pk_indices(columns, &pk_cols)?;
    let mut params: Vec<mysql::Value> = Vec::new();
    let mut ors: Vec<String> = Vec::new();
    for row in rows {
        let mut conds = Vec::new();
        for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
            let val = row
                .get(idx)
                .and_then(|v| v.clone())
                .ok_or("Valeur de clé primaire manquante.")?;
            params.push(mysql::Value::from(val));
            conds.push(format!("CAST(`{}` AS CHAR) = ?", pk_name.replace('`', "``")));
        }
        ors.push(format!("({})", conds.join(" AND ")));
    }
    let sql = format!("DELETE FROM {quoted} WHERE {}", ors.join(" OR "));
    conn.exec_drop(sql, mysql::Params::Positional(params))
        .map_err(|e| format!("Suppression échouée : {e}"))?;
    Ok(conn.affected_rows())
}

// ---------------------------------------------------------------------------
// Modification d'une cellule (UPDATE par clé primaire)
// ---------------------------------------------------------------------------

/// Modifie une cellule : `SET column = value WHERE <clé primaire de la ligne>`.
/// La ligne est identifiée par sa clé primaire (extraite de `row`). La valeur
/// est liée en paramètre. Renvoie le nombre de lignes modifiées.
#[tauri::command]
async fn db_update_cell(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
    columns: Vec<String>,
    row: Vec<Option<String>>,
    column: String,
    value: String,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_update_cell(
            &host, port, &user, &password, &database, &table, &columns, &row, &column, &value,
        ),
        "mariadb" | "mysql" => my_update_cell(
            &host, port, &user, &password, &database, &table, &columns, &row, &column, &value,
        ),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
fn pg_update_cell(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    row: &[Option<String>],
    column: &str,
    value: &str,
) -> Result<u64, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let qualified = pg_qualify(table);
    // Colonne cible + son type SQL exact (pour caster la valeur correctement).
    let stmt = client
        .prepare(&format!("SELECT * FROM {qualified} LIMIT 0"))
        .map_err(|e| format!("Table introuvable : {}", pg_err_msg(&e)))?;
    let target = stmt
        .columns()
        .iter()
        .find(|c| c.name().eq_ignore_ascii_case(column))
        .ok_or_else(|| format!("Colonne inconnue : « {column} »"))?;
    let target_name = target.name().to_string();
    let target_type = target.type_().name().to_string();
    // Clé primaire.
    let pk_rows = client
        .query(
            "SELECT a.attname FROM pg_index i \
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
             WHERE i.indrelid = ($1::text)::regclass AND i.indisprimary \
             ORDER BY array_position(i.indkey, a.attnum)",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture de la clé primaire échouée : {e}"))?;
    let pk_cols: Vec<String> = pk_rows.iter().map(|r| r.get::<_, String>(0)).collect();
    if pk_cols.is_empty() {
        return Err("Table sans clé primaire : modification impossible.".into());
    }
    let pk_idx = pk_indices(columns, &pk_cols)?;
    // $1 = nouvelle valeur (castée vers le type exact de la colonne).
    let mut params: Vec<String> = vec![value.to_string()];
    let set = format!(
        "\"{}\" = ($1::text)::{}",
        target_name.replace('"', "\"\""),
        target_type
    );
    let mut conds = Vec::new();
    for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
        let val = row
            .get(idx)
            .and_then(|v| v.clone())
            .ok_or("Valeur de clé primaire manquante.")?;
        params.push(val);
        conds.push(format!(
            "\"{}\"::text = ${}",
            pk_name.replace('"', "\"\""),
            params.len()
        ));
    }
    let sql = format!("UPDATE {qualified} SET {set} WHERE {}", conds.join(" AND "));
    let param_refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
        params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
    client
        .execute(&sql, &param_refs)
        .map_err(|e| format!("Modification échouée : {e}"))
}

#[allow(clippy::too_many_arguments)]
fn my_update_cell(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    row: &[Option<String>],
    column: &str,
    value: &str,
) -> Result<u64, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let quoted = format!("`{}`", table.replace('`', "``"));
    // Valide la colonne cible contre les colonnes réelles.
    let cols: Vec<String> = {
        let r = conn
            .query_iter(format!("SELECT * FROM {quoted} LIMIT 0"))
            .map_err(|e| format!("Table introuvable : {e}"))?;
        r.columns().as_ref().iter().map(|c| c.name_str().into_owned()).collect()
    };
    let target = cols
        .iter()
        .find(|c| c.eq_ignore_ascii_case(column))
        .ok_or_else(|| format!("Colonne inconnue : « {column} »"))?
        .clone();
    let pk_cols: Vec<String> = conn
        .exec(
            "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' \
             ORDER BY ORDINAL_POSITION",
            (table,),
        )
        .map_err(|e| format!("Lecture de la clé primaire échouée : {e}"))?;
    if pk_cols.is_empty() {
        return Err("Table sans clé primaire : modification impossible.".into());
    }
    let pk_idx = pk_indices(columns, &pk_cols)?;
    let mut params: Vec<mysql::Value> = vec![mysql::Value::from(value)];
    let mut conds = Vec::new();
    for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
        let val = row
            .get(idx)
            .and_then(|v| v.clone())
            .ok_or("Valeur de clé primaire manquante.")?;
        params.push(mysql::Value::from(val));
        conds.push(format!("CAST(`{}` AS CHAR) = ?", pk_name.replace('`', "``")));
    }
    let sql = format!(
        "UPDATE {quoted} SET `{}` = ? WHERE {}",
        target.replace('`', "``"),
        conds.join(" AND ")
    );
    conn.exec_drop(sql, mysql::Params::Positional(params))
        .map_err(|e| format!("Modification échouée : {e}"))?;
    Ok(conn.affected_rows())
}

// ---------------------------------------------------------------------------
// Application groupée des modifications (transaction : tout ou rien)
// ---------------------------------------------------------------------------

/// Une colonne à modifier : nom + nouvelle valeur (`None` = NULL SQL).
#[derive(Deserialize)]
struct CellSet {
    column: String,
    value: Option<String>,
}

/// Une ligne modifiée : identifiée par ses valeurs actuelles `row` (pour la clé
/// primaire) + les colonnes à changer.
#[derive(Deserialize)]
struct RowUpdate {
    row: Vec<Option<String>>,
    sets: Vec<CellSet>,
}

#[derive(Serialize)]
struct ApplyResult {
    inserted: u64,
    updated: u64,
    deleted: u64,
}

/// Applique en une seule transaction toutes les modifications (updates) et
/// suppressions (deletes) mises en attente côté UI. En cas d'erreur, rien n'est
/// enregistré (rollback implicite).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn db_apply_changes(
    driver: String,
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    table: String,
    columns: Vec<String>,
    inserts: Vec<Vec<CellSet>>,
    updates: Vec<RowUpdate>,
    deletes: Vec<Vec<Option<String>>>,
) -> Result<ApplyResult, String> {
    if inserts.is_empty() && updates.is_empty() && deletes.is_empty() {
        return Ok(ApplyResult { inserted: 0, updated: 0, deleted: 0 });
    }
    tauri::async_runtime::spawn_blocking(move || match driver.as_str() {
        "postgres" => pg_apply(
            &host, port, &user, &password, &database, &table, &columns, &inserts, &updates,
            &deletes,
        ),
        "mariadb" | "mysql" => my_apply(
            &host, port, &user, &password, &database, &table, &columns, &inserts, &updates,
            &deletes,
        ),
        other => Err(format!("Pilote inconnu : {other}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

fn pg_pk(client: &mut postgres::Client, qualified: &str) -> Result<Vec<String>, String> {
    let rows = client
        .query(
            "SELECT a.attname FROM pg_index i \
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
             WHERE i.indrelid = ($1::text)::regclass AND i.indisprimary \
             ORDER BY array_position(i.indkey, a.attnum)",
            &[&qualified],
        )
        .map_err(|e| format!("Lecture de la clé primaire échouée : {}", pg_err_msg(&e)))?;
    Ok(rows.iter().map(|r| r.get::<_, String>(0)).collect())
}

#[allow(clippy::too_many_arguments)]
fn pg_apply(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    inserts: &[Vec<CellSet>],
    updates: &[RowUpdate],
    deletes: &[Vec<Option<String>>],
) -> Result<ApplyResult, String> {
    let mut client = pg_client(host, port, user, password, database)?;
    let qualified = pg_qualify(table);
    // Colonnes réelles + leur type (pour caster les valeurs).
    let stmt = client
        .prepare(&format!("SELECT * FROM {qualified} LIMIT 0"))
        .map_err(|e| format!("Table introuvable : {}", pg_err_msg(&e)))?;
    let col_types: HashMap<String, String> = stmt
        .columns()
        .iter()
        .map(|c| (c.name().to_lowercase(), c.type_().name().to_string()))
        .collect();
    let col_type = |name: &str| {
        col_types
            .get(&name.to_lowercase())
            .cloned()
            .ok_or_else(|| format!("Colonne inconnue : « {name} »"))
    };
    // La clé primaire n'est requise que pour modifier/supprimer.
    let pk_cols = if updates.is_empty() && deletes.is_empty() {
        Vec::new()
    } else {
        let pk = pg_pk(&mut client, &qualified)?;
        if pk.is_empty() {
            return Err("Table sans clé primaire : enregistrement impossible.".into());
        }
        pk
    };
    let pk_idx = pk_indices(columns, &pk_cols)?;

    let mut tx = client.transaction().map_err(|e| pg_err_msg(&e))?;

    let mut inserted = 0u64;
    for ins in inserts {
        let mut params: Vec<String> = Vec::new();
        let mut cols = Vec::new();
        let mut vals = Vec::new();
        for set in ins {
            let ty = col_type(&set.column)?;
            cols.push(format!("\"{}\"", set.column.replace('"', "\"\"")));
            match &set.value {
                None => vals.push("NULL".to_string()),
                Some(v) => {
                    params.push(v.clone());
                    vals.push(format!("(${}::text)::{}", params.len(), ty));
                }
            }
        }
        let sql = if cols.is_empty() {
            format!("INSERT INTO {qualified} DEFAULT VALUES")
        } else {
            format!("INSERT INTO {qualified} ({}) VALUES ({})", cols.join(", "), vals.join(", "))
        };
        let refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
            params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
        inserted += tx
            .execute(&sql, &refs)
            .map_err(|e| format!("Insertion échouée : {}", pg_err_msg(&e)))?;
    }

    let mut updated = 0u64;
    for up in updates {
        if up.sets.is_empty() {
            continue;
        }
        let mut params: Vec<String> = Vec::new();
        let mut set_parts = Vec::new();
        for set in &up.sets {
            let ty = col_types
                .get(&set.column.to_lowercase())
                .cloned()
                .ok_or_else(|| format!("Colonne inconnue : « {} »", set.column))?;
            let col = set.column.replace('"', "\"\"");
            match &set.value {
                None => set_parts.push(format!("\"{col}\" = NULL")),
                Some(val) => {
                    params.push(val.clone());
                    set_parts.push(format!("\"{col}\" = (${}::text)::{}", params.len(), ty));
                }
            }
        }
        let mut conds = Vec::new();
        for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
            let v = up
                .row
                .get(idx)
                .and_then(|x| x.clone())
                .ok_or("Valeur de clé primaire manquante.")?;
            params.push(v);
            conds.push(format!(
                "\"{}\"::text = ${}",
                pk_name.replace('"', "\"\""),
                params.len()
            ));
        }
        let sql = format!(
            "UPDATE {qualified} SET {} WHERE {}",
            set_parts.join(", "),
            conds.join(" AND ")
        );
        let refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
            params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
        updated += tx
            .execute(&sql, &refs)
            .map_err(|e| format!("Modification échouée : {}", pg_err_msg(&e)))?;
    }

    let mut deleted = 0u64;
    if !deletes.is_empty() {
        let mut params: Vec<String> = Vec::new();
        let mut ors = Vec::new();
        for row in deletes {
            let mut conds = Vec::new();
            for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
                let v = row
                    .get(idx)
                    .and_then(|x| x.clone())
                    .ok_or("Valeur de clé primaire manquante.")?;
                params.push(v);
                conds.push(format!(
                    "\"{}\"::text = ${}",
                    pk_name.replace('"', "\"\""),
                    params.len()
                ));
            }
            ors.push(format!("({})", conds.join(" AND ")));
        }
        let sql = format!("DELETE FROM {qualified} WHERE {}", ors.join(" OR "));
        let refs: Vec<&(dyn postgres::types::ToSql + Sync)> =
            params.iter().map(|s| s as &(dyn postgres::types::ToSql + Sync)).collect();
        deleted = tx
            .execute(&sql, &refs)
            .map_err(|e| format!("Suppression échouée : {}", pg_err_msg(&e)))?;
    }

    tx.commit()
        .map_err(|e| format!("Enregistrement échoué : {}", pg_err_msg(&e)))?;
    Ok(ApplyResult { inserted, updated, deleted })
}

#[allow(clippy::too_many_arguments)]
fn my_apply(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    database: &str,
    table: &str,
    columns: &[String],
    inserts: &[Vec<CellSet>],
    updates: &[RowUpdate],
    deletes: &[Vec<Option<String>>],
) -> Result<ApplyResult, String> {
    use mysql::prelude::Queryable;
    let mut conn = my_conn(host, port, user, password, database)?;
    let quoted = format!("`{}`", table.replace('`', "``"));
    let valid_cols: Vec<String> = {
        let r = conn
            .query_iter(format!("SELECT * FROM {quoted} LIMIT 0"))
            .map_err(|e| format!("Table introuvable : {e}"))?;
        r.columns().as_ref().iter().map(|c| c.name_str().into_owned()).collect()
    };
    let canon_col = |name: &str| {
        valid_cols
            .iter()
            .find(|c| c.eq_ignore_ascii_case(name))
            .map(|c| c.replace('`', "``"))
            .ok_or_else(|| format!("Colonne inconnue : « {name} »"))
    };
    // Clé primaire requise seulement pour modifier/supprimer.
    let pk_cols: Vec<String> = if updates.is_empty() && deletes.is_empty() {
        Vec::new()
    } else {
        let pk: Vec<String> = conn
            .exec(
                "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' \
                 ORDER BY ORDINAL_POSITION",
                (table,),
            )
            .map_err(|e| format!("Lecture de la clé primaire échouée : {e}"))?;
        if pk.is_empty() {
            return Err("Table sans clé primaire : enregistrement impossible.".into());
        }
        pk
    };
    let pk_idx = pk_indices(columns, &pk_cols)?;

    let mut tx = conn
        .start_transaction(mysql::TxOpts::default())
        .map_err(|e| e.to_string())?;

    let mut inserted = 0u64;
    for ins in inserts {
        let mut params: Vec<mysql::Value> = Vec::new();
        let mut cols = Vec::new();
        let mut ph = Vec::new();
        for set in ins {
            cols.push(format!("`{}`", canon_col(&set.column)?));
            match &set.value {
                None => ph.push("NULL".to_string()),
                Some(v) => {
                    params.push(mysql::Value::from(v.clone()));
                    ph.push("?".to_string());
                }
            }
        }
        let sql = if cols.is_empty() {
            format!("INSERT INTO {quoted} () VALUES ()")
        } else {
            format!("INSERT INTO {quoted} ({}) VALUES ({})", cols.join(", "), ph.join(", "))
        };
        tx.exec_drop(sql, mysql::Params::Positional(params))
            .map_err(|e| format!("Insertion échouée : {e}"))?;
        inserted += tx.affected_rows();
    }

    let mut updated = 0u64;
    for up in updates {
        if up.sets.is_empty() {
            continue;
        }
        let mut params: Vec<mysql::Value> = Vec::new();
        let mut set_parts = Vec::new();
        for set in &up.sets {
            let canon = valid_cols
                .iter()
                .find(|c| c.eq_ignore_ascii_case(&set.column))
                .ok_or_else(|| format!("Colonne inconnue : « {} »", set.column))?
                .replace('`', "``");
            match &set.value {
                None => set_parts.push(format!("`{canon}` = NULL")),
                Some(val) => {
                    params.push(mysql::Value::from(val.clone()));
                    set_parts.push(format!("`{canon}` = ?"));
                }
            }
        }
        let mut conds = Vec::new();
        for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
            let v = up
                .row
                .get(idx)
                .and_then(|x| x.clone())
                .ok_or("Valeur de clé primaire manquante.")?;
            params.push(mysql::Value::from(v));
            conds.push(format!("CAST(`{}` AS CHAR) = ?", pk_name.replace('`', "``")));
        }
        let sql = format!(
            "UPDATE {quoted} SET {} WHERE {}",
            set_parts.join(", "),
            conds.join(" AND ")
        );
        tx.exec_drop(sql, mysql::Params::Positional(params))
            .map_err(|e| format!("Modification échouée : {e}"))?;
        updated += tx.affected_rows();
    }

    let mut deleted = 0u64;
    if !deletes.is_empty() {
        let mut params: Vec<mysql::Value> = Vec::new();
        let mut ors = Vec::new();
        for row in deletes {
            let mut conds = Vec::new();
            for (pk_name, &idx) in pk_cols.iter().zip(pk_idx.iter()) {
                let v = row
                    .get(idx)
                    .and_then(|x| x.clone())
                    .ok_or("Valeur de clé primaire manquante.")?;
                params.push(mysql::Value::from(v));
                conds.push(format!("CAST(`{}` AS CHAR) = ?", pk_name.replace('`', "``")));
            }
            ors.push(format!("({})", conds.join(" AND ")));
        }
        let sql = format!("DELETE FROM {quoted} WHERE {}", ors.join(" OR "));
        tx.exec_drop(sql, mysql::Params::Positional(params))
            .map_err(|e| format!("Suppression échouée : {e}"))?;
        deleted += tx.affected_rows();
    }

    tx.commit().map_err(|e| format!("Enregistrement échoué : {e}"))?;
    Ok(ApplyResult { inserted, updated, deleted })
}

// ---------------------------------------------------------------------------
// Molette horizontale : journal de diagnostic
// ---------------------------------------------------------------------------
// Souris Logitech (MX Master + Logi Options+) : la molette de pouce n'est pas
// un défilement matériel ; Logi Options+ le fabrique lui-même et, sur
// devLauncher (WebView2), n'envoie le plus souvent rien (mesuré : ni molette ni
// touche, quels que soient le focus et l'accessibilité). Contournement : la
// molette de pouce envoie Ctrl+Maj+Alt+Windows+←/→, traités par src/wheel.ts
// (procédure dans Paramètres > Général).
//
// Le journal ci-dessous (%TEMP%\devlauncher-hwheel.log) reçoit les lignes du
// panneau de diagnostic de la page (Ctrl+Alt+H).

fn hwheel_log_path() -> PathBuf {
    std::env::temp_dir().join("devlauncher-hwheel.log")
}

/// Active/désactive le journal de diagnostic de la molette horizontale
/// (`reset` : repartir d'un fichier vide). Retourne le chemin du journal.
#[tauri::command]
fn hwheel_diag(on: bool, reset: bool) -> String {
    let path = hwheel_log_path();
    if on && reset {
        let _ = std::fs::write(&path, "");
    }
    path.to_string_lossy().into_owned()
}

/// Ajoute au journal de diagnostic les lignes produites côté page.
#[tauri::command]
fn hwheel_log(lines: Vec<String>) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(hwheel_log_path()) {
        for l in lines {
            let _ = writeln!(f, "{}", l);
        }
    }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(AppState::default())
        .setup(|app| {
            // Thread unique de flush des logs : émet la file en attente toutes
            // les 50 ms. Un seul événement IPC par lot (au lieu d'un par ligne)
            // et aucune ligne coincée quand un flux se tait.
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(50));
                let batch: Vec<LogLine> = {
                    let state = handle.state::<AppState>();
                    let mut pending = state.pending.lock().unwrap();
                    if pending.is_empty() {
                        continue;
                    }
                    std::mem::take(&mut *pending)
                };
                let _ = handle.emit("logs", &batch);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            hwheel_diag,
            hwheel_log,
            load_config,
            save_config,
            load_stats,
            save_stats,
            load_http_store,
            save_http_store,
            read_text_file,
            http_send,
            git_on_default_branch,
            git_default_branch,
            scan_projects,
            list_subdirs,
            git_info,
            list_branches,
            git_changes,
            git_diff,
            git_stage,
            git_rollback,
            git_unstage,
            git_commit,
            git_push,
            git_pull,
            git_remote_branches,
            git_merge_state,
            git_conflict_versions,
            git_resolve_file,
            git_resolve_side,
            git_merge_action,
            check_git,
            git_outgoing,
            git_log,
            git_refs,
            git_ls_files,
            git_commit_changes,
            git_format_patch,
            git_changes_patch,
            git_apply_patch,
            git_commit_diff,
            git_commit_file_versions,
            git_file_versions,
            git_write_worktree_file,
            suggest_git_path,
            start_service,
            stop_service,
            run_action,
            run_tests,
            cancel_action,
            get_logs,
            clear_logs,
            running_ids,
            read_package_json,
            read_env,
            save_env,
            package_links,
            set_dep_version,
            ports_status,
            free_port,
            open_url,
            download_file,
            reveal_path,
            db_connect,
            db_tables,
            db_query,
            db_table_rows,
            db_table_schema,
            db_table_columns,
            db_graph,
            db_alter_table,
            db_delete_rows,
            db_update_cell,
            db_apply_changes
        ])
        .build(tauri::generate_context!())
        .expect("erreur au lancement de l'application Tauri")
        .run(|app_handle, event| {
            // À la fermeture, on tue tous les services lancés pour libérer les
            // ports. Sur les deux événements (idempotent : la map est drainée)
            // pour couvrir tous les chemins de sortie.
            match event {
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                    kill_all_tracked(app_handle);
                }
                _ => {}
            }
        });
}
