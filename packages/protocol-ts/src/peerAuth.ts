/**
 * Canonical domain-separated challenge bytes signed during the `/ws/peer`
 * mutual Ed25519 handshake. Byte-for-byte identical to Go
 * `internal/protocol/peer_types.go:PeerAuthChallengeMessage`.
 */

export const PEER_AUTH_DOMAIN = "hydra-peer-ws-auth-v1" as const;

const TEXT_ENCODER = new TextEncoder();

export function buildPeerAuthChallengeMessage(
  machineId: string,
  controllerId: string,
  nonce: string,
  timestamp: number
): Uint8Array {
  if (!machineId || !controllerId || !nonce || !Number.isInteger(timestamp)) {
    throw new Error("Invalid peer auth challenge parameters");
  }
  return TEXT_ENCODER.encode(
    `${PEER_AUTH_DOMAIN}|${machineId}|${controllerId}|${nonce}|${timestamp}`
  );
}
