// Moteur d'autocomplétion SQL contextuel (éditeur SQL et barre de filtre).
//
// Pas de vrai parseur : on découpe l'instruction courante en jetons, on retrouve
// la clause dans laquelle se trouve le curseur (SELECT, FROM, WHERE…) et si l'on
// attend un opérande (colonne, table) ou ce qui suit un opérande (mots-clés).
// Les tables citées dans FROM / JOIN / UPDATE / INTO (alias compris) limitent
// les colonnes proposées.

import type { DbDriver } from "./types";

export interface SqlSchemaTable {
  name: string;
  /** Vide si les colonnes ne sont pas (encore) connues. */
  columns: string[];
}

export type CompletionKind =
  | "keyword"
  | "table"
  | "column"
  | "alias"
  | "function"
  | "star"
  // Variables du client API (src/http/model.ts), affichées par la même liste.
  | "var-request"
  | "var-collection"
  | "var-env"
  | "var-auto";

export interface CompletionItem {
  label: string;
  /** Texte inséré à la place du mot en cours. */
  insert: string;
  kind: CompletionKind;
  /** Précision affichée à droite (table d'une colonne, table d'un alias…). */
  detail?: string;
  /** Recule le curseur d'autant après insertion (entre les parenthèses d'une fonction). */
  caretBack?: number;
  /** Rouvre la liste après insertion (mot-clé : la suite logique est proposée). */
  reopen?: boolean;
  /** Pas d'espace ajoutée après l'insertion (curseur placé dans « () » ou « '' »). */
  noSpace?: boolean;
}

export interface Completion {
  /** Plage remplacée par l'élément accepté. */
  from: number;
  to: number;
  prefix: string;
  items: CompletionItem[];
}

/** typed = saisie d'un caractère de mot ou d'un « . » ; space = espace après un
 *  mot-clé ; manual = Ctrl+Espace (liste complète même sans préfixe). */
export type CompletionMode = "typed" | "space" | "manual";

// ----- Découpage en jetons -----

type TokKind = "word" | "qword" | "string" | "number" | "op" | "punct" | "comment";

interface Tok {
  kind: TokKind;
  text: string;
  /** Majuscules pour un mot, nom sans guillemets pour un identifiant cité. */
  up: string;
  start: number;
  end: number;
  /** Chaîne, commentaire ou identifiant cité non refermé. */
  open?: boolean;
}

const WORD_START = /[A-Za-z_À-￿]/;
const WORD_CHAR = /[\w$À-￿]/;

