import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { t } from "../i18n";

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    try {
      const win = getCurrentWindow();
      win
        .isMaximized()
        .then((v) => {
          if (active)
            setMaximized(v);
        })
        .catch(() => {});
      win
        .onResized(() => {
          win
            .isMaximized()
            .then((v) => {
              if (active)
                setMaximized(v);
            })
            .catch(() => {});
        })
        .then((fn) => {
          if (active)
            unlisten = fn;
          else
            fn();
        })
        .catch(() => {});
    } catch {}
    return () => {
      active = false;
      if (unlisten)
        unlisten();
    };
  }, []);

  const handleMinimize = () => {
    try {
      void getCurrentWindow().minimize();
    } catch {}
  };

  const handleToggleMaximize = () => {
    try {
      void getCurrentWindow().toggleMaximize();
    } catch {}
  };

  const handleClose = () => {
    try {
      void getCurrentWindow().close();
    } catch {}
  };

  const maxLabel = maximized ? t("window.restore") : t("window.maximize");

  return (
    <div className="win-controls">
      <Tooltip content={t("window.minimize")} side="bottom">
        <button
          type="button"
          className="kava-icon-btn md win-ctrl-btn"
          onClick={handleMinimize}
          aria-label={t("window.minimize")}
        >
          <Icon name="win.minimize" size="sm" />
        </button>
      </Tooltip>
      <Tooltip content={maxLabel} side="bottom">
        <button
          type="button"
          className="kava-icon-btn md win-ctrl-btn"
          onClick={handleToggleMaximize}
          aria-label={maxLabel}
        >
          <Icon name={maximized ? "win.restore" : "win.maximize"} size="xs" />
        </button>
      </Tooltip>
      <Tooltip content={t("window.close")} side="bottom">
        <button
          type="button"
          className="kava-icon-btn md win-ctrl-btn win-ctrl-close"
          onClick={handleClose}
          aria-label={t("window.close")}
        >
          <Icon name="action.close" size="sm" />
        </button>
      </Tooltip>
    </div>
  );
}
