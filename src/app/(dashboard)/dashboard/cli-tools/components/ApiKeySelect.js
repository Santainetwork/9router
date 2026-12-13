"use client";

import { useEffect, useState } from "react";
import { Modal, Button } from "@/shared/components";
import { readKeyPresets, deleteKeyPreset, subscribeKeyPresets } from "./cliEndpointPresets";

export default function ApiKeySelect({ value, onChange, apiKeys = [], className = "" }) {
  const [savedKeys, setSavedKeys] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftKey, setDraftKey] = useState("");
  const [showDraft, setShowDraft] = useState(false);

  useEffect(() => {
    const sync = () => setSavedKeys(readKeyPresets());
    sync();
    return subscribeKeyPresets(sync);
  }, []);

  useEffect(() => {
    if (pickerOpen) {
      setDraftKey("");
      setShowDraft(false);
    }
  }, [pickerOpen]);

  const mask = (key) => {
    if (!key) return "";
    return key.length <= 12 ? "••••" : `${key.slice(0, 6)}…${key.slice(-4)}`;
  };

  const selected = apiKeys.find((key) => key.key === value) || savedKeys.find((preset) => preset.key === value);
  const selectedLabel = value
    ? selected?.name
      ? `${selected.name} · ${mask(value)}`
      : mask(value)
    : "Select API key";

  const choose = (key) => {
    onChange(key);
    setPickerOpen(false);
  };

  const useCustom = () => {
    const key = draftKey.trim();
    if (key) choose(key);
  };

  const removeSaved = (name) => {
    deleteKeyPreset(name);
    if (savedKeys.some((preset) => preset.name === name && preset.key === value)) {
      onChange("");
    }
  };

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}
        aria-label={`API key: ${selectedLabel}`}
        className="flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-full px-3 text-left text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
      >
        <span className={`min-w-0 truncate font-mono ${value ? "" : "text-text-muted"}`}>
          {selectedLabel}
        </span>
        <span className="material-symbols-outlined shrink-0 text-text-muted" style={{ fontSize: "14px" }}>expand_more</span>
      </button>

      <Modal isOpen={pickerOpen} onClose={() => setPickerOpen(false)} title="Select API Key" size="md">
        <div className="flex flex-col gap-1.5">
          {apiKeys.map((key) => (
            <button
              key={key.key}
              type="button"
              onClick={() => choose(key.key)}
              aria-pressed={value === key.key}
              className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                value === key.key ? "bg-primary/10 text-primary" : "text-text-main hover:bg-surface-2"
              }`}
            >
              <span className="min-w-0 truncate font-mono">{key.name ? `${key.name} · ` : ""}{mask(key.key)}</span>
              {value === key.key && <span className="material-symbols-outlined text-[16px]">check</span>}
            </button>
          ))}
          {canSave && <option value={SAVE_VALUE}>+ Save current as...</option>}
        </select>
        {isSaved && (
          <button type="button" onClick={handleDeleteSaved} className="p-1 text-text-muted hover:text-danger rounded transition-colors shrink-0" title="Delete saved key">
            <span className="material-symbols-outlined text-[14px]">delete</span>
          </button>
        )}
      </div>
      {isCustom && (
        <input
          type="text"
          value={inputValue}
          onChange={handleCustomInput}
          placeholder="sk-..."
          className="w-full min-w-0 px-2 py-2 bg-surface rounded border border-border text-xs focus:outline-none focus:ring-1 focus:ring-primary/50 sm:py-1.5"
        />
      )}    </div>
  );
}
