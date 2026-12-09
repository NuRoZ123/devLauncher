// Briques d'interface des Réglages (façon paramètres Android adaptés au bureau) :
// icônes de catégorie, cartes de groupe, lignes titre/description/contrôle, interrupteurs.
import type { CSSProperties, ReactNode } from "react";

/** Icônes au trait (24×24, couleur courante) des catégories de réglages. */
const ICONS: Record<string, ReactNode> = {
  folder: (
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  ),
  play: <polygon points="6 3 20 12 6 21 6 3" />,
  zap: <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />,
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </>
  ),
  branch: (
    <>
      <line x1="6" x2="6" y1="3" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </>
  ),
  terminal: (
    <>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" x2="20" y1="19" y2="19" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5V19A9 3 0 0 0 21 19V5" />
      <path d="M3 12A9 3 0 0 0 21 12" />
    </>
  ),
  monitor: (
    <>
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </>
  ),
  sparkles: (
    <>
      <path d="M11 3l1.8 4.9L17.7 9.7l-4.9 1.8L11 16.4l-1.8-4.9L4.3 9.7l4.9-1.8z" />
      <path d="M19 15l.8 2.2 2.2.8-2.2.8L19 21l-.8-2.2-2.2-.8 2.2-.8z" />
    </>
  ),
  mouse: (
    <>
      <rect x="5" y="2" width="14" height="20" rx="7" />
      <path d="M12 6v4" />
    </>
  ),
  keyboard: (
    <>
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  folderOpen: (
    <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
  ),
  server: (
    <>
      <rect width="20" height="8" x="2" y="2" rx="2" />
      <rect width="20" height="8" x="2" y="14" rx="2" />
      <line x1="6" x2="6.01" y1="6" y2="6" />
      <line x1="6" x2="6.01" y1="18" y2="18" />
    </>
  ),
  appWindow: (
    <>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="M2 9h20" />
      <path d="M6 4v5" />
    </>
  ),
  box: (
    <>
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </>
  ),
  chevron: <path d="m9 18 6-6-6-6" />,
  pencil: <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />,
  trash: (
    <>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </>
  ),
  external: (
    <>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
      <path d="M21 3v5h-5" />
    </>
  ),
  layers: (
    <>
      <path d="m12 2 10 5-10 5L2 7z" />
      <path d="m2 17 10 5 10-5" />
      <path d="m2 12 10 5 10-5" />
    </>
  ),
};

export function SettingsIcon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {ICONS[name]}
    </svg>
  );
}

/** Pastille ronde teintée contenant l'icône d'une catégorie. */
export function IconBubble({ icon, color, size = "md" }: { icon: string; color: string; size?: "md" | "lg" }) {
  return (
    <span className={"prefs-bubble prefs-bubble-" + size} style={{ "--c": color } as CSSProperties}>
      <SettingsIcon name={icon} size={size === "lg" ? 22 : 17} />
    </span>
  );
}

/** Carte regroupant des réglages liés, avec un intitulé coloré (style Android). */
export function SettingsGroup({
  title,
  desc,
  bare,
  children,
}: {
  title?: string;
  /** Courte explication sous l'intitulé, hors de la carte. */
  desc?: ReactNode;
  /** Sans carte : le contenu fournit lui-même sa barre d'outils et sa carte. */
  bare?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="prefs-group">
      {title && <h3 className="prefs-group-title">{title}</h3>}
      {desc && <p className="prefs-group-desc">{desc}</p>}
      {bare ? children : <div className="prefs-card">{children}</div>}
    </section>
  );
}

/**
 * Ligne de réglage : titre + description à gauche, contrôle à droite.
 * `stacked` place le contrôle sous le texte, sur toute la largeur (champs, listes).
 */
export function SettingRow({
  title,
  desc,
  error,
  stacked,
  children,
}: {
  title?: ReactNode;
  desc?: ReactNode;
  error?: ReactNode;
  stacked?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={"prefs-row" + (stacked ? " stacked" : "")}>
      {(title || desc || error) && (
        <div className="prefs-row-text">
          {title && <div className="prefs-row-title">{title}</div>}
          {desc && <div className="prefs-row-desc">{desc}</div>}
          {error && <div className="prefs-row-error">{error}</div>}
        </div>
      )}
      {children && <div className="prefs-row-control">{children}</div>}
    </div>
  );
}

/** Interrupteur (case à cocher stylée). */
export function Switch({
  checked,
  onChange,
  title,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  title?: string;
}) {
  return (
    <input
      type="checkbox"
      role="switch"
      className="prefs-switch"
      checked={checked}
      title={title}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

/** Ligne entièrement cliquable portant un interrupteur. */
export function SwitchRow({
  title,
  desc,
  checked,
  onChange,
  extra,
}: {
  title: ReactNode;
  desc?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  extra?: ReactNode;
}) {
  return (
    <label className="prefs-row prefs-row-click">
      <div className="prefs-row-text">
        <div className="prefs-row-title">
          {title}
          {extra}
        </div>
        {desc && <div className="prefs-row-desc">{desc}</div>}
      </div>
      <div className="prefs-row-control">
        <Switch checked={checked} onChange={onChange} />
      </div>
    </label>
  );
}

/** Choix segmenté (pilules). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="prefs-segmented" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          className={value === o.value ? "on" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Ligne de liste lisible (façon Android) : avatar, titre, sous-titre, éléments à droite.
 * Si `editor` est fourni, un clic sur la ligne déplie l'éditeur juste en dessous.
 */
export function ListRow({
  leading,
  title,
  subtitle,
  trailing,
  open,
  onToggle,
  editor,
  dim,
}: {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  editor?: ReactNode;
  dim?: boolean;
}) {
  const clickable = !!onToggle;
  return (
    <div className={"plist-item" + (open ? " open" : "") + (dim ? " dim" : "")}>
      <div
        className={"plist-row" + (clickable ? " clickable" : "")}
        onClick={onToggle}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        onKeyDown={(e) => {
          if (clickable && (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
            e.preventDefault();
            onToggle?.();
          }
        }}
      >
        {leading && <div className="plist-leading">{leading}</div>}
        <div className="plist-text">
          <div className="plist-title">{title}</div>
          {subtitle && <div className="plist-sub">{subtitle}</div>}
        </div>
        {trailing && (
          <div className="plist-trailing" onClick={(e) => e.stopPropagation()}>
            {trailing}
          </div>
        )}
        {editor !== undefined && (
          <span className="plist-chevron">
            <SettingsIcon name="chevron" size={16} />
          </span>
        )}
      </div>
      {open && editor && <div className="plist-editor">{editor}</div>}
    </div>
  );
}

/** Ligne « + Ajouter… » en bas d'une liste. */
export function AddRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="plist-add" onClick={onClick}>
      <span className="plist-add-ico">
        <SettingsIcon name="plus" size={16} />
      </span>
      {label}
    </button>
  );
}

/** Petit bouton rond à icône (éditer, ouvrir, supprimer…). */
export function IconButton({
  icon,
  title,
  onClick,
  danger,
}: {
  icon: string;
  title: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className={"plist-icon-btn" + (danger ? " danger" : "")}
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <SettingsIcon name={icon} size={15} />
    </button>
  );
}

/** Champ libellé au-dessus, dans un éditeur déplié. */
export function EditField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="plist-field">
      <span>{label}</span>
      {children}
    </label>
  );
}
