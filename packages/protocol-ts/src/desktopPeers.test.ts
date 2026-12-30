import { afterEach, describe, expect, it, vi } from "vitest";
import { HydraAPIError, HydraClient } from "./index.js";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("HydraClient P2P peer & local pairing APIs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls all peer discovery, probe, pair, list, and remove endpoints with exact contract", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResp({
          peers: [],
          tailscale_available: true,
          lan_available: true,
          scanned_at: 1735500000,
        })
      )
      .mockResolvedValueOnce(
        jsonResp({
          peers: [],
          tailscale_available: false,
          lan_available: true,
          scanned_at: 1735500010,
        })
      )
      .mockResolvedValueOnce(
        jsonResp({
          peer: {
            machine_id: "m_linux_1",
            name: "gpu-box",
            os: "linux",
            arch: "amd64",
            version: "v0.1.0",
            machine_pubkey: "pub-linux",
            addresses: ["100.64.0.99:7331"],
            sources: ["manual"],
            pairable: true,
            already_paired: false,
            is_self: false,
          },
        })
      )
      .mockResolvedValueOnce(
        jsonResp({
          peer: {
            machine_id: "m_linux_1",
            name: "gpu-box",
            machine_pubkey: "pub-linux",
            os: "linux",
            arch: "amd64",
            version: "v0.1.0",
            addresses: ["100.64.0.99:7331"],
            paired_at: 1735500020,
            is_local: false,
            online: true,
            active_address: "100.64.0.99:7331",
          },
        })
      )
      .mockResolvedValueOnce(jsonResp({ peers: [] }))
      .mockResolvedValueOnce(jsonResp({ ok: true }));

    const client = new HydraClient("http://127.0.0.1:18443");

    const d1 = await client.discoverPeers();
    expect(d1.tailscale_available).toBe(true);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:18443/api/peers/discover",
      expect.objectContaining({ credentials: "include" })
    );

    const d2 = await client.discoverPeers({ refresh: true });
    expect(d2.tailscale_available).toBe(false);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:18443/api/peers/discover?refresh=1",
      expect.objectContaining({ credentials: "include" })
    );

    const probed = await client.probePeer("100.64.0.99:7331");
    expect(probed.peer.machine_id).toBe("m_linux_1");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      3,
      "http://127.0.0.1:18443/api/peers/probe",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ address: "100.64.0.99:7331" }),
      })
    );

    const paired = await client.pairPeer({
      address: "100.64.0.99:7331",
      addresses: ["100.64.0.99:7331"],
      code: "482917",
    });
    expect(paired.peer.machine_id).toBe("m_linux_1");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      4,
      "http://127.0.0.1:18443/api/peers/pair",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({
          address: "100.64.0.99:7331",
          addresses: ["100.64.0.99:7331"],
          code: "482917",
        }),
      })
    );

    const listed = await client.listPeers();
    expect(listed.peers).toEqual([]);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      5,
      "http://127.0.0.1:18443/api/peers",
      expect.objectContaining({ credentials: "include" })
    );

    const removed = await client.removePeer("m_linux_1");
    expect(removed).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenNthCalledWith(
      6,
      "http://127.0.0.1:18443/api/peers/m_linux_1",
      expect.objectContaining({ method: "DELETE", credentials: "include" })
    );
  });

  it("calls all local peer status, discoverable, pairing code, and controller revoke endpoints", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResp({
          available: true,
          machine_id: "m_self",
          name: "MacBook",
          peer_listen: "0.0.0.0:7331",
          discoverable: true,
          addresses: ["100.64.0.10:7331", "192.168.1.20:7331"],
          pairing: { active: false, remaining_seconds: 0 },
          controllers: [
            {
              controller_id: "ctrl_local",
              name: "MacBook",
              pubkey: "pk-self",
              paired_at: 1735500000,
              last_seen_at: 1735500000,
              is_local: true,
            },
          ],
        })
      )
      .mockResolvedValueOnce(jsonResp({ discoverable: false }))
      .mockResolvedValueOnce(
        jsonResp({
          active: true,
          code: "482917",
          expires_at: 1735500300,
          remaining_seconds: 300,
        })
      )
      .mockResolvedValueOnce(jsonResp({ active: false, remaining_seconds: 0 }))
      .mockResolvedValueOnce(jsonResp({ ok: true, disconnected: 1 }));

    const client = new HydraClient("http://127.0.0.1:18443");

    const status = await client.getLocalPeerStatus();
    expect(status.available).toBe(true);
    expect(status.controllers[0]?.is_local).toBe(true);

    const disc = await client.setLocalDiscoverable(false);
    expect(disc).toEqual({ discoverable: false });
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:18443/api/local/discoverable",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ discoverable: false }),
      })
    );

    const code = await client.generateLocalPairingCode(300);
    expect(code.code).toBe("482917");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      3,
      "http://127.0.0.1:18443/api/local/pairing-code",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ ttl_seconds: 300 }),
      })
    );

    const cancelled = await client.cancelLocalPairingCode();
    expect(cancelled.active).toBe(false);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      4,
      "http://127.0.0.1:18443/api/local/pairing-code/cancel",
      expect.objectContaining({ method: "POST" })
    );

    const revoked = await client.revokeLocalController("ctrl_remote_1");
    expect(revoked).toEqual({ ok: true, disconnected: 1 });
    expect(fetchSpy).toHaveBeenNthCalledWith(
      5,
      "http://127.0.0.1:18443/api/local/controllers/ctrl_remote_1",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("throws structured HydraAPIError preserving status and PeerAPIErrorCode", async () => {
    const codes = [
      ["ERR_INVALID_CODE", 400],
      ["ERR_CODE_EXPIRED", 410],
      ["ERR_PAIRING_LOCKED", 423],
      ["ERR_RATE_LIMITED", 429],
      ["ERR_PEER_UNREACHABLE", 502],
      ["ERR_INVALID_ADDRESS", 400],
      ["ERR_NOT_DISCOVERABLE", 403],
      ["ERR_CANNOT_REMOVE_LOCAL", 400],
      ["ERR_CANNOT_REVOKE_LOCAL", 400],
    ] as const;

    const client = new HydraClient("http://127.0.0.1:18443");
    for (const [code, status] of codes) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResp({ code, error: `server detail for ${code}` }, status)
      );
      try {
        await client.pairPeer({ address: "100.64.0.9:7331", code: "000000" });
        expect.unreachable(`expected ${code} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(HydraAPIError);
        const apiErr = err as HydraAPIError;
        expect(apiErr.code).toBe(code);
        expect(apiErr.status).toBe(status);
        expect(apiErr.rawError).toBe(`server detail for ${code}`);
      }
    }
  });
});
