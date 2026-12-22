"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

const GREEN = "text-success";
const YELLOW = "text-warning";
const RED = "text-danger";
const MAGENTA = "text-info";
const MUTED = "text-text-muted";

const LEVEL_COLORS = {
  log: GREEN,
  info: GREEN,
  warn: YELLOW,
  error: RED,
  debug: MAGENTA,
};

const CONTEXT_COLOR = "text-info";

// "[12:34:56] " | symbols before the tag | "[CONTEXT]" | message
const LINE_RE = /^(\[\d{1,2}:\d{2}:\d{2}\]\s*)?(?:([^\w[\]]*)(\[[A-Za-z][^\]\n]*\]))?([\s\S]*)$/;

function renderEntry({ line, level }) {
  const [, time, symbol, context, message] = line.match(LINE_RE);
  return (
    <span className={LEVEL_COLORS[level] || LEVEL_COLORS.log}>
      {time && <span className={MUTED}>{time}</span>}
      {symbol}
      {context && <span className={CONTEXT_COLOR}>{context}</span>}
      {message}
    </span>
  );
}

export default function ConsoleLogClient() {
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const logRef = useRef(null);

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream?format=entries");

    es.onopen = () => setConnected(true);

    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        setLogs(msg.logs.slice(-CONSOLE_LOG_CONFIG.maxLines));
      } else if (msg.type === "line") {
        setLogs((prev) => {
          const next = [...prev, msg.line];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "lines") {
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "clear") {
        setLogs([]);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
  }, []);

  // Auto-scroll to bottom on new logs
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  return (
    <div className="">
      <Card>
        <div className="flex items-center justify-end px-4 pt-3 pb-2">
          <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
            Clear
          </Button>
        </div>
        <div
          ref={logRef}
          role="log" aria-live="polite" className="bg-surface-2 rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto"
        >
          {logs.length === 0 ? (
            <span className={MUTED}>No console logs yet.</span>
          ) : (
            <div className="space-y-0.5">
              {logs.map((entry, index) => (
                <div className="[content-visibility:auto] [contain-intrinsic-size:auto_1rem]" key={`${index}-${entry.line}`}>{renderEntry(entry)}</div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
