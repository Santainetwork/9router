"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Button } from "@/shared/components";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { readPresets, deletePreset, subscribePresets, stripSlash } from "./cliEndpointPresets";

const ensureV1 = (url) => {
  const trimmed = (url || "").replace(/\/+$/, "");
  if (!trimmed) return "";
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
};

const normalizeUrl = (url, withV1) => (withV1 ? ensureV1(url) : stripSlash(url));

const buildOptions = ({ requiresExternalUrl, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl, cloudEnabled, cloudUrl, savedPresets, withV1 }) => {
  const opts = [];
  const wrap = (url) => normalizeUrl(url, withV1);
  if (!requiresExternalUrl) {
    const localUrl = wrap(`http://127.0.0.1:${UPDATER_CONFIG.appPort}`);
    opts.push({ value: "local", label: localUrl, url: localUrl });
  }
  if (tunnelEnabled && tunnelPublicUrl) {
    const u = wrap(tunnelPublicUrl);
    opts.push({ value: "tunnel", label: u, url: u });
  }
  if (tailscaleEnabled && tailscaleUrl) {
    const u = wrap(tailscaleUrl);
    opts.push({ value: "tailscale", label: u, url: u });
  }
  if (cloudEnabled && cloudUrl) {
    const u = wrap(cloudUrl);
    opts.push({ value: "cloud", label: u, url: u });
  }
  savedPresets.forEach((preset) => {
    opts.push({ value: `saved:${preset.name}`, label: preset.baseUrl, url: preset.baseUrl, saved: true, name: preset.name });
  });
  return opts;
};

export default function BaseUrlSelect({
  value,
  onChange,
  requiresExternalUrl = false,
  tunnelEnabled = false,
  tunnelPublicUrl = "",
  tailscaleEnabled = false,
  tailscaleUrl = "",
  cloudEnabled = false,
  cloudUrl = "",
  withV1 = true,
  currentUrl = "",
}) {
  const [savedPresets, setSavedPresets] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftUrl, setDraftUrl] = useState("");
  const appliedCurrentUrlRef = useRef("");

  useEffect(() => {
    const sync = () => setSavedPresets(readPresets());
    sync();
    return subscribePresets(sync);
  }, []);

  useEffect(() => {
    if (pickerOpen) setDraftUrl("");
  }, [pickerOpen]);

  const options = useMemo(
    () => buildOptions({ requiresExternalUrl, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl, cloudEnabled, cloudUrl, savedPresets, withV1 }),
    [requiresExternalUrl, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl, cloudEnabled, cloudUrl, savedPresets, withV1]
  );

  // Adopt the configured URL only when it changes; never overwrite a manual choice.
  useEffect(() => {
    if (!currentUrl) return;
    const desired = normalizeUrl(currentUrl, withV1);
    if (!desired || appliedCurrentUrlRef.current === desired) return;
    appliedCurrentUrlRef.current = desired;
    if (normalizeUrl(value, withV1) === desired) return;
    const match = options.find((option) => normalizeUrl(option.url, withV1) === desired);
    onChange(match ? match.url : desired);
  }, [currentUrl, options, onChange, value, withV1]);

  // First visit: start from the first available endpoint.
  useEffect(() => {
    if (value || currentUrl || !options.length) return;
    onChange(options[0].url);
  }, [value, currentUrl, options, onChange]);

  const selected = options.find((option) => normalizeUrl(option.url, withV1) === normalizeUrl(value, withV1));
  const displayValue = selected?.label || value || "Select endpoint";

  const choose = (url) => {
    onChange(url);
    setPickerOpen(false);
  };

  const useCustom = () => {
    const url = normalizeUrl(draftUrl.trim(), withV1);
    if (url) choose(url);
  };

  const removeSaved = (name, url) => {
    deletePreset(name);
    if (normalizeUrl(value, withV1) === normalizeUrl(url, withV1)) onChange("");
  };

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}
        aria-label={`Endpoint: ${displayValue}`}
        className="flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-full px-3 text-left text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
      >
        <span className={`min-w-0 truncate font-mono ${value ? "" : "text-text-muted"}`}>{displayValue}</span>
        <span className="material-symbols-outlined shrink-0 text-text-muted" style={{ fontSize: "14px" }}>expand_more</span>
      </button>

      <Modal isOpen={pickerOpen} onClose={() => setPickerOpen(false)} title="Select Endpoint" size="md">
        <div className="flex flex-col gap-1.5">
          {options.map((option) => (
            <div key={option.value} className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => choose(option.url)}
                aria-pressed={selected?.value === option.value}
                className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                  selected?.value === option.value ? "bg-primary/10 text-primary" : "text-text-main hover:bg-surface-2"
                }`}
              >
                <span className="min-w-0 truncate font-mono">{option.label}</span>
                {selected?.value === option.value && <span className="material-symbols-outlined text-[16px]">check</span>}
              </button>
              {option.saved && (
                <button
                  type="button"
                  onClick={() => removeSaved(option.name, option.url)}
                  title="Delete saved endpoint"
                  aria-label="Delete saved endpoint"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>delete</span>
                </button>
              )}
            </div>
          ))}
          {canSave && <option value={SAVE_VALUE}>+ Save current as...</option>}
        </select>
        {isSaved && (
          <button type="button" onClick={handleDeleteSaved} className="p-1 text-text-muted hover:text-danger rounded transition-colors shrink-0" title="Delete saved endpoint">
            <span className="material-symbols-outlined text-[14px]">delete</span>
          </button>
        )}
      </div>
      {isCustom && (
        <input
          type="text"
          value={customInput}
          onChange={handleCustomInput}
          placeholder={withV1 ? "https://example.com/v1" : "https://example.com"}
          className="w-full min-w-0 px-2 py-2 bg-surface rounded border border-border text-xs focus:outline-none focus:ring-1 focus:ring-primary/50 sm:py-1.5"
        />
      )}    </div>
  );
}
