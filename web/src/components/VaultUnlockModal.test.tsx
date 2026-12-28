import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultKeyManager } from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import { VaultUnlockModal } from "./VaultUnlockModal.js";

describe("VaultUnlockModal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders normally without HTTPS alert when Web Crypto subtle is available", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <VaultUnlockModal
          vault={new VaultKeyManager()}
          vaultSalt="MDEyMzQ1Njc4OWFiY2RlZg=="
          ownerPubKey="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
          onUnlocked={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );

    expect(html).toContain("Unlock Control Signing Key");
    expect(html).not.toContain('role="alert"');
  });

  it("renders actionable HTTPS guidance in en and zh-CN when crypto.subtle is unavailable", () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
      subtle: undefined,
    });

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <VaultUnlockModal
          vault={new VaultKeyManager()}
          vaultSalt="MDEyMzQ1Njc4OWFiY2RlZg=="
          ownerPubKey="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
          onUnlocked={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect(enHtml).toContain('role="alert"');
    expect(enHtml).toContain("HTTPS");

    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <VaultUnlockModal
          vault={new VaultKeyManager()}
          vaultSalt="MDEyMzQ1Njc4OWFiY2RlZg=="
          ownerPubKey="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
          onUnlocked={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect(zhHtml).toContain('role="alert"');
    expect(zhHtml).toContain("HTTPS");
    expect(zhHtml).toContain("Web Crypto");
  });
});
