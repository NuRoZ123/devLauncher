// Glisser-déposer de l'arbre du client API (@dnd-kit) : ordre des collections,
// ordre des requêtes / dossiers, et déplacement vers un autre dossier ou une
// autre collection. Un trait montre où l'élément sera inséré, un cadre
// « dedans ». L'état du survol vit ici (contexte) : seules les lignes se
// redessinent pendant le geste, pas tout l'espace de travail.
import { createContext, useContext, useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragMoveEvent,
} from "@dnd-kit/core";
import type { DropPos } from "../../http/model";

type RowKind = "collection" | "folder" | "request";
interface RowData {
  kind: RowKind;
  /** Dossiers contenant la ligne : on ne range pas un dossier dans lui-même. */
  parents: string[];
  label: string;
  /** Collection / dossier actuellement déplié. */
  open?: boolean;
  /** Ligne sélectionnée : tous les éléments qui partent avec elle. */
  group?: string[];
}
interface Hint {
  id: string;
  pos: DropPos;
}

const HintCtx = createContext<{ hint: Hint | null; moving: string[] }>({ hint: null, moving: [] });
const BLOCK = "block:";
const NONE: string[] = [];

/** Ligne la plus proche verticalement sous le pointeur + position (avant / après / dedans). */
const collision: CollisionDetection = ({ active, droppableContainers, droppableRects, pointerCoordinates: pt }) => {
  if (!pt) return [];
  const a = active.data.current as RowData;
  const moving = a.group ?? [String(active.id)];
  let best: { container: (typeof droppableContainers)[number]; dist: number; pos: DropPos } | null = null;
  for (const c of droppableContainers) {
    const id = String(c.id);
    const r = droppableRects.get(c.id);
    // Une collection se place par rapport aux autres collections (bloc entier), le reste par rapport aux lignes.
    if (!r || id.startsWith(BLOCK) !== (a.kind === "collection")) continue;
    if (pt.x < r.left || pt.x > r.right) continue;
    const dist = pt.y < r.top ? r.top - pt.y : pt.y > r.bottom ? pt.y - r.bottom : 0;
    if (dist > 12 || (best && best.dist <= dist)) continue;
    const d = c.data.current as RowData;
    const ratio = (pt.y - r.top) / r.height;
    let pos: DropPos = ratio < 0.5 ? "before" : "after";
    if (a.kind !== "collection") {
      if (d.kind === "collection") pos = "in";
      // Sous un dossier déplié, « après » tomberait visuellement dedans.
      else if (d.kind === "folder") pos = ratio < 0.25 ? "before" : ratio > 0.75 && !d.open ? "after" : "in";
    }
    best = { container: c, dist, pos };
  }
  if (!best) return [];
  const d = best.container.data.current as RowData;
  const id = String(best.container.id).replace(BLOCK, "");
  if (moving.includes(id) || d.parents.some((p) => moving.includes(p))) return [];
  return [{ id: best.container.id, data: { droppableContainer: best.container, value: 0, pos: best.pos } }];
};

interface Props {
  onMoveCollection: (id: string, target: string, pos: DropPos) => void;
  onMoveNode: (id: string, target: string, pos: DropPos) => void;
  /** Survol prolongé d'une collection / d'un dossier replié : on le déplie. */
  onExpand: (id: string) => void;
  children: ReactNode;
}

export function HttpTreeDnd({ onMoveCollection, onMoveNode, onExpand, children }: Props) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [active, setActive] = useState<{ id: string; data: RowData } | null>(null);
  const [hint, setHint] = useState<Hint | null>(null);
  const hintRef = useRef<Hint | null>(null);
  const expandRef = useRef(onExpand);
  expandRef.current = onExpand;

  const update = (next: Hint | null) => {
    const cur = hintRef.current;
    if (cur?.id === next?.id && cur?.pos === next?.pos) return;
    hintRef.current = next;
    setHint(next);
  };
  const onMove = (e: DragMoveEvent) => {
    const c = e.collisions?.[0];
    update(c ? { id: String(c.id).replace(BLOCK, ""), pos: c.data?.pos as DropPos } : null);
  };

  const hoverId = hint?.pos === "in" ? hint.id : null;
  useEffect(() => {
    if (!hoverId) return;
    const t = setTimeout(() => expandRef.current(hoverId), 600);
    return () => clearTimeout(t);
  }, [hoverId]);

  // Échap annule le déplacement (dnd-kit écoute sur document) sans atteindre
  // l'écouteur de App sur window, qui réduirait le client API.
  useEffect(() => {
    if (!active) return;
    const stop = (e: KeyboardEvent) => e.key === "Escape" && e.stopPropagation();
    document.addEventListener("keydown", stop);
    return () => document.removeEventListener("keydown", stop);
  }, [active]);

  const reset = () => {
    update(null);
    setActive(null);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      onDragStart={(e) => setActive({ id: String(e.active.id), data: e.active.data.current as RowData })}
      onDragMove={onMove}
      onDragOver={onMove}
      onDragCancel={reset}
      onDragEnd={(e) => {
        const h = hintRef.current;
        reset();
        if (!h) return;
        const collection = (e.active.data.current as RowData).kind === "collection";
        (collection ? onMoveCollection : onMoveNode)(String(e.active.id), h.id, h.pos);
      }}
    >
      <HintCtx.Provider value={{ hint, moving: active ? (active.data.group ?? [active.id]) : NONE }}>{children}</HintCtx.Provider>
      {createPortal(
        <DragOverlay dropAnimation={null} zIndex={400}>
          {active && (
            <div className="http-drag-ghost">
              {(active.data.group?.length ?? 1) > 1 ? `${active.data.group!.length} éléments` : active.data.label}
            </div>
          )}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

interface RowProps extends HTMLAttributes<HTMLDivElement> {
  nodeId: string;
  data: RowData;
  /** Glissement désactivé (filtre actif, renommage en cours). */
  fixed?: boolean;
}

/** Ligne de l'arbre, déplaçable en entier (le clic simple reste un clic). */
export function TreeRow({ nodeId, data, fixed, className, children, ...rest }: RowProps) {
  const drag = useDraggable({ id: nodeId, data, disabled: fixed });
  const drop = useDroppable({ id: nodeId, data });
  const { hint, moving } = useContext(HintCtx);
  // Pour une collection, le trait est porté par le bloc entier (TreeBlock).
  const mark = hint?.id === nodeId && (data.kind !== "collection" || hint.pos === "in") ? ` drop-${hint.pos}` : "";
  return (
    <div
      ref={(el) => {
        drag.setNodeRef(el);
        drop.setNodeRef(el);
      }}
      className={(className ?? "") + mark + (moving.includes(nodeId) ? " dragging" : "")}
      {...rest}
      {...drag.listeners}
    >
      {children}
    </div>
  );
}

/** Bloc d'une collection (entête + contenu) : cible du réordonnancement des collections. */
export function TreeBlock({ colId, className, children }: { colId: string; className: string; children: ReactNode }) {
  const { setNodeRef } = useDroppable({
    id: BLOCK + colId,
    data: { kind: "collection", parents: [], label: "" } satisfies RowData,
  });
  const { hint } = useContext(HintCtx);
  const mark = hint?.id === colId && hint.pos !== "in" ? ` drop-${hint.pos}` : "";
  return (
    <div ref={setNodeRef} className={className + mark}>
      {children}
    </div>
  );
}