function tokenize(text: string, driver: DbDriver): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = text.length;
  const push = (kind: TokKind, start: number, end: number, up?: string, open?: boolean) => {
    const t = text.slice(start, end);
    toks.push({ kind, text: t, up: up ?? t.toUpperCase(), start, end, open });
  };
  while (i < n) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const s = i;
    if ((c === "-" && text[i + 1] === "-") || (c === "#" && driver === "mariadb")) {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e;
      push("comment", s, i, "", e < 0);
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      push("comment", s, i, "", e < 0);
      continue;
    }
    // Chaînes et identifiants cités ('…', "…" sous Postgres = identifiant, `…`).
    if (c === "'" || c === '"' || c === "`") {
      i++;
      let closed = false;
      while (i < n) {
        if (text[i] === "\\" && c !== "`" && driver === "mariadb") {
          i += 2;
          continue;
        }
        if (text[i] === c) {
          if (text[i + 1] === c) {
            i += 2; // guillemet doublé = échappé
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      const ident = c === "`" || (c === '"' && driver === "postgres");
      const inner = text.slice(s + 1, closed ? i - 1 : i);
      push(ident ? "qword" : "string", s, i, ident ? inner : "", !closed);
      continue;
    }
    if (/\d/.test(c)) {
      while (i < n && /[\d.]/.test(text[i])) i++;
      push("number", s, i);
      continue;
    }
    if (WORD_START.test(c)) {
      while (i < n && WORD_CHAR.test(text[i])) i++;
      push("word", s, i);
      continue;
    }
    if ("(),;.".includes(c)) {
      i++;
      push("punct", s, i);
      continue;
    }
    while (i < n && /[=<>!+\-*/%|&^~:]/.test(text[i]) && !(i > s && text[i] === "-" && text[i + 1] === "-"))
      i++;
    if (i === s) i++;
    push("op", s, i);
  }
  return toks;
}

// ----- Vocabulaire -----

/** Mots réservés : un mot de cette liste n'est ni une table, ni un alias, ni une colonne. */
const KEYWORDS = new Set(
  (
    "SELECT FROM WHERE AND OR NOT IN IS NULL LIKE ILIKE BETWEEN EXISTS AS ON USING JOIN " +
    "INNER LEFT RIGHT FULL OUTER CROSS NATURAL GROUP ORDER BY HAVING LIMIT OFFSET ASC DESC " +
    "DISTINCT ALL UNION INTERSECT EXCEPT INSERT INTO VALUES UPDATE SET DELETE RETURNING " +
    "CREATE ALTER DROP TRUNCATE TABLE VIEW INDEX WITH CASE WHEN THEN ELSE END TRUE FALSE " +
    "DEFAULT EXPLAIN SHOW DESCRIBE IF REPLACE IGNORE CURRENT_DATE CURRENT_TIMESTAMP " +
    "CURRENT_TIME PRIMARY KEY FOREIGN REFERENCES CONSTRAINT UNIQUE CHECK ADD COLUMN"
  ).split(" "),
);

/** Mots-clés qui sont des valeurs : après eux, l'opérande est complet. */
const VALUE_KW = new Set([
  "NULL",
  "TRUE",
  "FALSE",
  "DEFAULT",
  "END",
  "CURRENT_DATE",
  "CURRENT_TIMESTAMP",
  "CURRENT_TIME",
  "ASC",
  "DESC",
]);

/** Mots-clés qui délimitent une clause (recherchés en remontant depuis le curseur). */
const CLAUSES = new Set([
  "SELECT",
  "FROM",
  "JOIN",
  "ON",
  "USING",
  "WHERE",
  "BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "SET",
  "VALUES",
  "INTO",
  "UPDATE",
  "DELETE",
  "INSERT",
  "RETURNING",
  "TABLE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "EXPLAIN",
  "UNION",
  "INTERSECT",
  "EXCEPT",
]);

/** Après ces mots suivis d'une espace, la liste s'ouvre seule. */
const SPACE_TRIGGERS = new Set([
  "SELECT",
  "DELETE",
  "INSERT",
  "DISTINCT",
  "FROM",
  "JOIN",
  "UPDATE",
  "INTO",
  "TABLE",
  "WHERE",
  "ON",
  "AND",
  "OR",
  "BY",
  "SET",
  "HAVING",
]);

const START_KW = [
  "SELECT",
  "INSERT INTO",
  "UPDATE",
  "DELETE FROM",
  "WITH",
  "EXPLAIN",
  "CREATE TABLE",
  "ALTER TABLE",
  "DROP TABLE",
  "TRUNCATE TABLE",
];

const FUNCS = [
  "COUNT",
  "SUM",
  "MIN",
  "MAX",
  "AVG",
  "COALESCE",
  "CONCAT",
  "LOWER",
  "UPPER",
  "LENGTH",
  "TRIM",
  "SUBSTRING",
  "ROUND",
  "NOW",
  "CAST",
];

const JOINS = ["JOIN", "LEFT JOIN", "INNER JOIN", "RIGHT JOIN", "CROSS JOIN"];

/** Mots qui ouvrent une liste de tables. */
const TABLE_INTRO = new Set(["FROM", "JOIN", "UPDATE", "INTO", "TABLE"]);

// ----- Helpers -----

const isKw = (t: Tok | undefined) => !!t && t.kind === "word" && KEYWORDS.has(t.up);
const isIdent = (t: Tok | undefined) =>
  !!t && (t.kind === "qword" || (t.kind === "word" && !KEYWORDS.has(t.up)));
const isP = (t: Tok | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;
const identName = (t: Tok) => (t.kind === "qword" ? t.up : t.text);

/** Faut-il citer ce nom (caractères spéciaux, mot réservé, casse sous Postgres) ? */
function quoteIdent(name: string, driver: DbDriver): string {
  const plain =
    /^[A-Za-z_][\w$]*$/.test(name) &&
    !KEYWORDS.has(name.toUpperCase()) &&
    (driver !== "postgres" || name === name.toLowerCase());
  if (plain) return name;
  return driver === "postgres" ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, "``")}\``;
}

interface TableRef {
  table: string;
  alias?: string;
}

