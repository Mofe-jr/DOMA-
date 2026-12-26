/**
 * DOMA.ng - Listing page (listing.html?id=…)
 * One home in full: photo/video gallery, details, map, and ways to reach the
 * agent (in-app chat when they take chats on DOMA, WhatsApp, directions).
 * Loaded after app.js, whose card helpers and demo listings it reuses.
 */
(function () {
  const params = new URLSearchParams(window.location.search);
  const listingId = params.get('id') || '';
  const wantsChat = params.get('chat') === '1';
  const $ = (id) => document.getElementById(id);

  // The gallery shows full-size demo photos, not the small card versions.
  const fullSize = (url) => String(url || '').replace(/^assets\/images\/([\w-]+)-sm\.webp$/, 'assets/images/$1.jpg');

  async function findListing() {
    const all = window.DOMA_CLOUD ? await window.DOMA_CLOUD.getListings() : null;
    const pool = Array.isArray(all) ? all : DEMO_LISTINGS.map(l => withPlatformFee({ ...l, isSample: true }));
    let listing = pool.find(l => l.id === listingId) || null;
    // Not live: still visible to its own agent and to admins.
    if (!listing && Array.isArray(all) && window.DOMA_CLOUD) listing = await window.DOMA_CLOUD.getListing(listingId);
    if (!listing) {
      const demo = DEMO_LISTINGS.find(l => l.id === listingId);
      if (demo) listing = withPlatformFee({ ...demo, isSample: true });
    }
    return { listing, pool };
  }

  function renderGallery(item) {
    const slides = cardSlides(item).map(slide => ({ ...slide, url: fullSize(slide.url), poster: fullSize(slide.poster) }));
    const box = $('listing-gallery');
    if (!slides.length) {
      box.innerHTML = `<div class="listing-gallery-frame"><div class="card-media-placeholder">${icon('image')}</div></div>`;
      return;
    }
    const many = slides.length > 1;
    box.innerHTML = `
      <div class="listing-gallery-frame${slides[0].type === 'video' ? ' is-video' : ''}">
        <div class="listing-gallery-stage" id="gallery-stage">${cardSlideHtml(slides[0], item.title)}</div>
        ${many ? `
          <button type="button" class="card-media-nav prev" data-gallery-step="-1" aria-label="Previous photo or video">${icon('chevron-right')}</button>
          <button type="button" class="card-media-nav next" data-gallery-step="1" aria-label="Next photo or video">${icon('chevron-right')}</button>
          <span class="card-media-count" aria-live="polite">${icon('camera')}<span id="gallery-position">1</span>/${slides.length}</span>
        ` : ''}
      </div>
      ${many ? `
        <div class="listing-thumbs" role="group" aria-label="All photos and videos">
          ${slides.map((slide, index) => {
            const still = slide.type === 'video' ? slide.poster : slide.url;
            return `
              <button type="button" class="listing-thumb${index === 0 ? ' active' : ''}" data-gallery-index="${index}" aria-label="${slide.type === 'video' ? 'Video' : 'Photo'} ${index + 1}">
                ${still ? `<img src="${escapeHtml(still)}" alt="" loading="lazy" decoding="async">` : ''}
                ${slide.type === 'video' ? `<span class="listing-thumb-play" aria-hidden="true">▶</span>` : ''}
              </button>`;
          }).join('')}
        </div>
      ` : ''}
    `;
    if (!many) return;

    let current = 0;
    const frame = box.querySelector('.listing-gallery-frame');
    const show = (index) => {
      current = (index + slides.length) % slides.length;
      $('gallery-stage').innerHTML = cardSlideHtml(slides[current], item.title);
      frame.classList.toggle('is-video', slides[current].type === 'video');
      $('gallery-position').textContent = String(current + 1);
      box.querySelectorAll('.listing-thumb').forEach((thumb, i) => thumb.classList.toggle('active', i === current));
    };
    box.addEventListener('click', (e) => {
      const step = e.target.closest('[data-gallery-step]');
      const thumb = e.target.closest('[data-gallery-index]');
      if (step) show(current + Number(step.dataset.galleryStep));
      if (thumb) show(Number(thumb.dataset.galleryIndex));
    });
    frame.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') show(current - 1);
      if (e.key === 'ArrowRight') show(current + 1);
    });
  }

  function renderSummary(item) {
    const distance = listingDistanceText(item);
    const cleanPhone = (item.agentPhone || '').replace(/[^0-9]/g, '');
    const waLink = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(`Hello, I saw your listing on DOMA: "${item.title}" (${item.priceFormatted}) in ${item.area}, ${item.state}. Is it available?`)}` : '';
    const directions = `https://www.google.com/maps/dir/?api=1&destination=${item.lat || 6.4474},${item.lng || 3.4723}`;
    const verified = item.agentId && !item.isSample;
    const agentName = item.agentName || 'Agent';
    const saved = getWishlist().includes(item.id);
    const rent = rentPaymentBreakdown(item.rent ?? item.price);
    const payBase = `payment.html?listing=${encodeURIComponent(item.id)}`;
    const naira = (n) => `₦${Math.round(n).toLocaleString('en-NG')}`;

    $('listing-summary').innerHTML = `
      <div class="listing-badges">
        ${typeBadgeHtml(item.type)}
        ${(item.price || 0) <= 300000 ? `<span class="card-badge budget">${icon('tag')}Under ₦300k</span>` : ''}
        ${item.isSample ? '<span class="card-badge sample">Sample</span>' : ''}
      </div>
      <div class="listing-price">${escapeHtml(item.priceFormatted)}<span>${escapeHtml(item.period || '')}</span></div>
      <h1 class="listing-title">${escapeHtml(item.title)}</h1>
      <p class="listing-place">${icon('pin')}<span>${escapeHtml(listingPlaceText(item))}</span></p>
      ${distance ? `<p class="listing-distance">${icon(distance.icon)}<span>${escapeHtml(distance.text)}</span></p>` : ''}

      <div class="listing-pay">
        <div class="listing-pay-head">${icon('shield')}<strong>Pay safely through DOMA</strong></div>
        ${item.isSample ? `
          <p class="listing-pay-note">This is a sample listing, so it cannot be paid for.</p>
        ` : `
          <a class="btn-primary listing-action-wide" href="${escapeHtml(payBase)}&type=inspection">${icon('calendar')}Pay ${naira(DOMA_PAYMENTS.inspectionFee)} to inspect</a>
          <a class="btn-secondary listing-action-wide" href="${escapeHtml(payBase)}&type=rent">${icon('lock')}Pay rent through DOMA · ${naira(rent.total)}</a>
          <p class="listing-pay-note">The price includes DOMA's 3% secure-payment fee (${naira(rent.fee)}). DOMA holds your rent and pays the agent ${naira(rent.base)} only after you have moved in.</p>
        `}
      </div>

      <div class="listing-actions">
        <button type="button" class="btn-secondary listing-action-wide" id="btn-listing-chat" hidden>${icon('message')}Chat with the agent</button>
        ${waLink ? `<a href="${waLink}" target="_blank" rel="noopener noreferrer" class="btn-whatsapp listing-action-wide">${icon('phone')}WhatsApp the agent</a>` : ''}
        <div class="listing-action-row">
          <a href="${directions}" target="_blank" rel="noopener noreferrer" class="btn-secondary btn-sm">${icon('navigation')}Directions</a>
          <button type="button" class="btn-secondary btn-sm${saved ? ' is-saved' : ''}" id="btn-listing-save" aria-pressed="${saved}">${icon('heart')}<span>${saved ? 'Saved' : 'Save'}</span></button>
          <button type="button" class="btn-secondary btn-sm" id="btn-listing-share">${icon('external')}Share</button>
        </div>
      </div>

      <div class="listing-agent">
        <div class="agent-avatar" aria-hidden="true">${escapeHtml(agentName.trim()[0].toUpperCase())}</div>
        <div class="listing-agent-text">
          <div class="agent-name"><span>${escapeHtml(agentName)}</span>${verified ? `<span class="kyc-tick" title="KYC-verified agent">${icon('shield')}</span>` : ''}</div>
          <div class="agent-agency">${escapeHtml(item.agentAgency || (verified ? 'KYC-verified agent' : ''))}</div>
        </div>
      </div>
      <p class="listing-safety">${icon('shield')}<span>Pay inspection fees and rent only through DOMA. An agent who asks you to pay them directly is not covered by DOMA's protection.</span></p>
    `;

    const saveBtn = $('btn-listing-save');
    saveBtn.addEventListener('click', () => {
      const list = getWishlist();
      const nowSaved = !list.includes(item.id);
      setWishlist(nowSaved ? [...list, item.id] : list.filter(id => id !== item.id));
      saveBtn.classList.toggle('is-saved', nowSaved);
      saveBtn.setAttribute('aria-pressed', String(nowSaved));
      saveBtn.querySelector('span').textContent = nowSaved ? 'Saved' : 'Save';
      showToast(nowSaved ? 'Saved to your list.' : 'Removed from your list.');
    });

    $('btn-listing-share').addEventListener('click', async () => {
      const url = window.location.href.replace(/[?&]chat=1/, '');
      try {
        if (navigator.share) {
          await navigator.share({ title: item.title, text: `${item.title} — ${item.priceFormatted}${item.period || ''} on DOMA`, url });
        } else {
          await navigator.clipboard.writeText(url);
          showToast('Link copied.');
        }
      } catch (e) {
        // Share sheet closed: nothing to do.
      }
    });

    const chatBtn = $('btn-listing-chat');
    chatBtn.addEventListener('click', () => openListingChat(item.id, chatBtn));
    if (!item.isSample) {
      chatEnabledFor(item.id).then(enabled => {
        chatBtn.hidden = !enabled;
        if (wantsChat) {
          if (enabled) openListingChat(item.id, chatBtn);
          else showToast('This agent takes enquiries on WhatsApp.', 'info');
        }
      });
    }
  }

  function renderDetails(item) {
    const facts = [
      ['Type', (LISTING_TYPES[item.type] || LISTING_TYPES.house).label],
      ['Price', `${item.priceFormatted}${item.period || ''}`],
      ['Includes', item.platformFee ? `DOMA's 3% secure-payment fee (₦${Math.round(item.platformFee).toLocaleString('en-NG')})` : ''],
      ['What is let', item.spec1],
      ['Features', item.spec2],
      ['Area', [item.area, item.state].filter(Boolean).join(', ')],
      ['Address', item.address && item.address.toLowerCase() !== String(item.area || '').toLowerCase() ? item.address : ''],
      ['Nearby campus', item.campus && item.campus !== 'none' ? item.campus : ''],
      ['Distance', item.campusDist],
      ['Listed', item.createdAt ? new Date(item.createdAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }) : '']
    ].filter(([, val]) => val);
    $('listing-details').innerHTML = `
      <h2>Details</h2>
      <dl class="listing-facts">
        ${facts.map(([label, val]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(val)}</dd></div>`).join('')}
      </dl>
    `;
  }

  function renderMap(item) {
    const holder = $('listing-map');
    if (!window.L || !holder) {
      $('listing-map-section').hidden = true;
      return;
    }
    const lat = item.lat || 6.4474;
    const lng = item.lng || 3.4723;
    const map = L.map(holder, { scrollWheelZoom: false, zoomControl: true }).setView([lat, lng], 15);
    map.attributionControl.setPrefix(false);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(map);
    // Positions are approximate (the area, not the door), so show an area, not a pin.
    L.circle([lat, lng], { radius: 350, color: '#ffd000', weight: 2, fillColor: '#ffd000', fillOpacity: 0.18 }).addTo(map);
    $('listing-map-link').href = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

    // The nearby campus, with a dashed line and the straight-line distance to it.
    const campus = item.campus && item.campus !== 'none' ? findCampus(item.campus) : null;
    if (campus) {
      const km = map.distance([lat, lng], [campus.lat, campus.lng]) / 1000;
      const label = `${campus.short} · about ${km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`} away`;
      L.polyline([[lat, lng], [campus.lat, campus.lng]], { color: '#60a5fa', weight: 2, dashArray: '6 6' }).addTo(map);
      L.circleMarker([campus.lat, campus.lng], { radius: 7, color: '#60a5fa', weight: 2, fillColor: '#0a0a0b', fillOpacity: 1 })
        .addTo(map)
        .bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -8], className: 'listing-map-campus-label' });
      map.fitBounds(L.latLngBounds([[lat, lng], [campus.lat, campus.lng]]).pad(0.35), { maxZoom: 16 });
    }
  }

  function renderSimilar(item, pool) {
    const others = pool.filter(l => l.id !== item.id);
    const sameKind = others.filter(l => l.state === item.state && l.type === item.type);
    const picks = (sameKind.length >= 3 ? sameKind : [...sameKind, ...others.filter(l => l.state === item.state && l.type !== item.type), ...others.filter(l => l.state !== item.state)]).slice(0, 3);
    if (!picks.length) return;
    $('similar-grid').replaceChildren(...picks.map(createPropertyCardElement));
    $('listing-similar').hidden = false;
  }

  async function init() {
    if (!listingId) {
      $('listing-loading').hidden = true;
      $('listing-missing').hidden = false;
      return;
    }
    const { listing, pool } = await findListing();
    $('listing-loading').hidden = true;
    if (!listing) {
      $('listing-missing').hidden = false;
      return;
    }

    document.title = `${listing.title} | DOMA.ng`;
    const description = document.querySelector('meta[name="description"]');
    if (description) description.setAttribute('content', `${listing.title}: ${listing.priceFormatted}${listing.period || ''} in ${listing.area}, ${listing.state}.`);
    const crumb = $('crumb-area');
    crumb.textContent = listing.area || listing.state || 'This area';
    crumb.href = `listings.html?q=${encodeURIComponent(listing.area || listing.state || '')}`;
    $('listing-not-live').hidden = listing.isActive !== false || !!listing.isSample;

    $('listing-view').hidden = false;
    renderGallery(listing);
    renderSummary(listing);
    renderDetails(listing);
    renderMap(listing);
    renderSimilar(listing, pool);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
