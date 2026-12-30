import React, { useCallback } from "react";
import type { HydraClient, KnownPeerRecord } from "@hydra/protocol";
import { EnrollMachineModal, type EnrollModalState } from "../EnrollMachineModal.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../mobile/MobileBackStackContext.js";
import { AddDeviceModal } from "./AddDeviceModal.js";
import { PairThisDeviceModal } from "./PairThisDeviceModal.js";

export interface DesktopDeviceModalsHostProps {
  client: HydraClient;
  isDesktop: boolean;
  isDesktopLocal: boolean;
  enrollModal: EnrollModalState | null;
  addDeviceOpen: boolean;
  pairThisDeviceOpen: boolean;
  onCloseEnroll: () => void;
  onCloseAddDevice: () => void;
  onClosePairThisDevice: () => void;
  onPeerPaired: (peer: KnownPeerRecord) => void | Promise<void>;
}

export function DesktopDeviceModalsHost({
  client,
  isDesktop,
  isDesktopLocal,
  enrollModal,
  addDeviceOpen,
  pairThisDeviceOpen,
  onCloseEnroll,
  onCloseAddDevice,
  onClosePairThisDevice,
  onPeerPaired,
}: DesktopDeviceModalsHostProps) {
  const closeAddDevice = useCallback(() => onCloseAddDevice(), [onCloseAddDevice]);
  const closePairThisDevice = useCallback(
    () => onClosePairThisDevice(),
    [onClosePairThisDevice]
  );

  useMobileBackLayer({
    id: "app:add-device-modal",
    active: !isDesktop && isDesktopLocal && addDeviceOpen,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeAddDevice,
  });

  useMobileBackLayer({
    id: "app:pair-this-device-modal",
    active: !isDesktop && isDesktopLocal && pairThisDeviceOpen,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closePairThisDevice,
  });

  return (
    <>
      {!isDesktopLocal && enrollModal && (
        <EnrollMachineModal enroll={enrollModal} onClose={onCloseEnroll} />
      )}
      {isDesktopLocal && addDeviceOpen && (
        <AddDeviceModal
          client={client}
          onPaired={onPeerPaired}
          onClose={onCloseAddDevice}
        />
      )}
      {isDesktopLocal && pairThisDeviceOpen && (
        <PairThisDeviceModal client={client} onClose={onClosePairThisDevice} />
      )}
    </>
  );
}
