import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopWriteSigner, HydraClient, type SignedWriteEnvelope } from "./index.js";

describe("DesktopWriteSigner and HydraClient desktop-local APIs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("DesktopWriteSigner is always unlocked, delegates signing, and treats lock() as no-op", async () => {
    const mockEnvelope: SignedWriteEnvelope<{ mode: string }> = {
      req_id: "req-1",
      machine_id: "m_1",
      action: "set_machine_mode",
      issued_at: 1735500000,
      nonce: "0123456789abcdef0123456789abcdef",
      payload: { mode: "control" },
      owner_sig: "c2lnbmF0dXJl",
    };
    const desktopSignWrite = vi.fn(async () => mockEnvelope);
    const signer = new DesktopWriteSigner({ desktopSignWrite });

    expect(signer.isUnlocked()).toBe(true);
    const signed = await signer.signWriteEnvelope("m_1", "set_machine_mode", { mode: "control" });
    expect(signed).toEqual(mockEnvelope);
    expect(desktopSignWrite).toHaveBeenCalledWith("m_1", "set_machine_mode", { mode: "control" });

    await signer.lock();
    expect(signer.isUnlocked()).toBe(true);
  });

  it("HydraClient.bootstrapDesktopSession posts token with credentials included", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new HydraClient("http://127.0.0.1:18443");
    const res = await client.bootstrapDesktopSession("one-time-token");
    expect(res).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:18443/api/desktop/bootstrap", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "one-time-token" }),
    });
  });

  it("HydraClient.desktopSignWrite returns envelope and fails closed if missing", async () => {
    const envelope: SignedWriteEnvelope<{ text: string }> = {
      req_id: "req-2",
      machine_id: "m_local",
      action: "send_prompt",
      issued_at: 1735500001,
      nonce: "abcdef0123456789abcdef0123456789",
      payload: { text: "hello" },
      owner_sig: "c2ln",
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ envelope }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const client = new HydraClient("http://127.0.0.1:18443");
    const got = await client.desktopSignWrite("m_local", "send_prompt", { text: "hello" });
    expect(got).toEqual(envelope);
    expect(fetchSpy).toHaveBeenNthCalledWith(1, "http://127.0.0.1:18443/api/desktop/sign", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine_id: "m_local",
        action: "send_prompt",
        payload: { text: "hello" },
      }),
    });

    await expect(
      client.desktopSignWrite("m_local", "send_prompt", { text: "missing" })
    ).rejects.toThrow(/missing envelope/i);
  });

  it("HydraClient.me parses desktop_local auth_mode and controller metadata", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          auth_mode: "desktop_local",
          vault_salt: "",
          owner_pubkey: "pub123",
          controller_id: "ctrl_1",
          controller_pubkey: "pub123",
          controller_name: "MacBook-Pro",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = new HydraClient("http://127.0.0.1:18443");
    const me = await client.me();
    expect(me).toEqual({
      auth_mode: "desktop_local",
      vault_salt: "",
      owner_pubkey: "pub123",
      controller_id: "ctrl_1",
      controller_pubkey: "pub123",
      controller_name: "MacBook-Pro",
    });
  });
});
