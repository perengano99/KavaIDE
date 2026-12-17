import type { CSSProperties, ReactNode } from "react";
import type {
  PanelDescriptor,
  PanelVisibilityContext,
  TabBarOrientation,
} from "../panels/types";
import { Tooltip } from "./Tooltip";

interface DockHostProps<TId extends string> {
  kind: "sidebar" | "bottom";
  orientation: TabBarOrientation;
  activeId: TId;
  panels: PanelDescriptor<TId>[];
  ctx: PanelVisibilityContext;
  onSelect: (id: TId) => void;
  style?: CSSProperties;
  extraTabBarEnd?: ReactNode;
  children: ReactNode;
}

export function DockHost<TId extends string>({
  kind,
  orientation,
  activeId,
  panels,
  ctx,
  onSelect,
  style,
  extraTabBarEnd,
  children,
}: DockHostProps<TId>) {
  const containerClass =
    kind === "sidebar" ? `sidebar tabs-${orientation}` : `bottom-pane tabs-${orientation}`;
  const tabsClass = kind === "sidebar" ? "sidebar-tabs" : "bottom-tabs";
  const bodyClass = kind === "sidebar" ? "sidebar-body" : "bottom-body";

  const tabBar = (
    <div className={tabsClass}>
      {panels.map((panel) => {
        const badge = panel.badge?.(ctx) ?? null;
        const showDot = panel.dot?.(ctx) ?? false;
        return (
          <Tooltip
            key={panel.id}
            content={panel.title}
            side={kind === "sidebar" && orientation === "vertical" ? "right" : "bottom"}
          >
            <button
              type="button"
              className={`icon-tab-btn ${activeId === panel.id ? "active" : ""}`}
              onClick={() => onSelect(panel.id)}
              aria-label={panel.title}
            >
              {panel.icon}
              {showDot && <span className="tab-dot" aria-hidden="true" />}
              {badge !== null && (
                <span className="tab-count-badge" aria-hidden="true">
                  {badge}
                </span>
              )}
            </button>
          </Tooltip>
        );
      })}
      {extraTabBarEnd}
    </div>
  );

  if (kind === "sidebar")
    return (
      <aside className={containerClass} style={style}>
        {tabBar}
        <div className={bodyClass}>{children}</div>
      </aside>
    );

  return (
    <section className={containerClass} style={style}>
      {tabBar}
      <div className={bodyClass}>{children}</div>
    </section>
  );
}
