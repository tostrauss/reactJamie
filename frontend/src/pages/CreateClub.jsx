import { useState, useRef, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { clubs, upload, map as mapApi } from '../utils/api';
import { useToast } from '../context/ToastContext';
import { CATEGORY_HIERARCHY } from '../utils/categories';
import { loadGoogleMaps, onGoogleMapsReady, createPlacesAutocomplete } from '../utils/googleMaps';
import { ALLOWED_COUNTRIES, MARKET_PLACES_OPTIONS } from '../utils/regions';
import { ImageCropModal } from '../components/ImageCropModal';
import { CreateStepsHeader } from '../components/CreateStepsHeader';
import '../styles/create.css';

export const CreateClub = () => {
  const navigate = useNavigate();
  const toast = useToast();
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();

  // Community or official club (Tina 22.10.2026) — the create sheet passes it
  // as ?type=. Read ONCE on mount: the wizard must not change identity between
  // step 1 and step 3, and a deep link without the param is the safe default
  // (a community, which is what this form used to create).
  const [clubType] = useState(() => (searchParams.get('type') === 'official' ? 'official' : 'community'));
  const isOfficial = clubType === 'official';
  // Both branches have their own title/submit/toast; `tt` keeps the JSX from
  // repeating the conditional at every label.
  const tt = (key) => t(`createClub.${isOfficial ? 'official' : 'community'}.${key}`);

  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  // Picked cover photo awaiting crop to the 16:9 banner frame.
  const [cropFile, setCropFile] = useState(null);
  // Location-verify fallback state (when Google Places shows no dropdown).
  const [locationChecking, setLocationChecking] = useState(false);
  const [locationError, setLocationError] = useState('');

  const locationRef     = useRef(null);
  const autocompleteRef = useRef(null);

  const [formData, setFormData] = useState({
    title: '',
    description: '',
    mainCategory: '',
    categories: [], // up to 3 subcategory names; categories[0] = primary
    location: '',
    // 'AT' only after the user picks an Austrian place from the autocomplete
    // dropdown. Manual edits to the location input clear it. step 2 advance
    // is blocked unless this is 'AT' — restricting the dropdown alone doesn't
    // stop someone typing/pasting a foreign address by hand.
    locationCountry: '',
    max_members: 50,
    is_public: true,
    requires_approval: false,
    rules: '',
    image_url: null,
    chat_only_owner: false,
    events_owner_only: true
  });

  const [imagePreview, setImagePreview] = useState(null);
  const imageBlobRef = useRef(null);

  useEffect(() => {
    return () => { if (imageBlobRef.current) URL.revokeObjectURL(imageBlobRef.current); };
  }, []);

  // Start loading the Google Maps script (with places library) on mount so
  // it's ready by the time the user reaches the Standort field on step 2.
  useEffect(() => {
    const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
    if (apiKey) loadGoogleMaps(apiKey);
  }, []);

  // Attach Places Autocomplete to the Standort input once it renders.
  // Picked places must lie in a launch market (utils/regions.js), checked on pick.
  useEffect(() => {
    if (step !== 2) return;
    const attach = () => {
      if (!window.google?.maps?.places) return;
      if (autocompleteRef.current) return;
      if (!locationRef.current) return;
      const handle = createPlacesAutocomplete(locationRef.current, {
        // No componentRestrictions: Places accepts at most 5 countries and we sell
        // in 6 (utils/regions.js), so the 6-country list could break the whole
        // dropdown. The country is checked when a place is PICKED instead.
        fields: ['formatted_address', 'name', 'address_components'],
        ...MARKET_PLACES_OPTIONS,
      });
      const ac = handle.autocomplete;
      ac.addListener('place_changed', () => {
        const place = ac.getPlace();
        const val = place.formatted_address || place.name || '';
        const countryComp = (place.address_components || []).find(c => c.types?.includes('country'));
        const country = countryComp?.short_name || '';
        if (val && ALLOWED_COUNTRIES.includes(country)) {
          setFormData(prev => ({ ...prev, location: val, locationCountry: country }));
        } else if (val) {
          // Outside the launch markets (or no country in the result) → refuse.
          toast.error(t('createClub.step2.locationNotATError'));
          setFormData(prev => ({ ...prev, location: '', locationCountry: '' }));
          if (locationRef.current) locationRef.current.value = '';
        }
      });
      autocompleteRef.current = handle;
    };
    const timer = setTimeout(() => onGoogleMapsReady(attach), 50);
    // The input unmounts when the step changes or the page closes: drop the
    // binding and Google's dropdown, so step 2 re-binds to the new input.
    return () => {
      clearTimeout(timer);
      autocompleteRef.current?.dispose();
      autocompleteRef.current = null;
    };
  }, [step]);

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    if (name === 'location') setLocationError('');
    setFormData(prev => {
      const next = { ...prev, [name]: value };
      // Manual edits to the location field invalidate the verified-AT flag
      // — re-pick from the dropdown, or the geocode fallback re-verifies on Next.
      if (name === 'location') next.locationCountry = '';
      return next;
    });
  };

  // Step 2 → verify the location is in a launch country (AT/DE/CH/IT). If
  // Google Places already confirmed it we advance straight away; otherwise we
  // geocode the typed text server-side (region-restricted) so a valid place is
  // accepted even when Places never showed a dropdown. 'REGION' marks a
  // location the server verifier confirmed without a specific country.
  const handleNext = async () => {
    if (step !== 2) { setStep(step + 1); return; }
    if (formData.locationCountry) { setStep(3); return; }

    const q = formData.location.trim();
    if (!q) return;
    setLocationChecking(true);
    setLocationError('');
    try {
      const res = await mapApi.geocode(q);
      if (res.data?.ok) {
        setFormData(prev => ({ ...prev, locationCountry: 'REGION' }));
        setStep(3);
      } else {
        setLocationError(t('createClub.step2.locationNotInAT'));
      }
    } catch {
      setLocationError(t('createClub.step2.locationCheckError'));
    } finally {
      setLocationChecking(false);
    }
  };

  const handleImageUpload = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      toast.error(t('createClub.imageTooLarge'));
      return;
    }

    // Let the user frame it in the 16:9 banner before uploading.
    setCropFile(file);
  };

  const uploadCover = async (file) => {
    if (imageBlobRef.current) URL.revokeObjectURL(imageBlobRef.current);
    const blobUrl = URL.createObjectURL(file);
    imageBlobRef.current = blobUrl;
    setImagePreview(blobUrl);
    setUploading(true);

    try {
      const res = await upload.image(file);
      setFormData(prev => ({ ...prev, image_url: res.data.url }));
    } catch (err) {
      setError(t('createClub.imageUploadError'));
      toast.error(t('createClub.imageUploadError'));
      // Clear the phantom preview so the user doesn't believe a failed upload
      // attached — formData.image_url stayed null, so the club would be created
      // imageless while the tile still showed the photo.
      if (imageBlobRef.current) { URL.revokeObjectURL(imageBlobRef.current); imageBlobRef.current = null; }
      setImagePreview(null);
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async () => {
    setLoading(true);
    setError('');

    try {
      // Map frontend field names to backend field names
      const response = await clubs.create({
        name: formData.title,
        description: formData.description,
        categories: formData.categories,
        category: formData.categories[0],
        location: formData.location,
        max_members: formData.max_members,
        is_private: !formData.is_public,
        image_url: formData.image_url,
        chat_only_owner: formData.chat_only_owner,
        events_owner_only: formData.events_owner_only,
        type: 'club',
        club_type: clubType
      });

      // Routed by what the SERVER decided, not by what we asked for: a
      // community is approved on creation, an official club lands in the
      // moderation queue (and an admin's club is approved either way). A
      // pending club is invisible to everyone else, so its detail page would
      // be a dead end — home plus an explanation instead.
      // replace, don't push: the create flow must not stay in the history —
      // back on the destination page should lead home, not into the wizard.
      if (response.data?.approval_status === 'pending') {
        toast.success(t('createClub.pendingToast'));
        navigate('/home', { replace: true });
      } else {
        if (!isOfficial) toast.success(t('createClub.community.liveToast'));
        navigate(`/club/${response.data.id}`, { replace: true });
      }
    } catch (err) {
      const msg = err.response?.data?.error || t('createClub.createError');
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const canProceed = () => {
    switch(step) {
      case 1: return formData.title.trim() && formData.categories.length > 0 && !uploading;
      // locationCountry === 'AT' is verified server-side on "Weiter"
      // (handleNext), so Places not showing a dropdown never blocks creation.
      case 2: return !!formData.location.trim();
      case 3: return true;
      default: return false;
    }
  };

  // „Weiter“ on an incomplete step marks what is missing instead of doing
  // nothing behind a grey button (test video 30.11.2026) — as in „Treffen
  // erstellen“. The marks belong to their step and go once a field is filled.
  const [missingStep, setMissingStep] = useState(0);
  const missingOf = (s) => (s === 1
    ? { title: !formData.title.trim(), categories: formData.categories.length === 0 }
    : s === 2 ? { location: !formData.location.trim() } : {});
  const missing = missingStep === step ? missingOf(step) : {};
  const handleWeiter = () => {
    if (!canProceed()) {
      // A picture still uploading is no missing field: the button waits.
      if (uploading) return;
      setMissingStep(step);
      requestAnimationFrame(() => {
        document.querySelector('.create-content .is-missing')?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      });
      return;
    }
    handleNext();
  };

  return (
    // NOT className="page" — see CreateGroup: .page + .create-header would
    // double-count the safe-area inset and leave a dead band above the header.
    <div className="create-page">
      {/* Header with the step row — the same component as „Treffen
          erstellen“; before, community and club had only „1/3“ beside the
          title and a bar (test video 30.11.2026). */}
      <CreateStepsHeader
        title={tt('title')}
        steps={t('createClub.stepsTitles', { returnObjects: true })}
        step={step}
        badge={t('createClub.stepFmt', { current: step })}
        onBack={() => (step > 1 ? setStep(step - 1) : navigate(-1))}
      />

      {error && <div className="error-message">⚠️ {error}</div>}

      {/* Step 1: Basic Info */}
      {step === 1 && (
        <div className="create-content">
          {/* Only an official club waits for us. Said on step 1, not above the
              submit button: here the person can still back out and found a
              community instead, having filled in nothing. */}
          {isOfficial && (
            <p className="form-hint">{t('createClub.official.reviewHint')}</p>
          )}
          <div className="form-section">
            <label className="form-label">{isOfficial ? t('createClub.step1.nameLabel') : t('createClub.community.nameLabel')}</label>
            <input
              type="text"
              name="title"
              value={formData.title}
              onChange={handleInputChange}
              placeholder={t('createClub.step1.namePlaceholder')}
              className={`input${missing.title ? ' is-missing' : ''}`}
              aria-invalid={missing.title || undefined}
              maxLength={100}
            />
            {missing.title && <p className="form-missing">{t('createGroup.missingFill')}</p>}
          </div>

          <div className={`form-section${missing.categories ? ' is-missing' : ''}`}>
            <label className="form-label">{t('createClub.step1.categoryLabel')}</label>
            {missing.categories && <p className="form-missing form-missing--top">{t('createGroup.missingPick')}</p>}
            <div className="main-category-grid">
              {CATEGORY_HIERARCHY.map(cat => (
                <button
                  key={cat.id}
                  type="button"
                  className={`main-category-chip ${formData.mainCategory === cat.id ? 'active' : ''}`}
                  onClick={() => setFormData(prev => ({ ...prev, mainCategory: cat.id }))}
                >
                  <span className="chip-icon">{cat.icon}</span>
                  <span>{cat.label}</span>
                </button>
              ))}
            </div>
          </div>

          {formData.mainCategory && (
            <div className="form-section">
              <label className="form-label">
                {t('createClub.step1.subCategoryLabel')}
                {' '}<span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({formData.categories.length}/3)</span>
              </label>
              {/* Same wrapping chips + removable summary row as „Treffen
                  erstellen“. This used an unstyled .category-grid, so 17
                  sub-categories stacked in one column and pushed description
                  and image off the screen (test video 02.12.2026). */}
              {formData.categories.length > 0 && (
                <div className="cat-selected-row">
                  {formData.categories.map((cat, i) => (
                    <button
                      key={cat}
                      type="button"
                      className={`cat-selected-chip${i === 0 ? ' is-primary' : ''}`}
                      onClick={() => setFormData(prev => ({ ...prev, categories: prev.categories.filter(c => c !== cat) }))}
                    >
                      {i === 0 && <span className="cat-selected-chip__dot" aria-hidden="true" />}
                      <span>{cat}</span>
                      <span className="cat-selected-chip__x" aria-hidden="true">✕</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="activity-grid">
                {CATEGORY_HIERARCHY.find(c => c.id === formData.mainCategory)?.subs.map(sub => {
                  const selected = formData.categories.includes(sub.name);
                  return (
                    <button
                      key={sub.name}
                      type="button"
                      className={`activity-chip ${selected ? 'active' : ''}`}
                      onClick={() => setFormData(prev => {
                        // Toggle; cap at 3. Selections persist across main categories.
                        if (selected) return { ...prev, categories: prev.categories.filter(c => c !== sub.name) };
                        if (prev.categories.length >= 3) return prev;
                        return { ...prev, categories: [...prev.categories, sub.name] };
                      })}
                    >
                      {sub.icon} {sub.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="form-section">
            <label className="form-label">{t('createClub.step1.descLabel')}</label>
            <textarea
              name="description"
              value={formData.description}
              onChange={handleInputChange}
              placeholder={isOfficial ? t('createClub.step1.descPlaceholder') : t('createClub.community.descPlaceholder')}
              className="input textarea"
              rows={4}
            />
          </div>

          <div className="form-section">
            <label className="form-label">{isOfficial ? t('createClub.step1.imageLabel') : t('createClub.community.imageLabel')}</label>
            <div className="image-upload-area">
              {imagePreview ? (
                <div className="image-preview">
                  <img src={imagePreview} alt="" decoding="async" />
                  <button className="remove-image" onClick={() => { if (imageBlobRef.current) { URL.revokeObjectURL(imageBlobRef.current); imageBlobRef.current = null; } setImagePreview(null); setFormData(prev => ({ ...prev, image_url: null })); }}>×</button>
                </div>
              ) : (
                <label className="upload-placeholder">
                  <input type="file" accept="image/*" onChange={handleImageUpload} hidden disabled={uploading} />
                  {/* Same box as in „Gruppe erstellen“: picture icon, label, format hint. */}
                  <div className="upload-icon-wrapper">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <rect x="3" y="3" width="18" height="18" rx="3"/>
                      <circle cx="8.5" cy="8.5" r="1.5"/>
                      <polyline points="21 15 16 10 5 21"/>
                    </svg>
                  </div>
                  <span className="upload-label-text">{uploading ? t('createClub.step1.uploading') : t('createClub.step1.addImage')}</span>
                  {!uploading && <span className="upload-label-hint">{t('createGroup.step1.imageHint')}</span>}
                </label>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Step 2: Settings */}
      {step === 2 && (
        <div className="create-content">
          <div className="form-section">
            <label className="form-label">{t('createClub.step2.locationLabel')}</label>
            <input
              ref={locationRef}
              type="text"
              name="location"
              value={formData.location}
              onChange={handleInputChange}
              placeholder={t('createClub.step2.locationPlaceholder')}
              className={`input${missing.location ? ' is-missing' : ''}`}
              aria-invalid={missing.location || undefined}
              autoComplete="off"
            />
            {missing.location && <p className="form-missing">{t('createGroup.missingFill')}</p>}
            {locationError
              ? <p className="error-message" style={{ marginTop: 8 }}>{locationError}</p>
              : <p className="form-hint">{t('createClub.step2.locationOnlyATHint')}</p>}
          </div>

          <div className="form-section">
            <label className="form-label">{t('createClub.step2.maxLabel')}</label>
            <div className="counter-input">
              <button type="button" className="counter-btn" onClick={() => setFormData(prev => ({ ...prev, max_members: Math.max(5, prev.max_members - 5) }))}>−</button>
              <span className="counter-value">{formData.max_members}</span>
              <button type="button" className="counter-btn" onClick={() => setFormData(prev => ({ ...prev, max_members: Math.min(500, prev.max_members + 5) }))}>+</button>
            </div>
          </div>

          <div className="form-section">
            <label className="form-label">{t('createClub.step2.visibilityLabel')}</label>
            <div className="visibility-toggle">
              <button
                type="button"
                className={`visibility-option ${formData.is_public ? 'active' : ''}`}
                onClick={() => setFormData(prev => ({ ...prev, is_public: true, requires_approval: false }))}
              >
                <span className="visibility-icon">🌍</span>
                <div className="visibility-text">
                  <span className="visibility-title">{t('createClub.step2.public')}</span>
                  <span className="visibility-desc">{t('createClub.step2.publicDesc')}</span>
                </div>
              </button>
              <button
                type="button"
                className={`visibility-option ${!formData.is_public ? 'active' : ''}`}
                onClick={() => setFormData(prev => ({ ...prev, is_public: false, requires_approval: true }))}
              >
                <span className="visibility-icon">🔒</span>
                <div className="visibility-text">
                  <span className="visibility-title">{t('createClub.step2.private')}</span>
                  <span className="visibility-desc">{t('createClub.step2.privateDesc')}</span>
                </div>
              </button>
            </div>
          </div>

          {/* Regeln textarea removed 2026-06: the value was collected into
              formData.rules but never sent to the backend (no rules column),
              so users lost what they typed. Re-add as a real feature (rules
              column + createClub/updateClub + ClubDetail render) when wanted. */}

          <div className="form-section" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'rgba(255,255,255,0.04)', borderRadius: 12, padding: '14px 16px' }}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-white)', marginBottom: 2 }}>
                {t('createClub.step2.chatTitle')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {formData.chat_only_owner ? t('createClub.step2.chatOwnerOnly') : t('createClub.step2.chatAll')}
              </div>
            </div>
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={formData.chat_only_owner}
                onChange={(e) => setFormData(prev => ({ ...prev, chat_only_owner: e.target.checked }))}
              />
              <span className="settings-toggle-slider" />
            </label>
          </div>

          <div className="form-section" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'rgba(255,255,255,0.04)', borderRadius: 12, padding: '14px 16px' }}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-white)', marginBottom: 2 }}>
                {t('createClub.step2.eventsTitle')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {formData.events_owner_only ? t('createClub.step2.eventsOwnerOnly') : t('createClub.step2.eventsAll')}
              </div>
            </div>
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={formData.events_owner_only}
                onChange={(e) => setFormData(prev => ({ ...prev, events_owner_only: e.target.checked }))}
              />
              <span className="settings-toggle-slider" />
            </label>
          </div>
        </div>
      )}

      {/* Step 3: Preview */}
      {step === 3 && (
        <div className="create-content">
          <h2 className="preview-title">{t('createClub.step3.title')}</h2>

          <div className="preview-card">
            {imagePreview ? (
              <img src={imagePreview} alt="" className="preview-image" decoding="async" />
            ) : (
              <div className="preview-image-placeholder"><span>🏆</span></div>
            )}

            <div className="preview-content">
              <div className="preview-badges">
                <span className="preview-badge type">{t('createClub.step3.clubBadge')}</span>
                {/* formData.category does not exist in this wizard's state —
                    the badge therefore never rendered. The primary category is
                    categories[0] (see handleSubmit). */}
                {formData.categories[0] && <span className="preview-badge category">{formData.categories[0]}</span>}
                {!formData.is_public && <span className="preview-badge private">{t('createClub.step3.privateBadge')}</span>}
              </div>

              <h3 className="preview-name">{formData.title || t('createClub.step3.fallbackName')}</h3>

              <div className="preview-details">
                <div className="preview-detail">
                  <span className="detail-icon">📍</span>
                  <span>{formData.location || t('createClub.step3.fallbackLocation')}</span>
                </div>
                <div className="preview-detail">
                  <span className="detail-icon">👥</span>
                  <span>{t('createClub.step3.membersMaxFmt', { count: formData.max_members })}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <div className="create-footer">
        {step < 3 ? (
          // Looks unfinished while the step is incomplete, but answers a tap
          // (handleWeiter); only the location check in flight disables it.
          <button
            className={`btn btn-primary btn-block${canProceed() ? '' : ' is-incomplete'}`}
            onClick={handleWeiter}
            aria-disabled={!canProceed() || undefined}
            disabled={locationChecking}
          >
            {locationChecking ? t('createClub.step2.locationChecking') : t('createClub.next')}
          </button>
        ) : (
          <button className="btn btn-primary btn-block" onClick={handleSubmit} disabled={loading}>
            {loading ? t('createClub.submitting') : tt('submit')}
          </button>
        )}
      </div>

      {cropFile && (
        <ImageCropModal
          file={cropFile}
          aspect={16 / 9}
          onConfirm={(cropped) => { setCropFile(null); uploadCover(cropped); }}
          onCancel={() => setCropFile(null)}
        />
      )}
    </div>
  );
};export default CreateClub;
