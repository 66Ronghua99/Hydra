import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EnrollMachineModal } from "./EnrollMachineModal.js";
import { buildRootlessSharedEnrollGuide } from "../utils/tailscaleEnroll.js";

describe("EnrollMachineModal", () => {
  it("renders accessible dialog with fingerprint, enrollment command, and action buttons", () => {
    const html = renderToStaticMarkup(
      React.createElement(EnrollMachineModal, {
        enroll: {
          command: "hydra-agent enroll --hub https://hub.example.com --token tok_abc123",
          fingerprint: "SHA256:9f86d081884c7d659a2feaa0c55ad015",
          expiresAt: 1700000600,
        },
        onClose: () => {},
      })
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Enroll New Machine"');
    expect(html).toContain("Enroll New Machine (10-min one-time token)");
    expect(html).toContain("Owner key fingerprint: SHA256:9f86d081884c7d659a2feaa0c55ad015");
    expect(html).toContain(
      "hydra-agent enroll --hub https://hub.example.com --token tok_abc123"
    );
    expect(html).toContain('data-testid="enroll-desktop-paste-hint"');
    expect(html).toContain("Hydra Desktop");
    expect(html).toContain("Copy Command");
    expect(html).toContain("Close");
  });

  it("renders Rootless Shared Linux (Tailscale UDS) mode without plaintext token or 127.0.0.1 SOCKS5 and with valid ACL JSON", () => {
    const secretToken = "actrl_pair_super_secret_987";
    const html = renderToStaticMarkup(
      React.createElement(EnrollMachineModal, {
        enroll: {
          command: `agent-server enroll --hub https://hydra-mac.tail1234.ts.net --token ${secretToken} --owner-pubkey ed25519:abcd1234`,
          fingerprint: "ed25519:abcd1234",
          expiresAt: 1700000600,
          token: secretToken,
        },
        initialMode: "rootless_shared",
        hubOriginOverride: "https://hydra-mac.tail1234.ts.net",
        onClose: () => {},
      })
    );

    expect(html).toContain('data-testid="enroll-rootless-panel"');
    // Extract wizard and manual command blocks and verify NEITHER contains plaintext token or 127.0.0.1 SOCKS5.
    const wizardMatch = html.match(/data-testid="enroll-rootless-wizard-cmd"[^>]*>([^<]+)</);
    const manualMatch = html.match(/data-testid="enroll-rootless-manual-cmd"[^>]*>([^<]+)</);
    const decodeHtml = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    const wizardText = decodeHtml(wizardMatch?.[1] ?? "");
    const manualText = decodeHtml(manualMatch?.[1] ?? "");
    expect(wizardText).toContain("hydra setup --role worker --rootless --hub 'https://hydra-mac.tail1234.ts.net'");
    expect(manualText).toContain("--hub 'https://hydra-mac.tail1234.ts.net'");
    expect(manualText).toContain("--owner-pubkey 'ed25519:abcd1234'");
    expect(manualText).toContain("--hub-transport tailscale_uds");
    expect(manualText).toContain("--token-file -");
    expect(wizardText).not.toContain(secretToken);
    expect(manualText).not.toContain(secretToken);
    expect(manualText).not.toContain("--token ");
    expect(html).not.toContain("--socks5-server=127.0.0.1");

    // Token is displayed only in the dedicated copy card.
    expect(html).toContain('data-testid="enroll-separate-token"');
    expect(html).toContain(secretToken);

    // ACL template must be valid JSON locked to tag:hydra-worker -> hydra-mac.tail1234.ts.net:443.
    const aclMatch = html.match(/data-testid="enroll-acl-template"[^>]*>([\s\S]*?)<\/pre>/);
    expect(aclMatch?.[1]).toBeTruthy();
    const decodedAcl = aclMatch![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    const parsedAcl = JSON.parse(decodedAcl) as {
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; proto: string; src: string[]; dst: string[] }>;
    };
    expect(parsedAcl.tagOwners["tag:hydra-worker"]).toEqual(["autogroup:admin"]);
    expect(parsedAcl.acls).toHaveLength(1);
    expect(parsedAcl.acls[0]).toEqual({
      action: "accept",
      proto: "tcp",
      src: ["tag:hydra-worker"],
      dst: ["hydra-mac.tail1234.ts.net:443"],
    });
  });

  it("POSIX single-quotes malicious fingerprint metacharacters and IPv6 origins safely", () => {
    const guide = buildRootlessSharedEnrollGuide({
      hubOrigin: "http://[::1]:8080",
      fallbackCommand: "",
      fingerprint: "ed25519:abc; $(id) `whoami` 'quote'\n",
      token: "tok_secret",
    });

    // IPv6 origin is single-quoted so zsh does not treat [::1] as a glob.
    expect(guide.wizardCommand).toBe("hydra setup --role worker --rootless --hub 'http://[::1]:8080'");
    // Malicious metacharacters and single quotes in fingerprint are safely escaped inside POSIX single quotes; newlines stripped.
    expect(guide.manualCommand).toContain("--hub 'http://[::1]:8080'");
    expect(guide.manualCommand).toContain(
      "--owner-pubkey 'ed25519:abc; $(id) `whoami` '\\''quote'\\'''"
    );
    expect(guide.manualCommand).not.toContain("\n");
    expect(guide.manualCommand).not.toContain("tok_secret");
  });
});
