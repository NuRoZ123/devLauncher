// JSON formaté et repliable de la réponse : texte indenté + HTML dont chaque
// objet / liste non vide est un nœud `.jn` que l'on réduit avec la classe `off`.
// HTML brut plutôt que des composants : une réponse peut compter des milliers de lignes.

const TOKEN_RE = /"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g;

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const span = (cls: string, s: string) => `<span class="http-tok-${cls}">${esc(s)}</span>`;

interface Frame {
  array: boolean;
  count: number;
  /** Place réservée du résumé (« 3 éléments »), connu à la fermeture. */
  slot: number;
}

/**
 * Met en forme un JSON **valide**. Lit le texte et non les valeurs analysées :
 * les grands entiers (> 2^53) gardent tous leurs chiffres.
 */
export function formatJson(src: string): { text: string; html: string } {
  const toks = src.match(TOKEN_RE) ?? [];
  const text: string[] = [];
  const html: string[] = [];
  const stack: Frame[] = [];
  let key = "";
  const both = (s: string) => {
    text.push(s);
    html.push(s);
  };
  const line = () => both("\n" + "  ".repeat(stack.length));
  const token = (cls: string, s: string) => {
    text.push(s);
    html.push(span(cls, s));
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const top = stack[stack.length - 1];
    if (t === "}" || t === "]") {
      stack.pop();
      const n = top.count;
      const unit = top.array ? (n > 1 ? "éléments" : "élément") : n > 1 ? "champs" : "champ";
      html[top.slot] = `<span class="js" data-s="… ${n} ${unit}"></span>`;
      line();
      html.push("</span>");
      token("punct", t);
      html.push("</span>");
      continue;
    }
    if (t === ",") {
      token("punct", t);
      continue;
    }
    // Début d'un élément (clé d'un objet ou valeur d'une liste).
    if (top) {
      line();
      key = String(top.count++);
    }
    let v = t;
    if (top && !top.array) {
      const k = JSON.parse(t) as string;
      key = k;
      token("key", JSON.stringify(k));
      token("punct", ":");
      both(" ");
      i += 2; // passe les deux-points
      v = toks[i];
    }
    if (v === "{" || v === "[") {
      const end = v === "{" ? "}" : "]";
      if (toks[i + 1] === end) {
        token("punct", v + end);
        i++;
        continue;
      }
      html.push(`<span class="jn" data-k="${esc(key)}"><span class="jt"></span>`);
      token("punct", v);
      stack.push({ array: v === "[", count: 0, slot: html.length });
      html.push("", '<span class="jc">');
    } else if (v[0] === '"') token("str", JSON.stringify(JSON.parse(v)));
    else token(/[-\d]/.test(v[0]) ? "num" : "lit", v);
  }
  return { text: text.join(""), html: html.join("") };
}
