import React from 'react';
import { useTranslation } from 'react-i18next';

/**
 * The head of the three create forms — „Treffen erstellen“, „Community
 * gründen“, „Club gründen“ (test video 30.11.2026: the meetup form had a row
 * of steps with their names, community and club only „1/3“ beside the
 * title). One component, one look: back arrow, title with the current step's
 * name under it, „1/3“, and the row of numbered steps (done ones ticked).
 *
 *   title   the form's heading
 *   steps   the steps' names, in order
 *   step    the current one, 1-based
 *   badge   „1/3“ as the form's own key formats it
 *   onBack  the back arrow (a step back, or out of the form on step 1)
 */
export function CreateStepsHeader({ title, steps, step, badge, onBack }) {
  const { t } = useTranslation();
  const names = Array.isArray(steps) ? steps : [];
  return (
    <>
      <div className="create-header">
        <button type="button" className="create-back-btn" onClick={onBack} aria-label={t('common.back')}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <div className="create-header-center">
          <h1 className="create-title">{title}</h1>
          {names[step - 1] && <p className="create-subtitle">{names[step - 1]}</p>}
        </div>
        <div className="create-step-badge">{badge}</div>
      </div>

      <div className="create-steps" aria-hidden="true">
        {names.map((label, i) => (
          <React.Fragment key={label}>
            <div className={`create-step ${i + 1 < step ? 'done' : ''} ${i + 1 === step ? 'active' : ''}`}>
              <div className="create-step-dot">
                {i + 1 < step ? (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                ) : (
                  <span>{i + 1}</span>
                )}
              </div>
              <span className="create-step-label">{label}</span>
            </div>
            {i < names.length - 1 && (
              <div className={`create-step-line ${i + 1 < step ? 'done' : ''}`} />
            )}
          </React.Fragment>
        ))}
      </div>
    </>
  );
}

export default CreateStepsHeader;
