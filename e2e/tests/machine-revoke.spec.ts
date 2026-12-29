import crypto from "node:crypto";
import { expect, loginAndUnlock, test } from "../src/fixtures.js";

test.describe("Web Settings: Remove / Revoke Registered Machine", () => {
  test("requires two-step confirmation, revokes machine via DELETE /api/machines/{id}, and stays responsive on mobile", async ({
    page,
    qaEnv,
  }) => {
    await loginAndUnlock(page, qaEnv);

    // 1. Mint a one-time pairing token and enroll a disposable test machine so we never disrupt the shared QA machine.
    const pairingResp = await page.request.post(`${qaEnv.hubUrl}/api/machines/pairing-token`, {
      headers: { Origin: new URL(qaEnv.hubUrl).origin },
    });
    expect(pairingResp.status()).toBe(200);
    const { token } = (await pairingResp.json()) as { token: string };

    const disposablePubKey = crypto.randomBytes(32).toString("base64");
    const enrollResp = await page.request.post(`${qaEnv.hubUrl}/api/machines/enroll`, {
      headers: { Origin: new URL(qaEnv.hubUrl).origin },
      data: {
        token,
        name: "Disposable E2E Worker",
        os: "linux",
        machine_pubkey: disposablePubKey,
      },
    });
    expect(enrollResp.status()).toBe(200);
    const { machine_id: disposableId } = (await enrollResp.json()) as { machine_id: string };
    expect(disposableId).toBeTruthy();

    // Reload so the UI immediately reflects the newly enrolled disposable machine.
    await page.reload();
    await expect(page.getByRole("button", { name: "Settings" }).first()).toBeVisible();

    // 2. Open Settings -> Machine & Skills and verify the disposable machine is listed.
    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();

    const row = settingsDialog.getByTestId(`registered-machine-row-${disposableId}`);
    await expect(row).toBeVisible();
    await expect(row).toContainText("Disposable E2E Worker");

    // 3. Click Remove -> must open explicit confirmation WITHOUT revoking yet (anti-misclick).
    await settingsDialog.getByTestId(`revoke-machine-btn-${disposableId}`).click();
    const confirmBox = settingsDialog.getByTestId(`revoke-machine-confirm-${disposableId}`);
    await expect(confirmBox).toBeVisible();
    await expect(confirmBox).toContainText("Remove Disposable E2E Worker?");

    // Cancel must dismiss confirmation and leave machine intact.
    await settingsDialog.getByTestId(`revoke-machine-cancel-${disposableId}`).click();
    await expect(confirmBox).toBeHidden();
    await expect(row).toBeVisible();

    // 4. Verify zero horizontal overflow at Mobile 390x844 while confirmation box is open.
    await page.setViewportSize({ width: 390, height: 844 });
    await settingsDialog.getByTestId(`revoke-machine-btn-${disposableId}`).click();
    await expect(confirmBox).toBeVisible();
    const overflowCheck = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflowCheck.scrollWidth).toBeLessThanOrEqual(overflowCheck.clientWidth + 1);

    // 5. Confirm Remove -> machine disappears from UI and Hub API immediately.
    await settingsDialog.getByTestId(`revoke-machine-submit-${disposableId}`).click();
    await expect(row).toBeHidden();
    await expect(settingsDialog.getByTestId("machine-revoke-notice")).toContainText(
      "Disposable E2E Worker",
    );

    const listResp = await page.request.get(`${qaEnv.hubUrl}/api/machines`);
    expect(listResp.status()).toBe(200);
    const listData = (await listResp.json()) as {
      machines: Array<{ machine_id: string }>;
    };
    expect(listData.machines.some((m) => m.machine_id === disposableId)).toBe(false);
  });
});
