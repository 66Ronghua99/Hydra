import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type { CompanionUpdateChannel } from "../../utils/tauriApi";

export interface WizardNetworkOptionsProps {
  t: DesktopMessages;
  showNetAdvanced: boolean;
  onToggleNetAdvanced: () => void;
  channel: CompanionUpdateChannel;
  onChannelChange: (channel: CompanionUpdateChannel) => void;
  mirrorUrl: string;
  onMirrorUrlChange: (url: string) => void;
  proxyUrl: string;
  onProxyUrlChange: (url: string) => void;
  savedRedactedProxy: string;
}

export function WizardNetworkOptions({
  t,
  showNetAdvanced,
  onToggleNetAdvanced,
  channel,
  onChannelChange,
  mirrorUrl,
  onMirrorUrlChange,
  proxyUrl,
  onProxyUrlChange,
  savedRedactedProxy,
}: WizardNetworkOptionsProps) {
  return (
    <div style={{ marginTop: 8 }}>
      <button type="button" className="btn-link" onClick={onToggleNetAdvanced}>
        {showNetAdvanced ? "▾ " : "▸ "}
        {t.wizard.networkAdvancedToggle}
      </button>
      {showNetAdvanced && (
        <div className="form-grid" data-testid="wizard-network-options">
          <label>
            {t.wizard.channelLabel}
            <select
              value={channel}
              onChange={(e) => onChannelChange(e.target.value as CompanionUpdateChannel)}
            >
              <option value="auto">auto</option>
              <option value="release">release</option>
              <option value="dev">dev</option>
            </select>
          </label>
          <label>
            {t.wizard.mirrorLabel}
            <input
              type="url"
              placeholder="https://mirror.example.com"
              value={mirrorUrl}
              onChange={(e) => onMirrorUrlChange(e.target.value)}
            />
          </label>
          <label>
            {t.wizard.proxyLabel}
            <input
              type="text"
              placeholder={savedRedactedProxy || "http://127.0.0.1:7890"}
              value={proxyUrl}
              onChange={(e) => onProxyUrlChange(e.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  );
}
