import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type { WizardBranch } from "../../utils/wizardOrchestration";

export interface WizardChooseBranchProps {
  t: DesktopMessages;
  canReturnToDashboard: boolean;
  onSelectBranch: (next: WizardBranch) => void;
  onReturnToDashboard: () => void;
}

export function WizardChooseBranch({
  t,
  canReturnToDashboard,
  onSelectBranch,
  onReturnToDashboard,
}: WizardChooseBranchProps) {
  return (
    <section data-testid="welcome-wizard-choose">
      <div className="card">
        <div className="update-row">
          <div>
            <h2>{t.wizard.title}</h2>
            <p className="muted">{t.wizard.subtitle}</p>
          </div>
          {canReturnToDashboard && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onReturnToDashboard}
            >
              {t.backToDashboard}
            </button>
          )}
        </div>

        <div className="role-grid">
          <div
            className="role-card role-card-featured"
            data-testid="wizard-card-local"
            data-tour="wizard-card-local"
          >
            <div>
              <div className="role-card-title-row">
                <h3>{t.wizard.localCardTitle}</h3>
                <span className="pill pill-primary" data-testid="wizard-local-recommended-badge">
                  {t.wizard.recommendedBadge}
                </span>
              </div>
              <p className="muted">{t.wizard.localCardDesc}</p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onSelectBranch("local")}
              data-testid="choose-local-btn"
            >
              {t.wizard.localCardAction}
            </button>
          </div>

          <div
            className="role-card"
            data-testid="wizard-card-worker"
            data-tour="wizard-card-worker"
          >
            <div>
              <h3>{t.wizard.workerCardTitle}</h3>
              <p className="muted">{t.wizard.workerCardDesc}</p>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onSelectBranch("worker")}
              data-testid="choose-worker-btn"
            >
              {t.wizard.workerCardAction}
            </button>
          </div>

          <div className="role-card" data-testid="wizard-card-hub">
            <div>
              <h3>{t.wizard.hubCardTitle}</h3>
              <p className="muted">{t.wizard.hubCardDesc}</p>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onSelectBranch("hub")}
              data-testid="choose-hub-btn"
            >
              {t.wizard.hubCardAction}
            </button>
          </div>

          <div className="role-card" data-testid="wizard-card-launcher">
            <div>
              <h3>{t.wizard.launcherCardTitle}</h3>
              <p className="muted">{t.wizard.launcherCardDesc}</p>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onSelectBranch("launcher")}
              data-testid="choose-launcher-btn"
            >
              {t.wizard.launcherCardAction}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
