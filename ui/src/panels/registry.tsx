import { t } from "../i18n";
import { Icon } from "../icons/Icon";
import type {
  BottomPanelId,
  LeftPanelId,
  PanelDescriptor,
  PanelVisibilityContext,
} from "./types";

const GRADLE_ICON = <Icon name="build.gradle-tool" size="md" tone="mcp-on" />;
const MAVEN_ICON = <Icon name="build.maven-tool" size="md" tone="java" />;

// TODO(phase-2): migrate Maven and Deps panels to dedicated modular components under this registry.
export function getLeftPanelDescriptors(): PanelDescriptor<LeftPanelId>[] {
  return [
    {
      id: "project",
      zone: "left",
      order: 10,
      title: t("sidebar.project"),
      icon: <Icon name="folder.default" size="md" tone="folder-src" />,
    },
    {
      id: "build",
      zone: "left",
      order: 20,
      title: t("sidebar.build"),
      icon: <Icon name="build.hammer" size="md" tone="debug" />,
    },
    {
      id: "gradle",
      zone: "left",
      order: 30,
      title: "Gradle",
      icon: GRADLE_ICON,
      when: (ctx) => ctx.buildOverview?.build_system === "Gradle",
    },
    {
      id: "maven",
      zone: "left",
      order: 40,
      title: "Maven",
      icon: MAVEN_ICON,
      when: (ctx) => ctx.buildOverview?.build_system === "Maven",
    },
    {
      id: "deps",
      zone: "left",
      order: 50,
      title: t("sidebar.deps"),
      icon: <Icon name="folder.libs" size="md" tone="folder-res" />,
    },
    {
      id: "git",
      zone: "left",
      order: 60,
      title: t("sidebar.git"),
      icon: <Icon name="git.source-control" size="md" tone="java" />,
    },
  ];
}

export function getBottomPanelDescriptors(
  ctx: PanelVisibilityContext
): PanelDescriptor<BottomPanelId>[] {
  return [
    {
      id: "terminal",
      zone: "bottom",
      order: 10,
      title: t("bottom.terminal"),
      icon: <Icon name="term.shell" size="md" tone="info" />,
    },
    {
      id: "run",
      zone: "bottom",
      order: 20,
      title: t("bottom.run"),
      icon: <Icon name="run.play" size="md" tone="run" />,
      dot: (c) => c.runRunning,
    },
    {
      id: "debug",
      zone: "bottom",
      order: 30,
      title: t("bottom.debug"),
      icon: <Icon name="run.debug" size="md" tone="debug" />,
      dot: (c) => c.isDebugActive,
    },
    {
      id: "problems",
      zone: "bottom",
      order: 40,
      title: t("bottom.problems", { count: ctx.diagnosticsCount }),
      icon: <Icon name="diag.warning" size="md" tone="warn" />,
      badge: (c) => (c.diagnosticsCount > 0 ? (c.diagnosticsCount > 99 ? "99+" : c.diagnosticsCount) : null),
    },
    {
      id: "references",
      zone: "bottom",
      order: 50,
      title: t("bottom.references", { count: ctx.referencesCount }),
      icon: <Icon name="nav.references" size="md" tone="folder-res" />,
      badge: (c) => (c.referencesCount > 0 ? (c.referencesCount > 99 ? "99+" : c.referencesCount) : null),
    },
    {
      id: "gradle",
      zone: "bottom",
      order: 60,
      title: "Gradle",
      icon: GRADLE_ICON,
      when: (c) => c.buildOverview?.build_system === "Gradle",
      dot: (c) => c.buildTaskRunning,
    },
    {
      id: "maven",
      zone: "bottom",
      order: 70,
      title: "Maven",
      icon: MAVEN_ICON,
      when: (c) => c.buildOverview?.build_system === "Maven",
      dot: (c) => c.buildTaskRunning,
    },
  ];
}

export function resolveVisiblePanels<TId extends string>(
  descriptors: PanelDescriptor<TId>[],
  ctx: PanelVisibilityContext
): PanelDescriptor<TId>[] {
  return descriptors
    .filter((d) => !d.when || d.when(ctx))
    .sort((a, b) => a.order - b.order);
}