/** Tables citées dans l'instruction (FROM, JOIN, UPDATE, INTO, TABLE) avec leur alias. */
function tableRefs(toks: Tok[]): TableRef[] {
  const refs: TableRef[] = [];
  let inFromList = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const intro = t.kind === "word" && TABLE_INTRO.has(t.up);
    if (t.kind === "word" && CLAUSES.has(t.up)) inFromList = t.up === "FROM";
    if (!(intro || (inFromList && isP(t, ",")))) continue;
    let j = i + 1;
    let nameTok = toks[j];
    if (!isIdent(nameTok)) continue;
    // schéma.table → on garde la table
    if (isP(toks[j + 1], ".") && isIdent(toks[j + 2])) {
      j += 2;
      nameTok = toks[j];
    }
    if (isP(toks[j + 1], "(")) continue; // fonction ou liste de colonnes d'INSERT
    const ref: TableRef = { table: identName(nameTok) };
    let k = j + 1;
    if (toks[k]?.kind === "word" && toks[k].up === "AS") k++;
    if (isIdent(toks[k])) ref.alias = identName(toks[k]);
    refs.push(ref);
  }
  return refs;
}

// ----- Complétion SQL -----

export function completeSql(
  text: string,
  pos: number,
  tables: SqlSchemaTable[],
  driver: DbDriver,
  mode: CompletionMode,
): Completion | null {
  const all = tokenize(text, driver);
  // Curseur dans une chaîne, un commentaire ou un identifiant cité : rien.
  for (const t of all) {
    if (t.kind !== "string" && t.kind !== "comment" && t.kind !== "qword") continue;
    if (pos > t.start && (pos < t.end || (t.open && pos === t.end))) return null;
  }

  // Mot en cours (avant le curseur) et suite du mot (après).
  const prefix = /[\w$À-￿]*$/.exec(text.slice(0, pos))![0];
  const from = pos - prefix.length;
  const to = pos + /^[\w$À-￿]*/.exec(text.slice(pos))![0].length;
  if (/^\d/.test(prefix)) return null;

  // Instruction courante : entre les « ; » qui encadrent le curseur.
  let sIdx = 0;
  let eIdx = all.length;
  all.forEach((t, i) => {
    if (!isP(t, ";")) return;
    if (t.end <= from) sIdx = i + 1;
    else if (t.start >= pos && i < eIdx) eIdx = i;
  });
  const stmt = all.slice(sIdx, eIdx).filter((t) => t.kind !== "comment");
  let before = stmt.filter((t) => t.end <= from);

  // Qualifiant : « alias. » ou « table. » juste avant le mot.
  let qualifier: string | null = null;
  const last = before[before.length - 1];
  if (isP(last, ".") && last.end === from) {
    const q = before[before.length - 2];
    if (q && (q.kind === "word" || q.kind === "qword")) qualifier = identName(q);
    before = before.slice(0, qualifier ? -2 : -1);
  }

  // Le mot en cours ne compte pas comme table citée (« FROM us| »).
  const refs = tableRefs(stmt.filter((t) => t.start !== from || !prefix));
  const byName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  const resolve = (name: string) => byName.get(name.toLowerCase());

  const items: CompletionItem[] = [];
  const kws = (list: string[]) => {
    for (const k of list) items.push({ label: k, insert: k, kind: "keyword", reopen: true });
  };
  const tableItems = () => {
    for (const t of tables) items.push({ label: t.name, insert: quoteIdent(t.name, driver), kind: "table" });
  };
  const colsOf = (list: SqlSchemaTable[]) => {
    const seen = new Map<string, CompletionItem>();
    for (const t of list)
      for (const c of t.columns) {
        const key = c.toLowerCase();
        const hit = seen.get(key);
        if (hit) {
          if (hit.detail && !hit.detail.split(", ").includes(t.name) && hit.detail.length < 60)
            hit.detail += `, ${t.name}`;
          continue;
        }
        const it: CompletionItem = { label: c, insert: quoteIdent(c, driver), kind: "column", detail: t.name };
        seen.set(key, it);
        items.push(it);
      }
  };
  /** Colonnes des tables de la requête si on les connaît, sinon toutes. */
  const scopeTables = () => {
    const known = refs.map((r) => resolve(r.table)).filter((t): t is SqlSchemaTable => !!t);
    return known.length ? [...new Set(known)] : tables;
  };
  const scopeCols = () => colsOf(scopeTables());
  const aliasItems = () => {
    const seen = new Set<string>();
    for (const r of refs) {
      const name = r.alias ?? (refs.length > 1 ? r.table : null);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      items.push({ label: name, insert: name, kind: "alias", detail: r.alias ? r.table : "table" });
    }
  };

  // Recherche de la clause : on remonte au même niveau de parenthèses.
  let depth = 0;
  let clause: string | null = null;
  let inParen = false;
  let insertTable: string | null = null;
  for (let i = before.length - 1; i >= 0; i--) {
    const t = before[i];
    if (isP(t, ")")) depth++;
    else if (isP(t, "(")) {
      if (depth > 0) depth--;
      else {
        inParen = true;
        // INSERT INTO t ( … ) : liste de colonnes de t.
        const tb = before[i - 1];
        if (isIdent(tb)) {
          let k = i - 2;
          if (isP(before[k], ".")) k -= 2;
          if (before[k]?.up === "INTO") {
            clause = "INSERTCOLS";
            insertTable = identName(tb);
            break;
          }
        }
      }
    } else if (depth === 0 && t.kind === "word" && CLAUSES.has(t.up)) {
      clause = t.up;
      if (t.up === "BY") {
        const b = before[i - 1]?.up;
        clause = b === "ORDER" ? "ORDER BY" : b === "GROUP" ? "GROUP BY" : "BY";
      }
      break;
    }
  }

  const prev = before[before.length - 1];
  const prev2 = before[before.length - 2];
  const P = prev?.kind === "word" ? prev.up : prev?.text;
  const P2 = prev2?.kind === "word" ? prev2.up : prev2?.text;
  // « * » de SELECT *, t.*, COUNT(*) : c'est un opérande complet, pas une multiplication.
  const star =
    prev?.kind === "op" &&
    prev.text === "*" &&
    (!prev2 || P2 === "SELECT" || P2 === "DISTINCT" || P2 === "," || P2 === "." || P2 === "(");
  // Attend-on un opérande (rien, opérateur, « ( », « , », mot-clé) ?
  const expectOperand =
    !prev ||
    (prev.kind === "op" && !star) ||
    isP(prev, "(") ||
    isP(prev, ",") ||
    (prev.kind === "word" && KEYWORDS.has(prev.up) && !VALUE_KW.has(prev.up));

  if (mode === "space" && !star && !(prev?.kind === "word" && SPACE_TRIGGERS.has(prev.up))) return null;

  if (qualifier) {
    // alias.col ou table.col : seulement les colonnes de cette table.
    const ref = refs.find((r) => r.alias?.toLowerCase() === qualifier!.toLowerCase());
    const t = resolve(ref ? ref.table : qualifier);
    if (t) {
      if (clause === "SELECT") items.push({ label: "*", insert: "*", kind: "star" });
      colsOf([t]);
    }
  } else if (!clause) {
    if (!prev || P === "WITH" || P === "EXPLAIN") kws(START_KW);
  } else {
    switch (clause) {
      case "SELECT":
      case "RETURNING":
        if (P === "AS") break; // nom d'alias libre
        if (expectOperand) {
          if (P === "SELECT" || P === "DISTINCT") items.push({ label: "*", insert: "*", kind: "star" });
          if (P === "SELECT") kws(["DISTINCT"]);
          scopeCols();
          aliasItems();
          for (const f of FUNCS)
            items.push({ label: `${f}()`, insert: `${f}()`, kind: "function", caretBack: 1 });
          if (P !== "SELECT") kws(["CASE", "NULL"]);
        } else if (clause === "SELECT") kws(["FROM", "AS"]);
        break;
      case "FROM":
      case "JOIN":
      case "UPDATE":
      case "INTO":
      case "TABLE": {
        if (P === "AS") break;
        if (expectOperand) {
          tableItems();
          break;
        }
        // Après une table (ou son alias) : alias possible puis suite logique.
        const afterTable = isIdent(prev) && !!prev2 && (P2 === clause || P2 === "," || P2 === ".");
        const tail: string[] = afterTable ? ["AS"] : [];
        if (clause === "FROM") tail.push("WHERE", ...JOINS, "GROUP BY", "ORDER BY", "LIMIT");
        else if (clause === "JOIN") tail.push("ON", "USING");
        else if (clause === "UPDATE") tail.push("SET");
        else if (clause === "INTO") tail.splice(0, tail.length, "VALUES", "SELECT");
        kws(tail);
        break;
      }
      case "ON":
      case "WHERE":
      case "HAVING": {
        if (P === "IS") {
          kws(["NULL", "NOT NULL"]);
          break;
        }
        if (P === "NOT" && P2 === "IS") {
          kws(["NULL"]);
          break;
        }
        if (expectOperand) {
          scopeCols();
          aliasItems();
          if (P === clause || P === "AND" || P === "OR" || P === "(") kws(["NOT", "EXISTS"]);
          break;
        }
        // Début de prédicat (« col » seul, éventuellement « a.col ») → opérateurs ;
        // prédicat complet → AND / OR puis les clauses qui peuvent suivre.
        let k = before.length - 1;
        if (isP(before[k - 1], ".")) k -= 2;
        const head = before[k - 1];
        const H = head?.kind === "word" ? head.up : head?.text;
        if (isIdent(prev) && (H === clause || H === "AND" || H === "OR" || H === "NOT" || H === "(")) {
          const ops = ["IN", "NOT IN", "LIKE", "NOT LIKE"];
          if (driver === "postgres") ops.push("ILIKE", "NOT ILIKE");
          kws([...ops, "IS NULL", "IS NOT NULL", "BETWEEN"]);
          break;
        }
        const tail = ["AND", "OR"];
        if (!inParen) {
          if (clause === "ON") tail.push("WHERE", ...JOINS, "GROUP BY", "ORDER BY", "LIMIT");
          else if (clause === "WHERE") tail.push("GROUP BY", "ORDER BY", "LIMIT");
          else tail.push("ORDER BY", "LIMIT");
        }
        kws(tail);
        break;
      }
      case "USING":
        if (inParen) {
          if (expectOperand) scopeCols();
        } else if (!expectOperand) kws(["WHERE", ...JOINS, "GROUP BY", "ORDER BY", "LIMIT"]);
        break;
      case "ORDER BY":
      case "GROUP BY":
        if (expectOperand) {
          scopeCols();
          aliasItems();
        } else if (clause === "ORDER BY") kws(P === "ASC" || P === "DESC" ? ["LIMIT"] : ["ASC", "DESC", "LIMIT"]);
        else kws(["HAVING", "ORDER BY", "LIMIT"]);
        break;
      case "LIMIT":
        if (!expectOperand) kws(["OFFSET"]);
        break;
      case "SET": {
        if (expectOperand) {
          // Colonnes de la table modifiée.
          const t = refs[0] && resolve(refs[0].table);
          colsOf(t ? [t] : scopeTables());
        } else if (!(P2 === "SET" || P2 === ",")) kws(["WHERE"]);
        break;
      }
      case "INSERTCOLS": {
        const t = insertTable && resolve(insertTable);
        if (expectOperand && t) colsOf([t]);
        break;
      }
      case "VALUES":
        if (!inParen && !expectOperand && driver === "postgres") kws(["RETURNING"]);
        break;
      case "DELETE":
        if (P === "DELETE") kws(["FROM"]);
        break;
      case "INSERT":
        if (P === "INSERT") kws(["INTO"]);
        break;
      case "CREATE":
      case "ALTER":
      case "DROP":
      case "TRUNCATE":
        if (P === clause) kws(clause === "CREATE" ? ["TABLE", "INDEX", "VIEW"] : ["TABLE"]);
        break;
      case "EXPLAIN":
      case "UNION":
      case "INTERSECT":
      case "EXCEPT":
        if (P === clause) kws(clause === "UNION" ? ["SELECT", "ALL"] : ["SELECT"]);
        break;
      case "BY":
        break;
    }
  }

  return finish(items, prefix, from, to);
}

