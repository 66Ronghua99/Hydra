import { describe, expect, it } from "vitest";
import { encodeQRMatrix, normalizeHubOriginForQR, qrMatrixToSvgPath } from "./qrcode";

describe("desktop offline QR encoder", () => {
  it("strips credentials, path, query, and hash so QR encodes ONLY Hub origin", () => {
    expect(
      normalizeHubOriginForQR("https://user:pass@hydra-mac.tail1234.ts.net:443/login?token=secret#hash")
    ).toBe("https://hydra-mac.tail1234.ts.net");
    expect(normalizeHubOriginForQR("https://hydra-mac.tail1234.ts.net:8443/app")).toBe(
      "https://hydra-mac.tail1234.ts.net:8443"
    );
    expect(normalizeHubOriginForQR("javascript:alert(1)")).toBeNull();
    expect(normalizeHubOriginForQR("file:///etc/passwd")).toBeNull();
  });

  it("generates a valid QR matrix and crisp SVG path locally", () => {
    const m = encodeQRMatrix("https://hydra-mac.tail1234.ts.net");
    expect(m.size).toBe(m.version * 4 + 17);
    expect(m.modules[0][0]).toBe(true);
    expect(m.modules[3][3]).toBe(true);
    expect(m.modules[m.size - 8][8]).toBe(true);

    const svg = qrMatrixToSvgPath(m, 4);
    expect(svg.viewBoxSize).toBe(m.size + 8);
    expect(svg.pathData.length).toBeGreaterThan(200);
  });
});
