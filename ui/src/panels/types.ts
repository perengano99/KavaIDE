import type { ReactNode } from "react";
import type { BuildOverview, ProjectConfig } from "../api/tauri";

export type DockZone = "left" | "right" | "bottom";
export type TabBarOrientation = "horizontal" | "vertical";

export type LeftPanelId = "project" | "build" | "gradle" | "maven" | "deps" | "git";
export type BottomPanelId =
  | "terminal"
  | "run"
  | "debug"
  | "problems"
  | "references"
  | "gradle"
  | "maven";

export interface PanelVisibilityContext {
  buildOverview: BuildOverview | null;
  projectConfig: ProjectConfig;
  diagnosticsCount: number;
  referencesCount: number;
  runRunning: boolean;
  isDebugActive: boolean;
  buildTaskRunning: boolean;
}

export interface PanelDescriptor<TId extends string = string> {
  id: TId;
  zone: DockZone;
  order: number;
  title: string;
  icon: ReactNode;
  when?: (ctx: PanelVisibilityContext) => boolean;
  badge?: (ctx: PanelVisibilityContext) => string | number | null;
  dot?: (ctx: PanelVisibilityContext) => boolean;
}