// ----- Complétion de la barre de filtre -----

/** Opérateurs acceptés par la barre de filtre, proposés après une colonne. */
const FILTER_OPS: CompletionItem[] = [
  ...["=", "!=", "<", "<=", ">", ">="].map(
    (o): CompletionItem => ({ label: o, insert: o, kind: "keyword" }),
  ),
  { label: "IN (…)", insert: "IN ()", kind: "keyword", caretBack: 1, noSpace: true },
  { label: "NOT IN (…)", insert: "NOT IN ()", kind: "keyword", caretBack: 1, noSpace: true },
  { label: "LIKE '…'", insert: "LIKE ''", kind: "keyword", caretBack: 1, noSpace: true },
  { label: "NOT LIKE '…'", insert: "NOT LIKE ''", kind: "keyword", caretBack: 1, noSpace: true },
  { label: "ILIKE '%…%'", insert: "ILIKE '%%'", kind: "keyword", caretBack: 2, noSpace: true },
  { label: "NOT ILIKE '%…%'", insert: "NOT ILIKE '%%'", kind: "keyword", caretBack: 2, noSpace: true },
  { label: "IS NULL", insert: "IS NULL", kind: "keyword" },
  { label: "IS NOT NULL", insert: "IS NOT NULL", kind: "keyword" },
];

