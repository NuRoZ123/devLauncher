import { memo, useLayoutEffect, useRef } from "react";

/** Chemin d'un nœud (clés depuis la racine), pour retrouver les réductions d'un envoi à l'autre. */
function pathOf(node: Element): string {
  const keys: string[] = [];
  for (let n: Element | null | undefined = node; n; n = n.parentElement?.closest(".jn")) keys.unshift((n as HTMLElement).dataset.k ?? "");
  return JSON.stringify(keys);
}

/** Réduit (ou déplie) tous les nœuds de `box`, sauf la racine qui reste ouverte. */
export function foldAll(box: Element | null, folds: Set<string>, off: boolean) {
  folds.clear();
  box?.querySelectorAll(".jn").forEach((n) => {
    const fold = off && !!n.parentElement?.closest(".jn");
    n.classList.toggle("off", fold);
    if (fold) folds.add(pathOf(n));
  });
}

interface Props {
  /** HTML produit par `formatJson`. */
  html: string;
  /** Chemins réduits, conservés par le parent (nouvel envoi, changement d'onglet). */
  folds: Set<string>;
  boxRef: React.MutableRefObject<HTMLPreElement | null>;
}

/** JSON dont les objets et listes se réduisent : flèche en marge, ou clic sur « … ». */
export const JsonTree = memo(function JsonTree({ html, folds, boxRef }: Props) {
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (folds.size) inner.current?.querySelectorAll(".jn").forEach((n) => folds.has(pathOf(n)) && n.classList.add("off"));
  }, [html, folds]);

  const onClick = (e: React.MouseEvent) => {
    const node = (e.target as Element).closest(".jt, .js")?.parentElement;
    if (!node) return;
    const off = !node.classList.contains("off");
    // Ctrl+clic : le nœud et tout ce qu'il contient.
    const all = e.ctrlKey || e.metaKey ? [node, ...node.querySelectorAll(".jn")] : [node];
    for (const n of all) {
      n.classList.toggle("off", off);
      if (off) folds.add(pathOf(n));
      else folds.delete(pathOf(n));
    }
  };
  return (
    <pre ref={boxRef} className="http-body http-json" onClick={onClick}>
      <div ref={inner} className="http-json-in" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
});
