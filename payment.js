/**
 * DOMA.ng - Secure payments (payment.html)
 *
 *   payment.html?listing=ID&type=inspection   pay ₦5,000 to inspect a home
 *   payment.html?listing=ID&type=rent         pay rent + DOMA's 3% (held until move-in)
 *   payment.html?service=verification|featured   agents' fees
 *   payment.html?pay=PAYMENT_ID               one payment: transfer details, then its progress
 *   payment.html                              your payments
 *
 * Everyone pays DOMA's account by bank transfer (DOMA_PAYMENTS in config.js).
 * The database (supabase_payments.sql) sets every amount and keeps the record.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  const state = { user: null, payments: [] };
  const naira = (n) => `₦${Math.round(Number(n) || 0).toLocaleString('en-NG')}`;
  const dateText = (iso) => (iso ? new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

  const PERIOD_WORDS = { '/year': 'per year', '/month': 'per month', '/semester': 'per semester', ' (2 Yrs)': 'for 2 years' };

  const KIND_LABELS = {
    inspection: 'Inspection fee',
    rent: 'Rent (held by DOMA)',
    verification: 'Agent verification',
    featured: 'Featured listing (30 days)'
  };

  // What each status means for the person paying.
  function statusInfo(p) {
    if (p.status === 'awaiting_transfer') return { label: 'Waiting for your transfer', tone: 'pending' };
    if (p.status === 'submitted') return { label: 'Checking your transfer', tone: 'pending' };
    if (p.status === 'confirmed' && p.kind === 'rent') return { label: p.renter_confirmed_at ? 'Paying the agent' : 'Held safely by DOMA', tone: 'held' };
    if (p.status === 'confirmed') return { label: 'Paid', tone: 'done' };
    if (p.status === 'released') return { label: 'Paid to the agent', tone: 'done' };
    if (p.status === 'refunded') return { label: 'Refunded', tone: 'neutral' };
    if (p.status === 'rejected') return { label: 'Transfer not found', tone: 'problem' };
    return { label: 'Cancelled', tone: 'neutral' };
  }

  function showOnly(id) {
    ['pay-loading', 'pay-gate', 'pay-setup', 'pay-app'].forEach(section => { $(section).hidden = section !== id; });
  }

  function setHeading(title, lede) {
    $('pay-title').textContent = title;
    if (lede) $('pay-lede').textContent = lede;
    document.title = `${title} | DOMA.ng`;
  }

  function copyButton(value, label) {
    return `<button type="button" class="pay-copy" data-copy="${escapeHtml(value)}" aria-label="Copy ${escapeHtml(label)}">${icon('copy')}<span>Copy</span></button>`;
  }

  function breakdownHtml(p) {
    if (p.kind === 'rent') {
      return `
        <dl class="pay-breakdown">
          <div><dt>Rent${PERIOD_WORDS[p.listing_period] ? ` (${PERIOD_WORDS[p.listing_period]})` : ''}</dt><dd>${naira(p.base_amount)}</dd></div>
          <div><dt>DOMA secure-payment fee (3%)</dt><dd>${naira(p.platform_fee)}</dd></div>
          <div class="pay-breakdown-total"><dt>${p.status === 'awaiting_transfer' ? 'Total to send' : 'Total paid'}</dt><dd>${naira(p.total_amount)}</dd></div>
        </dl>`;
    }
    return `
      <dl class="pay-breakdown">
        <div class="pay-breakdown-total"><dt>${escapeHtml(KIND_LABELS[p.kind] || 'Payment')}</dt><dd>${naira(p.total_amount)}</dd></div>
      </dl>`;
  }

  function listingStrip(p) {
    if (!p.listing_id && !p.listing_title) return '';
    const inner = `${icon('home')}<span><strong>${escapeHtml(p.listing_title || 'Listing')}</strong>${p.listing_area ? `<span>${escapeHtml(p.listing_area)}${p.listing_state ? `, ${escapeHtml(p.listing_state)}` : ''}</span>` : ''}</span>`;
    return p.listing_id
      ? `<a class="pay-listing" href="${escapeHtml(listingUrl(p.listing_id))}">${inner}</a>`
      : `<div class="pay-listing">${inner}</div>`;
  }

  function timelineHtml(p) {
    const steps = p.kind === 'rent'
      ? ['Send the money', 'DOMA confirms it', 'Held until you move in', 'Agent is paid']
      : ['Send the money', 'DOMA confirms it', p.kind === 'inspection' ? 'Inspection arranged' : 'Done'];
    const reached = {
      awaiting_transfer: 0, submitted: 1, confirmed: p.kind === 'rent' ? 2 : 2, released: 3, refunded: 2, rejected: 1, cancelled: 0
    }[p.status] ?? 0;
    return `<ol class="pay-timeline">${steps.map((step, i) => `<li class="${i < reached ? 'done' : i === reached ? 'current' : ''}">${escapeHtml(step)}</li>`).join('')}</ol>`;
  }

  // ---- 1. Starting a payment for a listing ----------------------------------
  async function renderStart(kind, listingId) {
    const listing = window.DOMA_CLOUD ? await window.DOMA_CLOUD.getListing(listingId) : null;
    if (!listing || listing.isActive === false) {
      setHeading('This home is not available', 'It may have been rented or removed.');
      $('pay-main').innerHTML = `<div class="pay-panel"><p>You can only pay for homes that are listed now.</p><a href="listings.html" class="btn-primary">Browse homes</a></div>`;
      return;
    }
    const isRent = kind === 'rent';
    const amounts = isRent ? rentPaymentBreakdown(listing.rent ?? listing.price) : { base: 0, fee: DOMA_PAYMENTS.inspectionFee, total: DOMA_PAYMENTS.inspectionFee };
    const image = safeMediaUrl(cardImage(((listing.media || []).find(m => m && m.type !== 'video') || {}).url || ''), '');
    const today = new Date().toISOString().slice(0, 10);
    setHeading(isRent ? 'Pay rent through DOMA' : 'Pay to inspect this home',
      isRent ? 'DOMA holds your rent and pays the agent only after you have moved in.' : 'Pay DOMA, and we arrange the viewing with the agent for you.');

    $('pay-main').innerHTML = `
      <div class="pay-panel">
        <div class="pay-step-tag">Step 1 of 2 · Check the details</div>
        <a class="pay-listing pay-listing-large" href="${escapeHtml(listingUrl(listing.id))}">
          ${image ? `<img src="${escapeHtml(image)}" alt="">` : icon('home')}
          <span><strong>${escapeHtml(listing.title)}</strong><span>${escapeHtml(listing.area)}, ${escapeHtml(listing.state)} · ${escapeHtml(listing.priceFormatted)}${escapeHtml(listing.period || '')}</span></span>
        </a>
        ${isRent ? `
          <dl class="pay-breakdown">
            <div><dt>Rent</dt><dd>${naira(amounts.base)}</dd></div>
            <div><dt>DOMA secure-payment fee (3%)</dt><dd>${naira(amounts.fee)}</dd></div>
            <div class="pay-breakdown-total"><dt>Total</dt><dd>${naira(amounts.total)}</dd></div>
          </dl>
          <p class="muted-text">Only pay rent after you have inspected the home and agreed with the agent. DOMA keeps it until you confirm you have moved in.</p>
        ` : `
          <dl class="pay-breakdown"><div class="pay-breakdown-total"><dt>Inspection fee</dt><dd>${naira(amounts.total)}</dd></div></dl>
          <p class="muted-text">The fee goes to DOMA, not the agent. We call you to fix a time with the agent, so you never pay a stranger to view a house.</p>
        `}
        <form id="pay-start-form" class="pay-form" novalidate>
          <div class="input-group">
            <label for="pay-phone">Your phone number</label>
            <input type="tel" id="pay-phone" class="input-control" required maxlength="20" inputmode="tel" placeholder="e.g. 0803 123 4567" value="${escapeHtml(state.user.phone || '')}">
          </div>
          ${isRent ? '' : `
            <div class="form-row">
              <div class="input-group">
                <label for="pay-date">Preferred day</label>
                <input type="date" id="pay-date" class="input-control" min="${today}">
              </div>
              <div class="input-group">
                <label for="pay-time">Preferred time</label>
                <select id="pay-time" class="input-control">
                  <option value="">Any time</option>
                  <option>Morning (9am - 12pm)</option>
                  <option>Afternoon (12pm - 4pm)</option>
                  <option>Evening (4pm - 6pm)</option>
                </select>
              </div>
            </div>
          `}
          <div class="input-group">
            <label for="pay-note">Note for DOMA (optional)</label>
            <textarea id="pay-note" class="input-control" rows="2" maxlength="500" placeholder="${isRent ? 'e.g. Agreed with the agent after inspection on Saturday' : 'e.g. I can only come at weekends'}"></textarea>
          </div>
          <button type="submit" class="btn-primary btn-block" id="pay-start-btn">${icon('bank')}Continue to bank transfer · ${naira(amounts.total)}</button>
        </form>
      </div>`;

    $('pay-start-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const phone = $('pay-phone').value.trim();
      if (phone.replace(/\D/g, '').length < 10) {
        showToast('Please enter a phone number we can call.', 'error');
        $('pay-phone').focus();
        return;
      }
      const btn = $('pay-start-btn');
      btn.disabled = true;
      try {
        const payment = await window.DOMA_CLOUD.createPayment({
          kind,
          listingId: listing.id,
          phone,
          preferredDate: !isRent && $('pay-date').value ? $('pay-date').value : null,
          preferredTime: !isRent ? $('pay-time').value || null : null,
          note: $('pay-note').value.trim() || null
        });
        history.replaceState(null, '', `payment.html?pay=${encodeURIComponent(payment.id)}`);
        renderPayment(payment);
        loadHistory();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  }

  // ---- 2. Agents' fees --------------------------------------------------------
  async function renderServices(preselect) {
    const isAgent = state.user.role === 'agent';
    setHeading('Payments', 'Pay DOMA by bank transfer. We hold your money and only pay the agent when you are happy.');
    if (!isAgent) {
      $('pay-main').innerHTML = `
        <div class="pay-panel pay-howto">
          <h2>Paying for a home</h2>
          <p>Open the home you like, then tap <strong>Pay to inspect (${naira(DOMA_PAYMENTS.inspectionFee)})</strong> to book a viewing, or <strong>Pay rent through DOMA</strong> once you have agreed with the agent.</p>
          <a href="listings.html" class="btn-primary">${icon('search')}Find a home</a>
        </div>`;
      return;
    }
    let myListings = [];
    try {
      const agent = await window.DOMA_CLOUD.getMyAgent();
      const all = await window.DOMA_CLOUD.getListings();
      myListings = agent && Array.isArray(all) ? all.filter(l => l.agentId === agent.id) : [];
    } catch (e) {}
    $('pay-main').innerHTML = `
      <div class="pay-panel">
        <div class="pay-step-tag">Agent services</div>
        <div class="pay-services" role="radiogroup" aria-label="What are you paying for?">
          <label class="pay-service"><input type="radio" name="pay-service" value="verification"${preselect !== 'featured' ? ' checked' : ''}>
            <span>${icon('shield')}<span><strong>Agent verification &amp; badge · ${naira(DOMA_PAYMENTS.verificationFee)}</strong><span>One-time fee for the KYC review of your CAC and NIN.</span></span></span>
          </label>
          <label class="pay-service"><input type="radio" name="pay-service" value="featured"${preselect === 'featured' ? ' checked' : ''}>
            <span>${icon('star')}<span><strong>Featured listing · ${naira(DOMA_PAYMENTS.featuredFee)}</strong><span>Show one of your listings at the top of search results for 30 days.</span></span></span>
          </label>
        </div>
        <div class="input-group" id="pay-featured-pick" hidden>
          <label for="pay-featured-listing">Listing to feature</label>
          <select id="pay-featured-listing" class="input-control">
            ${myListings.length ? myListings.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.title)}</option>`).join('') : '<option value="">You have no live listings yet</option>'}
          </select>
        </div>
        <button type="button" class="btn-primary btn-block" id="pay-service-btn">${icon('bank')}Continue to bank transfer</button>
      </div>`;
    const pick = () => document.querySelector('input[name="pay-service"]:checked').value;
    const syncPick = () => { $('pay-featured-pick').hidden = pick() !== 'featured'; };
    document.querySelectorAll('input[name="pay-service"]').forEach(r => r.addEventListener('change', syncPick));
    syncPick();
    $('pay-service-btn').addEventListener('click', async () => {
      const kind = pick();
      const listingId = kind === 'featured' ? $('pay-featured-listing').value : null;
      if (kind === 'featured' && !listingId) {
        showToast('Publish a listing first, then feature it.', 'error');
        return;
      }
      const btn = $('pay-service-btn');
      btn.disabled = true;
      try {
        const payment = await window.DOMA_CLOUD.createPayment({ kind, listingId });
        history.replaceState(null, '', `payment.html?pay=${encodeURIComponent(payment.id)}`);
        renderPayment(payment);
        loadHistory();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  }

  // ---- 3. One payment ---------------------------------------------------------
  function renderPayment(p) {
    const info = statusInfo(p);
    setHeading(KIND_LABELS[p.kind] || 'Payment', `Reference ${p.reference}`);
    let body = '';

    if (p.status === 'awaiting_transfer') {
      body = `
        <div class="pay-step-tag">Step 2 of 2 · Send the money</div>
        <p class="pay-intro">Transfer <strong>exactly ${naira(p.total_amount)}</strong> to DOMA from your bank app, then tell us below.</p>
        <div class="pay-bank">
          <div class="pay-bank-row pay-bank-amount"><span>Amount</span><strong>${naira(p.total_amount)}</strong>${copyButton(String(Math.round(p.total_amount)), 'amount')}</div>
          <div class="pay-bank-row"><span>Bank</span><strong>${escapeHtml(DOMA_PAYMENTS.bankName)}</strong></div>
          <div class="pay-bank-row"><span>Account number</span><strong class="mono">${escapeHtml(DOMA_PAYMENTS.accountNumber)}</strong>${copyButton(DOMA_PAYMENTS.accountNumber, 'account number')}</div>
          <div class="pay-bank-row"><span>Account name</span><strong>${escapeHtml(DOMA_PAYMENTS.accountName)}</strong></div>
          <div class="pay-bank-row pay-bank-ref"><span>Narration / reference</span><strong class="mono">${escapeHtml(p.reference)}</strong>${copyButton(p.reference, 'reference')}</div>
        </div>
        <p class="pay-ref-hint">${icon('info')}<span>Put <strong>${escapeHtml(p.reference)}</strong> in the transfer's narration so we can match your payment quickly.</span></p>
        ${breakdownHtml(p)}
        <form id="pay-submit-form" class="pay-form" novalidate>
          <h3>I've sent the money</h3>
          <div class="form-row">
            <div class="input-group">
              <label for="pay-from-name">Name on the account you paid from</label>
              <input type="text" id="pay-from-name" class="input-control" required maxlength="120" value="${escapeHtml(p.payer_name || '')}">
            </div>
            <div class="input-group">
              <label for="pay-from-bank">Bank you paid from</label>
              <input type="text" id="pay-from-bank" class="input-control" maxlength="80" placeholder="e.g. Opay, GTBank, Kuda">
            </div>
          </div>
          <div class="form-row">
            <div class="input-group">
              <label for="pay-from-amount">Amount you sent (₦)</label>
              <input type="number" id="pay-from-amount" class="input-control" required min="1" step="1" inputmode="numeric" value="${Math.round(p.total_amount)}">
            </div>
            <div class="input-group">
              <label for="pay-proof">Receipt screenshot (optional)</label>
              <input type="file" id="pay-proof" class="input-control" accept="image/jpeg,image/png,image/webp,application/pdf">
            </div>
          </div>
          <button type="submit" class="btn-primary btn-block" id="pay-submit-btn">${icon('check-circle')}I've sent ${naira(p.total_amount)}</button>
          <button type="button" class="btn-text-danger pay-cancel" id="pay-cancel-btn">Cancel this payment</button>
        </form>`;
    } else if (p.status === 'submitted') {
      body = `
        <div class="pay-status-card tone-pending">${icon('clock')}<div><strong>We're checking your transfer</strong><p>We match it against DOMA's bank account, usually within a few hours during the day. You will see the update here.</p></div></div>
        ${breakdownHtml(p)}
        <dl class="pay-facts">
          <div><dt>You paid from</dt><dd>${escapeHtml(p.transfer_name || '')}${p.transfer_bank ? ` · ${escapeHtml(p.transfer_bank)}` : ''}</dd></div>
          <div><dt>Amount you sent</dt><dd>${naira(p.transfer_amount)}</dd></div>
          <div><dt>Sent</dt><dd>${escapeHtml(dateText(p.submitted_at))}</dd></div>
        </dl>
        ${problemForm(p)}`;
    } else if (p.status === 'confirmed' && p.kind === 'rent') {
      body = p.renter_confirmed_at
        ? `<div class="pay-status-card tone-done">${icon('check-circle')}<div><strong>Thanks, we're paying the agent</strong><p>You confirmed you moved in on ${escapeHtml(dateText(p.renter_confirmed_at))}. DOMA is sending the rent to the agent now.</p></div></div>`
        : `<div class="pay-status-card tone-held">${icon('lock')}<div><strong>Your rent is held safely by DOMA</strong><p>The agent has not been paid yet. Once you have moved in and have the keys, tap the button below and we will pay the agent.</p></div></div>
           <button type="button" class="btn-primary btn-block" id="pay-move-in-btn">${icon('home')}I've moved in: pay the agent</button>`;
      body += `${breakdownHtml(p)}${p.renter_confirmed_at ? '' : problemForm(p)}`;
    } else if (p.status === 'confirmed') {
      const message = p.kind === 'inspection'
        ? `DOMA will call you on <strong>${escapeHtml(p.payer_phone || 'your phone')}</strong> to fix the viewing with the agent${p.preferred_date ? `, aiming for <strong>${escapeHtml(dateText(p.preferred_date))}</strong>${p.preferred_time ? ` (${escapeHtml(p.preferred_time)})` : ''}` : ''}.`
        : p.kind === 'verification' ? 'Your KYC review is being processed. You will see your verified badge once it is approved.'
          : 'Your listing will be featured for 30 days from today.';
      body = `<div class="pay-status-card tone-done">${icon('check-circle')}<div><strong>Payment received</strong><p>${message}</p></div></div>${breakdownHtml(p)}${p.kind === 'inspection' ? problemForm(p) : ''}`;
    } else {
      const finals = {
        released: [`Rent paid to the agent`, `DOMA paid the agent on ${dateText(p.settled_at)}. Enjoy your new home.`, 'done'],
        refunded: ['Refunded', `DOMA refunded this payment on ${dateText(p.settled_at)}. Allow a day for it to reach your account.`, 'neutral'],
        rejected: ['We could not find this transfer', 'If you did pay, start the payment again and add your receipt, so we can trace it.', 'problem'],
        cancelled: ['Payment cancelled', 'Nothing was paid. You can start again from the listing at any time.', 'neutral'],
      }[p.status] || ['Payment', '', 'neutral'];
      body = `<div class="pay-status-card tone-${finals[2]}">${icon(finals[2] === 'done' ? 'check-circle' : 'info')}<div><strong>${escapeHtml(finals[0])}</strong><p>${escapeHtml(finals[1])}</p></div></div>${breakdownHtml(p)}`;
    }

    $('pay-main').innerHTML = `
      <div class="pay-panel">
        <div class="pay-head">
          <span class="pay-status tone-${info.tone}">${escapeHtml(info.label)}</span>
          <span class="pay-ref mono">${escapeHtml(p.reference)}</span>
        </div>
        ${timelineHtml(p)}
        ${listingStrip(p)}
        ${body}
        ${p.admin_note ? `<p class="pay-admin-note">${icon('message')}<span><strong>Note from DOMA:</strong> ${escapeHtml(p.admin_note)}</span></p>` : ''}
        ${p.disputed_at ? `<p class="pay-admin-note">${icon('alert')}<span><strong>Your report (${escapeHtml(dateText(p.disputed_at))}):</strong> ${escapeHtml(p.dispute_note || '')}. DOMA will contact you.</span></p>` : ''}
      </div>`;
    bindPayment(p);
  }

  function problemForm(p) {
    if (p.disputed_at) return '';
    return `
      <details class="pay-problem">
        <summary>${icon('alert')}Report a problem</summary>
        <form id="pay-problem-form" class="pay-form" novalidate>
          <label for="pay-problem-note" class="visually-hidden">What went wrong?</label>
          <textarea id="pay-problem-note" class="input-control" rows="3" maxlength="1000" placeholder="e.g. The agent stopped answering, or the house is not what was shown"></textarea>
          <button type="submit" class="btn-secondary btn-sm">Send to DOMA</button>
        </form>
      </details>`;
  }

  function bindPayment(p) {
    const refresh = (updated) => { renderPayment(updated); loadHistory(); };
    const submitForm = $('pay-submit-form');
    if (submitForm) {
      submitForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = $('pay-from-name').value.trim();
        const amount = Number($('pay-from-amount').value);
        if (name.length < 2) { showToast('Please give the name on the account you paid from.', 'error'); return; }
        if (!(amount > 0)) { showToast('Please enter the amount you sent.', 'error'); return; }
        if (amount < Number(p.total_amount) && !confirm(`You sent ${naira(amount)}, but this payment is ${naira(p.total_amount)}. Send these details anyway?`)) return;
        const btn = $('pay-submit-btn');
        btn.disabled = true;
        try {
          const file = $('pay-proof').files[0];
          const proofPath = file ? await window.DOMA_CLOUD.uploadPaymentProof(file) : null;
          const updated = await window.DOMA_CLOUD.submitPayment(p.id, { transferName: name, transferBank: $('pay-from-bank').value.trim(), transferAmount: amount, proofPath });
          showToast('Thank you. We will confirm your transfer shortly.');
          refresh(updated);
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false;
        }
      });
      $('pay-cancel-btn').addEventListener('click', async () => {
        if (!confirm('Cancel this payment? Only do this if you have not sent the money.')) return;
        try {
          refresh(await window.DOMA_CLOUD.cancelPayment(p.id));
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }
    const moveIn = $('pay-move-in-btn');
    if (moveIn) {
      moveIn.addEventListener('click', async () => {
        if (!confirm('Confirm you have moved in and have the keys? DOMA will then pay the agent.')) return;
        moveIn.disabled = true;
        try {
          refresh(await window.DOMA_CLOUD.confirmMoveIn(p.id));
          showToast('Thank you. DOMA will now pay the agent.');
        } catch (err) {
          showToast(err.message, 'error');
          moveIn.disabled = false;
        }
      });
    }
    const problem = $('pay-problem-form');
    if (problem) {
      problem.addEventListener('submit', async (e) => {
        e.preventDefault();
        const note = $('pay-problem-note').value.trim();
        if (note.length < 5) { showToast('Please tell us what went wrong.', 'error'); return; }
        try {
          refresh(await window.DOMA_CLOUD.reportPaymentProblem(p.id, note));
          showToast('Sent. DOMA will contact you about this payment.');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }
    $('pay-main').querySelectorAll('[data-copy]').forEach(btn => {
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(btn.dataset.copy)
          .then(() => showToast('Copied.'))
          .catch(() => showToast('Could not copy. Please select it manually.', 'error'));
      });
    });
  }

  // ---- 4. Your payments -------------------------------------------------------
  async function loadHistory() {
    try {
      const all = await window.DOMA_CLOUD.getPayments();
      // An admin can read everyone's payments; this list is only your own.
      state.payments = all.filter(p => p.payer_id === state.user.id);
    } catch (err) {
      return;
    }
    const box = $('pay-history');
    box.hidden = !state.payments.length;
    $('pay-history-list').innerHTML = state.payments.map(p => {
      const info = statusInfo(p);
      return `
        <a class="pay-history-item" href="payment.html?pay=${encodeURIComponent(p.id)}">
          <span class="pay-history-main">
            <strong>${escapeHtml(KIND_LABELS[p.kind] || 'Payment')}</strong>
            <span>${escapeHtml(p.listing_title || p.reference)}</span>
          </span>
          <span class="pay-history-side">
            <strong>${naira(p.total_amount)}</strong>
            <span class="pay-status tone-${info.tone}">${escapeHtml(info.label)}</span>
          </span>
        </a>`;
    }).join('');
  }

  async function init() {
    // An older saved copy of config.js (from before payments) must not crash the page.
    if (typeof DOMA_PAYMENTS === 'undefined' || typeof rentPaymentBreakdown !== 'function'
        || !window.DOMA_CLOUD || typeof window.DOMA_CLOUD.createPayment !== 'function') {
      $('pay-loading').innerHTML = 'DOMA was just updated. <a href="" onclick="location.reload(); return false;">Refresh the page</a> to load payments.';
      return;
    }
    const user = await window.DOMA_CLOUD.getCurrentUser();
    if (!user) {
      const back = `payment.html${window.location.search}`;
      $('pay-gate-btn').href = `auth.html?next=${encodeURIComponent(back)}`;
      showOnly('pay-gate');
      return;
    }
    state.user = user;
    $('pay-trust-account').textContent = `${DOMA_PAYMENTS.bankName} · ${DOMA_PAYMENTS.accountNumber} · ${DOMA_PAYMENTS.accountName}`;

    const payId = params.get('pay');
    const listingId = params.get('listing');
    const type = params.get('type') === 'rent' ? 'rent' : 'inspection';
    try {
      // Also tells us whether supabase_payments.sql has been run.
      await window.DOMA_CLOUD.getPayments(1);
    } catch (err) {
      if (/not set up yet/i.test(err.message)) {
        showOnly('pay-setup');
        return;
      }
    }
    showOnly('pay-app');
    try {
      if (payId) {
        const payment = await window.DOMA_CLOUD.getPayment(payId);
        if (payment) renderPayment(payment);
        else {
          setHeading('Payment not found');
          $('pay-main').innerHTML = '<div class="pay-panel"><p>This payment does not exist or is not yours.</p></div>';
        }
      } else if (listingId) {
        await renderStart(type, listingId);
      } else {
        await renderServices(params.get('service'));
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    loadHistory();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