/**
 * Barre de filtre d'une table : suit la forme « colonne opérateur valeur »
 * enchaînée par AND / OR. Colonnes de la table là où une colonne est attendue,
 * opérateurs après une colonne, AND / OR après une condition complète.
 */
export function completeFilter(
  text: string,
  pos: number,
  columns: string[],
  mode: CompletionMode,
): Completion | null {
  const all = tokenize(text, "mariadb");
  for (const t of all) {
    if (t.kind !== "string" && t.kind !== "comment" && t.kind !== "qword") continue;
    if (pos > t.start && (pos < t.end || (t.open && pos === t.end))) return null;
  }
  const prefix = /[\w$À-￿]*$/.exec(text.slice(0, pos))![0];
  const from = pos - prefix.length;
  const to = pos + /^[\w$À-￿]*/.exec(text.slice(pos))![0].length;
  if (/^\d/.test(prefix)) return null;
  const before = all.filter((t) => t.end <= from && t.kind !== "comment");

  // Condition en cours : les jetons depuis le dernier AND / OR (hors parenthèses).
  let depth = 0;
  let k = before.length;
  while (k > 0) {
    const t = before[k - 1];
    if (isP(t, ")")) depth++;
    else if (isP(t, "(")) depth--;
    else if (depth === 0 && t.kind === "word" && (t.up === "AND" || t.up === "OR")) break;
    k--;
  }
  if (depth < 0) return null; // dans la liste d'un IN (…) : une valeur est attendue
  const seg = before.slice(k);
  const W = seg.map((t) => (t.kind === "word" ? t.up : t.text));
  const last = W[W.length - 1];

  let items: CompletionItem[] = [];
  let trigger = false; // ouverture automatique après une espace
  if (seg.length === 0) {
    items = columns.map((c) => ({ label: c, insert: c, kind: "column" }));
    trigger = k > 0; // après AND / OR (pas au tout début du champ)
  } else if (seg.length === 1 && isIdent(seg[0])) {
    items = FILTER_OPS;
    trigger = true;
  } else if (W.length === 2 && last === "IS") {
    items = [
      { label: "NULL", insert: "NULL", kind: "keyword" },
      { label: "NOT NULL", insert: "NOT NULL", kind: "keyword" },
    ];
    trigger = true;
  } else if (W.length === 3 && W[1] === "IS" && last === "NOT") {
    items = [{ label: "NULL", insert: "NULL", kind: "keyword" }];
    trigger = true;
  } else if (W.length === 2 && last === "NOT") {
    items = FILTER_OPS.filter((o) => o.insert.startsWith("NOT ")).map((o) => ({
      ...o,
      label: o.label.slice(4),
      insert: o.insert.slice(4),
    }));
    trigger = true;
  } else if (
    seg[seg.length - 1].kind !== "op" &&
    !["IN", "LIKE", "ILIKE", "IS", "NOT"].includes(last)
  ) {
    // Condition complète (valeur saisie) : on enchaîne.
    items = [
      { label: "AND", insert: "AND", kind: "keyword", reopen: true },
      { label: "OR", insert: "OR", kind: "keyword", reopen: true },
    ];
  }
  if (mode === "space" && !trigger) return null;
  return finish(items, prefix, from, to);
}

/** Filtre par préfixe (puis par sous-chaîne), dédoublonne, adapte la casse des mots-clés. */
function finish(
  items: CompletionItem[],
  prefix: string,
  from: number,
  to: number,
): Completion | null {
  if (!items.length) return null;
  const p = prefix.toLowerCase();
  const lower = prefix !== "" && prefix === prefix.toLowerCase();
  const starts: CompletionItem[] = [];
  const contains: CompletionItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const key = `${it.kind}:${it.label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const l = it.label.toLowerCase();
    const out = it.kind === "keyword" || it.kind === "function"
      ? { ...it, insert: lower ? it.insert.toLowerCase() : it.insert, label: lower ? it.label.toLowerCase() : it.label }
      : it;
    if (l.startsWith(p)) starts.push(out);
    else if (p.length >= 2 && it.kind !== "keyword" && l.includes(p)) contains.push(out);
  }
  const res = [...starts, ...contains].slice(0, 80);
  if (!res.length) return null;
  // Seule proposition = ce qui est déjà tapé : inutile d'ouvrir la liste.
  if (res.length === 1 && res[0].label.toLowerCase() === p) return null;
  return { from, to, prefix, items: res };
}
