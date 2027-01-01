import { requireOptionalNativeModule } from "expo";

export interface HydraMobileEngineStartResult {
  port: number;
  bootstrapToken: string;
  baseUrl: string;
  controllerId: string;
  controllerPubKey: string;
}

export interface HydraApkInstallResult {
  status: "installer_launched" | "permission_required";
  sha256: string;
}

export interface HydraMobileEngineNative {
  startEngine(
    seedHex: string,
    controllerName?: string
  ): Promise<HydraMobileEngineStartResult>;
  pauseEngine(): Promise<boolean>;
  resumeEngine(): Promise<boolean>;
  stopEngine(): Promise<boolean>;
  downloadUrl(url: string, filename?: string): Promise<boolean>;
  installApkUpdate(
    downloadUrl: string,
    expectedSha256: string,
    versionLabel?: string
  ): Promise<HydraApkInstallResult>;
}

let cachedEngineModule: HydraMobileEngineNative | null | undefined;

export function getHydraMobileEngine(): HydraMobileEngineNative | null {
  if (cachedEngineModule !== undefined) {
    return cachedEngineModule ?? null;
  }
  try {
    cachedEngineModule =
      requireOptionalNativeModule<HydraMobileEngineNative>("HydraMobileEngine");
  } catch {
    cachedEngineModule = null;
  }
  return cachedEngineModule ?? null;
}
