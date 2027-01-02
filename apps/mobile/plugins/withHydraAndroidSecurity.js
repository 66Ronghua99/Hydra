const fs = require("node:fs");
const path = require("node:path");
const {
  withAndroidManifest,
  withDangerousMod,
} = require("expo/config-plugins");

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">localhost</domain>
  </domain-config>
</network-security-config>
`;

const FILE_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <cache-path name="hydra_downloads" path="downloads/" />
</paths>
`;

function withHydraAndroidSecurity(config) {
  config = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml"
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, "network_security_config.xml"),
        NETWORK_SECURITY_CONFIG_XML,
        "utf8"
      );
      fs.writeFileSync(
        path.join(xmlDir, "hydra_file_paths.xml"),
        FILE_PATHS_XML,
        "utf8"
      );
      return modConfig;
    },
  ]);

  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    const app = manifest.manifest?.application?.[0];
    if (!app) {
      return modConfig;
    }

    app.$ = app.$ || {};
    // Security invariant: NEVER enable global usesCleartextTraffic="true".
    // Only loopback 127.0.0.1 & localhost are allowed via network_security_config.xml.
    delete app.$["android:usesCleartextTraffic"];
    app.$["android:networkSecurityConfig"] = "@xml/network_security_config";

    const requiredPerms = [
      "android.permission.REQUEST_INSTALL_PACKAGES",
      "android.permission.POST_NOTIFICATIONS",
    ];
    manifest.manifest["uses-permission"] =
      manifest.manifest["uses-permission"] || [];
    for (const perm of requiredPerms) {
      const hasPerm = manifest.manifest["uses-permission"].some(
        (p) => p?.$?.["android:name"] === perm
      );
      if (!hasPerm) {
        manifest.manifest["uses-permission"].push({
          $: { "android:name": perm },
        });
      }
    }

    const authority = "${applicationId}.hydra.fileprovider";
    app.provider = app.provider || [];
    const hasProvider = app.provider.some(
      (p) => p?.$?.["android:authorities"] === authority
    );
    if (!hasProvider) {
      app.provider.push({
        $: {
          "android:name": "androidx.core.content.FileProvider",
          "android:authorities": authority,
          "android:exported": "false",
          "android:grantUriPermissions": "true",
        },
        "meta-data": [
          {
            $: {
              "android:name": "android.support.FILE_PROVIDER_PATHS",
              "android:resource": "@xml/hydra_file_paths",
            },
          },
        ],
      });
    }

    return modConfig;
  });

  return config;
}

module.exports = withHydraAndroidSecurity;
