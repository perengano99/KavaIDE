import React, { useEffect, useState } from "react";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { listen } from "@tauri-apps/api/event";
import {
  resolveStacktrace,
  terminalClose,
  terminalSpawn,
  terminalWrite,
  TerminalTabInfo,
} from "../api/tauri";

interface TerminalPanelProps {
  onOpenStacktrace: (path: string, line: number) => void;
}

interface TerminalOutputPayload {
  tab_id: number;
  chunk: string;
}

const STACKTRACE_LINE_RE =
  /(at\s+(?:[\w.$]+\/)?[\w.$]+\.(?:<init>|<clinit>|[\w$]+)\([A-Za-z0-9_$.]+\.java:\d+\)|[A-Za-z0-9_./\\$-]+\.java:\d+:)/g;

export function TerminalPanel({ onOpenStacktrace }: TerminalPanelProps) {
  const [tabs, setTabs] = useState<TerminalTabInfo[]>([]);
  const [activeTab, setActiveTab] = useState<number | null>(null);
  const [buffers, setBuffers] = useState<Record<number, string>>({});
  const [cmdInput, setCmdInput] = useState("");

  useEffect(() => {
    const unlistenPromise = listen<TerminalOutputPayload>("terminal:output", (event) => {
      const { tab_id, chunk } = event.payload;
      setBuffers((prev) => {
        const existing = prev[tab_id] ?? "";
        const combined = existing + chunk;
        const lines = combined.split("\n");
        const trimmed = lines.length > 5000 ? lines.slice(-5000).join("\n") : combined;
        return { ...prev, [tab_id]: trimmed };
      });
    });

    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  const spawnTab = async (shell: "power_shell5" | "cmd") => {
    const info = await terminalSpawn(shell, 120, 24);
    setTabs((prev) => [...prev, info]);
    setActiveTab(info.id);
  };

  const closeTab = async (tabId: number) => {
    await terminalClose(tabId);
    setTabs((prev) => {
      const remaining = prev.filter((t) => t.id !== tabId);
      if (activeTab === tabId)
        setActiveTab(remaining.length > 0 ? remaining[0].id : null);
      return remaining;
    });
  };

  const sendCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeTab === null)
      return;
    await terminalWrite(activeTab, `${cmdInput}\r\n`);
    setCmdInput("");
  };

  const handleLinkClick = async (rawMatch: string) => {
    const resolved = await resolveStacktrace(rawMatch);
    if (resolved)
      onOpenStacktrace(resolved.path, resolved.line);
  };

  const renderTerminalText = (text: string) => {
    const parts = text.split(STACKTRACE_LINE_RE);
    return parts.map((part, idx) => {
      if (STACKTRACE_LINE_RE.test(part)) {
        STACKTRACE_LINE_RE.lastIndex = 0;
        return (
          <span
            key={idx}
            className="stacktrace-link"
            onClick={() => handleLinkClick(part)}
            title="Jump to source location"
          >
            {part}
          </span>
        );
      }
      STACKTRACE_LINE_RE.lastIndex = 0;
      return <span key={idx}>{part}</span>;
    });
  };

  const activeBuffer = activeTab !== null ? buffers[activeTab] ?? "" : "";

  return (
    <div className="terminal-panel">
      <div className="terminal-header">
        <div className="terminal-tabs">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`terminal-tab ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.title}</span>
              <Tooltip content="Cerrar terminal" side="top">
                <button
                  type="button"
                  className="kava-icon-btn xs tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                  aria-label="Cerrar terminal"
                >
                  <Icon name="action.close" size="xs" />
                </button>
              </Tooltip>
            </div>
          ))}
        </div>
        <div className="terminal-controls">
          <Tooltip content="Nueva terminal PowerShell" side="top">
            <button
              type="button"
              className="kava-icon-btn sm"
              onClick={() => spawnTab("power_shell5")}
              aria-label="Nueva terminal PowerShell"
            >
              <Icon name="term.powershell" size="sm" tone="info" />
            </button>
          </Tooltip>
          <Tooltip content="Nueva terminal CMD" side="top">
            <button
              type="button"
              className="kava-icon-btn sm"
              onClick={() => spawnTab("cmd")}
              aria-label="Nueva terminal CMD"
            >
              <Icon name="term.cmd" size="sm" />
            </button>
          </Tooltip>
        </div>
      </div>

      <pre className="terminal-output">
        {activeTab === null ? (
          <span className="empty-hint">Spawn PowerShell or CMD tab to run Java/Maven/Gradle commands.</span>
        ) : (
          renderTerminalText(activeBuffer)
        )}
      </pre>

      {activeTab !== null && (
        <form className="terminal-input-row" onSubmit={sendCommand}>
          <span className="terminal-prompt">&gt;</span>
          <input
            type="text"
            value={cmdInput}
            onChange={(e) => setCmdInput(e.target.value)}
            placeholder="Run command (e.g. javac Main.java; java Main)..."
          />
          <Tooltip content="Enviar comando" side="top">
            <button type="submit" className="kava-icon-btn sm" aria-label="Enviar comando">
              <Icon name="action.send" size="sm" tone="accent" />
            </button>
          </Tooltip>
        </form>
      )}
    </div>
  );
}
