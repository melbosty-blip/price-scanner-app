(() => {
  'use strict';

  const STORAGE_KEY = 'asari_products_v1';
  const THEME_KEY = 'asari_theme_v1';
  const HTML5_QRCODE_CDN = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
  const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

  const INITIAL_DEMO = [
    { id: 'd1', name: 'طقم مفكات 6 قطع', barcode: '6223001001014', unit: 'set', qty: 8, buyPrice: 145, sellPrice: 195, updatedAt: Date.now() - 400000 },
    { id: 'd2', name: 'لمبة ليد 12 وات', barcode: '6223001001021', unit: 'piece', qty: 24, buyPrice: 32, sellPrice: 45, updatedAt: Date.now() - 300000 },
    { id: 'd3', name: 'طقم أوانٍ تيفال 4 قطع', barcode: '6223001001038', unit: 'set', qty: 3, buyPrice: 1850, sellPrice: 2300, updatedAt: Date.now() - 200000 },
    { id: 'd4', name: 'شاحن سريع 33 وات', barcode: '6223001001045', unit: 'piece', qty: 15, buyPrice: 180, sellPrice: 260, updatedAt: Date.now() - 100000 },
    { id: 'd5', name: 'طقم أكواب شاي 6 قطع', barcode: '6223001001052', unit: 'set', qty: 2, buyPrice: 95, sellPrice: 135, updatedAt: Date.now() - 50000 }
  ];

  // App state
  let products = loadProducts();
  let currentView = 'list';
  let currentFilter = 'all';
  let searchQuery = '';
  let selectedUnit = 'piece';
  let scanReturnToForm = false;
  let ocrTarget = 'sell';
  let ocrReturnView = 'form';
  let pendingDeleteMode = null; // { type: 'single', id } | { type: 'all' }
  let deferredInstallPrompt = null;

  // Camera & scanner state
  let barcodeStream = null;
  let barcodeRaf = null;
  let html5QrScanner = null;
  let barcodeActive = false;
  let ocrStream = null;
  let tesseractWorker = null;

  // Helpers
  const $ = (id) => document.getElementById(id);

  function loadProducts() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return JSON.parse(JSON.stringify(INITIAL_DEMO));
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveProducts() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(products));
    } catch {
      showToast('تنبيه: تعذّر الحفظ في ذاكرة المتصفح');
    }
  }

  function fmt(n) {
    return (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeDigits(text) {
    const arabicIndic = '٠١٢٣٤٥٦٧٨٩';
    const persianIndic = '۰۱۲۳۴۵۶۷۸۹';
    return String(text || '')
      .replace(/[٠-٩]/g, (d) => String(arabicIndic.indexOf(d)))
      .replace(/[۰-۹]/g, (d) => String(persianIndic.indexOf(d)))
      .replace(/٫/g, '.')
      .replace(/٬/g, ',');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function playScanFeedback() {
    try { navigator.vibrate?.(70); } catch {}
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 1100;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => { osc.stop(); ctx.close(); }, 95);
    } catch {}
  }

  function withTimeout(promise, ms, errName = 'TimeoutError') {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(errName);
          e.name = errName;
          reject(e);
        }, ms);
      })
    ]).finally(() => clearTimeout(timer));
  }

  function loadExternalScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) {
        resolve();
        return;
      }
      const s = document.createElement('script');
      const timer = setTimeout(() => reject(new Error('Script load timeout: ' + src)), 10000);
      s.src = src;
      s.async = true;
      s.onload = () => { clearTimeout(timer); resolve(); };
      s.onerror = () => { clearTimeout(timer); reject(new Error('Failed to load ' + src)); };
      document.head.appendChild(s);
    });
  }

  // Theme
  function applySavedTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme');
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const isDark = current === 'dark' || (!current && prefersDark);
    const next = isDark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
  }

  // Navigation
  function switchView(view) {
    if (currentView === 'scan' && view !== 'scan') stopBarcodeCamera();
    if (currentView === 'ocr' && view !== 'ocr') stopOcrCamera();
    currentView = view;

    ['list', 'scan', 'form', 'ocr'].forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== view);
    });

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === view);
    });

    $('btnCloseScanToForm').classList.toggle('hidden', !(view === 'scan' && scanReturnToForm));

    if (view === 'list') {
      renderList();
    } else if (view === 'form') {
      updateUnitButtons();
      updateMarginPreview();
    } else if (view === 'ocr') {
      updateOcrModeButtons();
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Summary & Product List
  function renderSummary() {
    let totalQty = 0;
    let totalBuy = 0;
    let totalSell = 0;
    for (const p of products) {
      const q = Number(p.qty) || 0;
      totalQty += q;
      totalBuy += q * (Number(p.buyPrice) || 0);
      totalSell += q * (Number(p.sellPrice) || 0);
    }
    $('statCount').textContent = fmt(products.length);
    $('statQty').textContent = `${fmt(totalQty)} وحدة`;
    $('statBuyTotal').textContent = fmt(totalBuy);
    $('statSellTotal').textContent = fmt(totalSell);
    $('statProfitTotal').textContent = `ربح ${fmt(totalSell - totalBuy)}`;
  }

  function renderList() {
    renderSummary();
    document.querySelectorAll('.filter-chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.filter === currentFilter);
    });

    const q = normalizeDigits(searchQuery).trim().toLowerCase();
    const filtered = products
      .filter((p) => {
        if (currentFilter === 'piece' && p.unit !== 'piece') return false;
        if (currentFilter === 'set' && p.unit !== 'set') return false;
        if (currentFilter === 'low' && (Number(p.qty) || 0) > 3) return false;
        if (q) {
          const inName = (p.name || '').toLowerCase().includes(q);
          const inBarcode = normalizeDigits(p.barcode || '').toLowerCase().includes(q);
          if (!inName && !inBarcode) return false;
        }
        return true;
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const listEl = $('productList');
    const emptyEl = $('emptyState');

    if (!filtered.length) {
      listEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    listEl.innerHTML = filtered.map((p) => {
      const unitLabel = p.unit === 'set' ? 'طقم' : 'قطعة';
      const unitBadge = p.unit === 'set' ? 'badge-set' : 'badge-piece';
      const isLow = (Number(p.qty) || 0) <= 3;
      const profit = (Number(p.sellPrice) || 0) - (Number(p.buyPrice) || 0);
      const profitCls = profit > 0 ? 'profit-pos' : profit < 0 ? 'profit-neg' : '';

      return `
        <article class="product-card">
          <div class="product-top">
            <div class="product-info">
              <div class="product-title-row">
                <h3 class="product-title">${esc(p.name)}</h3>
                <span class="badge ${unitBadge}">${unitLabel}</span>
                ${isLow ? '<span class="badge badge-low">كمية قليلة</span>' : ''}
              </div>
              ${p.barcode ? `<div class="product-barcode tabular-nums">باركود: ${esc(p.barcode)}</div>` : ''}
            </div>
            <div class="product-actions">
              <button type="button" class="mini-btn" data-action="edit" data-id="${esc(p.id)}" title="تعديل" aria-label="تعديل">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <button type="button" class="mini-btn danger" data-action="delete" data-id="${esc(p.id)}" title="حذف" aria-label="حذف">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
            </div>
          </div>

          <div class="product-metrics">
            <div>
              <div class="metric-label">سعر الشراء</div>
              <div class="metric-value tabular-nums">${fmt(p.buyPrice)} ج</div>
            </div>
            <div>
              <div class="metric-label">سعر البيع</div>
              <div class="metric-value sell tabular-nums">${fmt(p.sellPrice)} ج</div>
            </div>
            <div>
              <div class="metric-label">الربح</div>
              <div class="metric-value tabular-nums ${profitCls}">${profit >= 0 ? '+' : ''}${fmt(profit)}</div>
            </div>
            <div class="qty-stepper">
              <button type="button" class="qty-btn" data-action="dec" data-id="${esc(p.id)}" aria-label="إنقاص">−</button>
              <span class="qty-val tabular-nums">${fmt(p.qty)}</span>
              <button type="button" class="qty-btn" data-action="inc" data-id="${esc(p.id)}" aria-label="زيادة">+</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // Form
  function updateUnitButtons() {
    $('unitBtnPiece').classList.toggle('active', selectedUnit === 'piece');
    $('unitBtnSet').classList.toggle('active', selectedUnit === 'set');
  }

  function updateMarginPreview() {
    const qty = Math.max(0, Number($('fQty').value) || 0);
    const buy = Math.max(0, Number($('fBuyPrice').value) || 0);
    const sell = Math.max(0, Number($('fSellPrice').value) || 0);
    const unitProfit = sell - buy;
    const pct = buy > 0 ? (unitProfit / buy) * 100 : 0;
    const totalProfit = unitProfit * qty;
    const cls = unitProfit > 0 ? 'profit-pos' : unitProfit < 0 ? 'profit-neg' : '';

    $('mUnitProfit').textContent = `${unitProfit >= 0 ? '+' : ''}${fmt(unitProfit)} ج.م`;
    $('mUnitProfit').className = `margin-val tabular-nums ${cls}`;
    $('mUnitPct').textContent = `${pct.toFixed(1)}%`;
    $('mUnitPct').className = `margin-val tabular-nums ${cls}`;
    $('mTotalProfit').textContent = `${totalProfit >= 0 ? '+' : ''}${fmt(totalProfit)} ج.م`;
    $('mTotalProfit').className = `margin-val tabular-nums ${cls}`;
  }

  function openAddForm(prefill = {}) {
    $('editProductId').value = '';
    $('formTitle').textContent = 'إضافة منتج جديد';
    $('btnSaveProduct').textContent = 'حفظ المنتج';
    $('fBarcode').value = prefill.barcode || '';
    $('fName').value = prefill.name || '';
    selectedUnit = prefill.unit || 'piece';
    $('fQty').value = prefill.qty !== undefined ? prefill.qty : 1;
    $('fBuyPrice').value = prefill.buyPrice !== undefined ? prefill.buyPrice : '';
    $('fSellPrice').value = prefill.sellPrice !== undefined ? prefill.sellPrice : '';
    switchView('form');
  }

  function openEditForm(id) {
    const p = products.find((x) => x.id === id);
    if (!p) return;
    $('editProductId').value = p.id;
    $('formTitle').textContent = 'تعديل بيانات المنتج';
    $('btnSaveProduct').textContent = 'تحديث المنتج';
    $('fBarcode').value = p.barcode || '';
    $('fName').value = p.name || '';
    selectedUnit = p.unit || 'piece';
    $('fQty').value = p.qty ?? 0;
    $('fBuyPrice').value = p.buyPrice ?? '';
    $('fSellPrice').value = p.sellPrice ?? '';
    switchView('form');
  }

  function getCameraErrorMessage(err) {
    const name = err?.name || '';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return 'المتصفح لا يدعم تشغيل الكاميرا هنا — افتح الرابط في Chrome أو اضغط زر "صورة".';
    }
    if (name === 'TimeoutError') {
      return 'الكاميرا لم تستجب في الوقت المحدد — تأكد من إذن الكاميرا للموقع أو اضغط زر "صورة".';
    }
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'صلاحية الكاميرا مرفوضة — اضغط علامة القفل جنب الرابط ← الأذونات ← الكاميرا ← سماح، أو اضغط زر "صورة".';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'لم يتم العثور على كاميرا متاحة على الجهاز.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'الكاميرا مستخدمة في تطبيق آخر — أغلقه وجرّب مرة أخرى.';
    }
    return `تعذّر فتح الكاميرا (${name || 'خطأ غير معروف'}) — اضغط زر "صورة" لتصوير الباركود مباشرة.`;
  }

  async function openCameraStream(preferHD = false) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const e = new Error('MediaDevices unavailable');
      e.name = 'NotSupportedError';
      throw e;
    }

    const attempts = preferHD
      ? [
          { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
          { video: { facingMode: 'environment' }, audio: false },
          { video: true, audio: false }
        ]
      : [
          { video: { facingMode: { ideal: 'environment' } }, audio: false },
          { video: true, audio: false }
        ];

    let lastErr = null;
    for (const constraints of attempts) {
      try {
        return await withTimeout(navigator.mediaDevices.getUserMedia(constraints), 10000, 'TimeoutError');
      } catch (err) {
        lastErr = err;
        // Stop retrying if permission was explicitly denied or timed out waiting for camera/permission
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError' || err?.name === 'TimeoutError') {
          throw err;
        }
      }
    }
    throw lastErr || new Error('Unable to open camera');
  }

  async function attachStreamToVideo(video, stream) {
    video.muted = true;
    video.autoplay = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.classList.remove('hidden');
    video.srcObject = stream;
    try {
      await withTimeout(video.play(), 2500, 'PlayTimeout');
    } catch {
      await withTimeout(
        new Promise((resolve) => {
          video.onloadedmetadata = () => resolve();
          setTimeout(resolve, 1000);
        }),
        1500,
        'MetaTimeout'
      ).catch(() => {});
      await withTimeout(video.play(), 1500, 'PlayTimeout2').catch(() => {});
    }
  }

  // Barcode Scanning (Native BarcodeDetector + html5-qrcode fallback)
  async function startBarcodeCamera() {
    if (barcodeActive) return;
    barcodeActive = true;
    $('barcodeCamBtnText').textContent = 'إيقاف الكاميرا';
    $('barcodePlaceholder').classList.add('hidden');
    $('barcodeHint').textContent = '1/3 جارٍ تجهيز ماسح الباركود...';

    // Step 1: Try native BarcodeDetector first if supported (with short timeout to avoid browser hangs)
    let useNative = false;
    let detector = null;
    if ('BarcodeDetector' in window) {
      try {
        const desired = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code', 'itf'];
        let formats = desired;
        if (typeof BarcodeDetector.getSupportedFormats === 'function') {
          const supported = await withTimeout(BarcodeDetector.getSupportedFormats(), 1500, 'FormatTimeout');
          formats = desired.filter((f) => supported.includes(f));
        }
        if (formats.length > 0) {
          detector = new BarcodeDetector({ formats });
          useNative = true;
        }
      } catch {
        // Fallback: try creating detector with common formats or skip to html5-qrcode
        try {
          detector = new BarcodeDetector({ formats: ['ean_13', 'code_128', 'qr_code'] });
          useNative = true;
        } catch {
          useNative = false;
        }
      }
    }

    if (useNative && detector) {
      try {
        $('barcodeHint').textContent = '2/3 جارٍ طلب إذن الكاميرا...';
        barcodeStream = await openCameraStream(false);
        if (!barcodeActive) {
          barcodeStream.getTracks().forEach((t) => t.stop());
          barcodeStream = null;
          return;
        }
        $('barcodeHint').textContent = '3/3 جارٍ تشغيل البث المباشر...';
        const video = $('barcodeVideo');
        await attachStreamToVideo(video, barcodeStream);
        $('barcodeReticle').classList.remove('hidden');
        $('barcodeHint').textContent = 'وجّه الكاميرا نحو الباركود في إضاءة واضحة...';

        const loop = async () => {
          if (!barcodeActive || !barcodeStream) return;
          try {
            if (video.readyState >= 2) {
              const codes = await detector.detect(video);
              if (codes.length && codes[0].rawValue) {
                handleBarcodeDetected(codes[0].rawValue);
                return;
              }
            }
          } catch {}
          barcodeRaf = requestAnimationFrame(loop);
        };
        barcodeRaf = requestAnimationFrame(loop);
        return;
      } catch (err) {
        if (barcodeStream) {
          barcodeStream.getTracks().forEach((t) => t.stop());
          barcodeStream = null;
        }
        // Stop here on explicit denial, missing camera, or permission timeout
        if (
          err?.name === 'NotAllowedError' ||
          err?.name === 'PermissionDeniedError' ||
          err?.name === 'NotFoundError' ||
          err?.name === 'TimeoutError'
        ) {
          const msg = getCameraErrorMessage(err);
          stopBarcodeCamera();
          $('barcodeHint').textContent = msg;
          showToast(msg);
          return;
        }
      }
    }

    // Step 2: Fallback via html5-qrcode (iOS Safari, Firefox, Samsung Internet, older Chrome)
    try {
      $('barcodeHint').textContent = '2/3 جارٍ تحميل محرك الباركود البديل...';
      await loadExternalScript(HTML5_QRCODE_CDN);
      if (!barcodeActive) return;

      $('barcodeHint').textContent = '3/3 جارٍ فتح الكاميرا...';
      const container = $('html5QrContainer');
      container.classList.remove('hidden');
      html5QrScanner = new window.Html5Qrcode('html5QrContainer');
      await withTimeout(
        html5QrScanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 250, height: 140 } },
          (decodedText) => {
            handleBarcodeDetected(decodedText);
          },
          () => {}
        ),
        12000,
        'TimeoutError'
      );
      $('barcodeHint').textContent = 'وجّه الكاميرا نحو الباركود...';
    } catch (err) {
      const msg = getCameraErrorMessage(err);
      stopBarcodeCamera();
      $('barcodeHint').textContent = msg;
      showToast(msg);
    }
  }

  async function stopBarcodeCamera() {
    barcodeActive = false;
    if (barcodeRaf) {
      cancelAnimationFrame(barcodeRaf);
      barcodeRaf = null;
    }
    if (barcodeStream) {
      barcodeStream.getTracks().forEach((t) => t.stop());
      barcodeStream = null;
    }
    const video = $('barcodeVideo');
    video.srcObject = null;
    video.classList.add('hidden');

    if (html5QrScanner) {
      try {
        if (html5QrScanner.isScanning) await html5QrScanner.stop();
        await html5QrScanner.clear();
      } catch {}
      html5QrScanner = null;
    }
    $('html5QrContainer').classList.add('hidden');
    $('barcodeReticle').classList.add('hidden');
    $('barcodePlaceholder').classList.remove('hidden');
    $('barcodeCamBtnText').textContent = 'تشغيل الكاميرا';
  }

  function handleBarcodeDetected(rawCode) {
    const clean = normalizeDigits(rawCode).trim();
    if (!clean) return;
    playScanFeedback();
    stopBarcodeCamera();

    if (scanReturnToForm) {
      $('fBarcode').value = clean;
      scanReturnToForm = false;
      showToast(`تم مسح الباركود: ${clean}`);
      switchView('form');
      return;
    }

    const found = products.find((p) => normalizeDigits(p.barcode || '').trim() === clean);
    const resEl = $('barcodeResult');
    resEl.classList.remove('hidden');

    if (found) {
      const unitLabel = found.unit === 'set' ? 'طقم' : 'قطعة';
      const profit = (Number(found.sellPrice) || 0) - (Number(found.buyPrice) || 0);
      resEl.innerHTML = `
        <div class="result-card found panel-enter">
          <div>
            <span style="font-size:12px;font-weight:800;color:var(--success);">✓ منتج مسجل</span>
            <h3 style="margin:4px 0 2px;font-size:16px;">${esc(found.name)}</h3>
            <div style="font-size:12px;color:var(--text-muted);" class="tabular-nums">باركود: ${esc(found.barcode)} • الوحدة: <strong>${unitLabel}</strong></div>
          </div>
          <div class="result-grid">
            <div>
              <div class="metric-label">سعر الشراء</div>
              <div class="metric-value tabular-nums">${fmt(found.buyPrice)} ج</div>
            </div>
            <div>
              <div class="metric-label">سعر البيع</div>
              <div class="metric-value sell tabular-nums">${fmt(found.sellPrice)} ج</div>
            </div>
            <div>
              <div class="metric-label">الكمية</div>
              <div class="metric-value tabular-nums">${fmt(found.qty)} ${unitLabel}</div>
            </div>
          </div>
          <div style="text-align:center;font-size:12.5px;color:var(--text-muted);">
            ربح الوحدة: <strong style="color:var(--success);" class="tabular-nums">${fmt(profit)} ج.م</strong>
          </div>
          <div class="input-row">
            <button type="button" class="btn btn-primary" style="flex:1;" data-res-action="edit" data-id="${esc(found.id)}">تعديل المنتج</button>
            <button type="button" class="btn btn-secondary" data-res-action="inc" data-id="${esc(found.id)}">+1</button>
            <button type="button" class="btn btn-secondary" data-res-action="dec" data-id="${esc(found.id)}">−1</button>
          </div>
        </div>
      `;
    } else {
      resEl.innerHTML = `
        <div class="result-card missing panel-enter">
          <div>
            <span style="font-size:12px;font-weight:800;color:var(--warning);">باركود غير مسجل</span>
            <div style="margin-top:4px;font-size:15px;font-weight:800;" class="tabular-nums">${esc(clean)}</div>
            <p style="margin:4px 0 0;font-size:12.5px;color:var(--text-muted);">هل تريد تسجيل منتج جديد بهذا الباركود الآن؟</p>
          </div>
          <button type="button" class="btn btn-primary btn-full" data-res-action="add" data-barcode="${esc(clean)}">
            + تسجيل منتج جديد بهذا الباركود
          </button>
        </div>
      `;
    }
  }

  async function scanBarcodeFromFile(file) {
    if (!file) return;
    if ('BarcodeDetector' in window) {
      try {
        const bitmap = await createImageBitmap(file);
        const detector = new BarcodeDetector({
          formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code', 'itf']
        });
        const codes = await detector.detect(bitmap);
        if (codes.length && codes[0].rawValue) {
          handleBarcodeDetected(codes[0].rawValue);
          return;
        }
        showToast('لم يتم العثور على باركود واضح في الصورة');
        return;
      } catch {}
    }

    try {
      await loadExternalScript(HTML5_QRCODE_CDN);
      const scanner = new window.Html5Qrcode('html5QrContainer');
      const text = await scanner.scanFile(file, false);
      handleBarcodeDetected(text);
    } catch {
      showToast('لم يتم التعرف على باركود واضح في الصورة');
    }
  }

  // Price OCR (Tesseract.js with ROI crop & grayscale contrast boost)
  function updateOcrModeButtons() {
    document.querySelectorAll('.ocr-mode-btn').forEach((btn) => {
      const active = btn.dataset.ocrMode === ocrTarget;
      btn.className = `btn ocr-mode-btn ${active ? 'btn-primary' : 'btn-secondary'}`;
      btn.style.flex = '1';
      btn.style.height = '36px';
    });
  }

  function setOcrStatus(text, progress = null) {
    const box = $('ocrStatusBox');
    const progWrap = $('ocrProgressWrap');
    const progFill = $('ocrProgressFill');
    box.childNodes[0].nodeValue = text;
    if (progress === null) {
      progWrap.classList.add('hidden');
    } else {
      progWrap.classList.remove('hidden');
      progFill.style.width = `${Math.max(0, Math.min(100, Math.round(progress * 100)))}%`;
    }
  }

  async function startOcrCamera() {
    try {
      setOcrStatus('جارٍ فتح الكاميرا...');
      ocrStream = await openCameraStream(true);
      const video = $('ocrVideo');
      $('ocrPreviewCanvas').classList.add('hidden');
      $('ocrPlaceholder').classList.add('hidden');
      await attachStreamToVideo(video, ocrStream);
      $('ocrFocusBox').classList.remove('hidden');
      $('btnCaptureOcr').disabled = false;
      $('ocrCamBtnText').textContent = 'إيقاف الكاميرا';
      setOcrStatus('وجّه المستطيل الأصفر على رقم السعر ثم اضغط "التقاط وقراءة".');
    } catch (err) {
      const msg = getCameraErrorMessage(err);
      stopOcrCamera();
      setOcrStatus(msg);
      showToast(msg);
    }
  }

  function stopOcrCamera() {
    if (ocrStream) {
      ocrStream.getTracks().forEach((t) => t.stop());
      ocrStream = null;
    }
    const video = $('ocrVideo');
    video.srcObject = null;
    video.classList.add('hidden');
    $('ocrFocusBox').classList.add('hidden');
    $('btnCaptureOcr').disabled = true;
    $('ocrCamBtnText').textContent = 'تشغيل الكاميرا';
    if ($('ocrPreviewCanvas').classList.contains('hidden')) {
      $('ocrPlaceholder').classList.remove('hidden');
    }
  }

  function preprocessForOcr(sourceCanvas) {
    const scale = sourceCanvas.width < 600 ? 2 : 1;
    const out = document.createElement('canvas');
    out.width = sourceCanvas.width * scale;
    out.height = sourceCanvas.height * scale;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(sourceCanvas, 0, 0, out.width, out.height);

    // Grayscale + mild contrast boost to sharpen printed price digits
    const imgData = ctx.getImageData(0, 0, out.width, out.height);
    const d = imgData.data;
    const contrast = 1.45;
    for (let i = 0; i < d.length; i += 4) {
      let gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      gray = ((gray - 128) * contrast) + 128;
      gray = Math.max(0, Math.min(255, gray));
      d[i] = d[i + 1] = d[i + 2] = gray;
    }
    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  function extractPriceCandidates(rawText) {
    const text = normalizeDigits(rawText);
    const matches = text.match(/\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?/g) || [];
    const seen = new Set();
    const prices = [];

    for (const m of matches) {
      const num = parseFloat(m.replace(/,/g, ''));
      if (!Number.isFinite(num) || num <= 0 || num > 1000000) continue;
      // Skip very long barcode-like integers
      if (!m.includes('.') && m.replace(/,/g, '').length >= 7) continue;
      const key = num.toFixed(2);
      if (seen.has(key)) continue;
      seen.add(key);
      prices.push({ value: num, hasDecimal: m.includes('.') });
    }

    // Prioritize decimal prices (very typical for price tags), then higher reasonable values
    prices.sort((a, b) => {
      if (a.hasDecimal !== b.hasDecimal) return a.hasDecimal ? -1 : 1;
      return b.value - a.value;
    });
    return prices.map((p) => p.value).slice(0, 6);
  }

  async function runOcrOnCanvas(canvas) {
    const candidatesWrap = $('ocrCandidatesWrap');
    const candidatesEl = $('ocrCandidates');
    candidatesWrap.classList.add('hidden');
    candidatesEl.innerHTML = '';

    try {
      setOcrStatus('جارٍ تحميل محرك قراءة الأرقام (OCR)...', 0.15);
      await loadExternalScript(TESSERACT_CDN);

      if (!tesseractWorker) {
        tesseractWorker = await window.Tesseract.createWorker('eng', 1, {
          logger: (m) => {
            if (m.status === 'recognizing text') {
              setOcrStatus('جارٍ قراءة السعر من الصورة...', 0.4 + (m.progress || 0) * 0.6);
            }
          }
        });
        await tesseractWorker.setParameters({
          tessedit_char_whitelist: '0123456789.,'
        });
      }

      setOcrStatus('جارٍ تحليل الصورة...', 0.4);
      const processed = preprocessForOcr(canvas);
      const { data } = await tesseractWorker.recognize(processed);
      const candidates = extractPriceCandidates(data.text || '');

      if (!candidates.length) {
        setOcrStatus('لم يتم التقاط رقم واضح. قرّب الكاميرا من السعر في إضاءة جيدة أو اكتبه يدويًا.');
        return;
      }

      playScanFeedback();
      $('ocrManualPrice').value = candidates[0];
      candidatesEl.innerHTML = candidates
        .map((v) => `<button type="button" class="price-chip tabular-nums" data-pick-price="${v}">${fmt(v)} ج.م</button>`)
        .join('');
      candidatesWrap.classList.remove('hidden');
      setOcrStatus(`تم العثور على ${candidates.length} سعر محتمل — تم اختيار ${fmt(candidates[0])} ج.م.`);
    } catch {
      setOcrStatus('تعذّر تشغيل محرك OCR (تأكد من الاتصال بالإنترنت أول مرة أو اكتب السعر يدويًا).');
    }
  }

  // Export / Import
  function downloadBlob(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportCsv() {
    const headers = ['اسم المنتج', 'الباركود', 'الوحدة', 'الكمية', 'سعر الشراء', 'سعر البيع', 'الربح للوحدة'];
    const rows = products.map((p) => [
      p.name,
      p.barcode || '',
      p.unit === 'set' ? 'طقم' : 'قطعة',
      p.qty,
      p.buyPrice,
      p.sellPrice,
      ((Number(p.sellPrice) || 0) - (Number(p.buyPrice) || 0)).toFixed(2)
    ]);
    const csv = '\uFEFF' + [headers, ...rows]
      .map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    downloadBlob(csv, 'products-prices.csv', 'text/csv;charset=utf-8;');
    showToast('تم تصدير ملف Excel (CSV)');
  }

  function exportJson() {
    downloadBlob(JSON.stringify(products, null, 2), 'products-backup.json', 'application/json');
    showToast('تم حفظ النسخة الاحتياطية');
  }

  // Wire Event Listeners
  function bindEvents() {
    // Bottom nav
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nav = btn.dataset.nav;
        if (nav === 'form') openAddForm();
        else if (nav === 'scan') {
          scanReturnToForm = false;
          $('barcodeResult').classList.add('hidden');
          switchView('scan');
        } else if (nav === 'ocr') {
          ocrReturnView = 'list';
          switchView('ocr');
        } else {
          switchView('list');
        }
      });
    });

    // Header
    $('btnToggleTheme').addEventListener('click', toggleTheme);
    $('btnDataMenu').addEventListener('click', () => $('dataModal').classList.remove('hidden'));
    $('btnCloseDataModal').addEventListener('click', () => $('dataModal').classList.add('hidden'));
    $('dataModal').addEventListener('click', (e) => {
      if (e.target.id === 'dataModal') $('dataModal').classList.add('hidden');
    });

    // Install prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      $('btnInstallApp').classList.remove('hidden');
    });
    $('btnInstallApp').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('btnInstallApp').classList.add('hidden');
    });

    // Search & filter
    $('searchInput').addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderList();
    });
    $('btnQuickScanSearch').addEventListener('click', () => {
      scanReturnToForm = false;
      $('barcodeResult').classList.add('hidden');
      switchView('scan');
    });
    document.querySelectorAll('.filter-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        currentFilter = chip.dataset.filter;
        renderList();
      });
    });
    $('btnEmptyAdd').addEventListener('click', () => openAddForm());

    // Product list actions
    $('productList').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const { action, id } = btn.dataset;
      const p = products.find((x) => x.id === id);
      if (!p) return;

      if (action === 'edit') {
        openEditForm(id);
      } else if (action === 'delete') {
        pendingDeleteMode = { type: 'single', id };
        $('confirmText').textContent = `هل تريد حذف "${p.name}" نهائيًا من السجل؟`;
        $('confirmModal').classList.remove('hidden');
      } else if (action === 'inc') {
        p.qty = (Number(p.qty) || 0) + 1;
        p.updatedAt = Date.now();
        saveProducts();
        renderList();
      } else if (action === 'dec') {
        p.qty = Math.max(0, (Number(p.qty) || 0) - 1);
        p.updatedAt = Date.now();
        saveProducts();
        renderList();
      }
    });

    // Barcode result actions
    $('barcodeResult').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-res-action]');
      if (!btn) return;
      const action = btn.dataset.resAction;
      if (action === 'edit') {
        openEditForm(btn.dataset.id);
      } else if (action === 'add') {
        openAddForm({ barcode: btn.dataset.barcode });
      } else if (action === 'inc' || action === 'dec') {
        const p = products.find((x) => x.id === btn.dataset.id);
        if (!p) return;
        p.qty = Math.max(0, (Number(p.qty) || 0) + (action === 'inc' ? 1 : -1));
        p.updatedAt = Date.now();
        saveProducts();
        renderSummary();
        handleBarcodeDetected(p.barcode);
      }
    });

    // Confirm modal
    $('btnConfirmCancel').addEventListener('click', () => {
      pendingDeleteMode = null;
      $('confirmModal').classList.add('hidden');
    });
    $('btnConfirmDelete').addEventListener('click', () => {
      if (pendingDeleteMode?.type === 'single') {
        products = products.filter((p) => p.id !== pendingDeleteMode.id);
        saveProducts();
        renderList();
        showToast('تم حذف المنتج');
      } else if (pendingDeleteMode?.type === 'all') {
        products = [];
        saveProducts();
        renderList();
        showToast('تم مسح جميع المنتجات');
      }
      pendingDeleteMode = null;
      $('confirmModal').classList.add('hidden');
    });

    // Form
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedUnit = btn.dataset.unit;
        updateUnitButtons();
      });
    });
    $('btnQtyDec').addEventListener('click', () => {
      $('fQty').value = Math.max(0, (Number($('fQty').value) || 0) - 1);
      updateMarginPreview();
    });
    $('btnQtyInc').addEventListener('click', () => {
      $('fQty').value = (Number($('fQty').value) || 0) + 1;
      updateMarginPreview();
    });
    ['fQty', 'fBuyPrice', 'fSellPrice'].forEach((id) => {
      $(id).addEventListener('input', updateMarginPreview);
    });
    $('btnCancelForm').addEventListener('click', () => switchView('list'));
    $('btnFormScanBarcode').addEventListener('click', () => {
      scanReturnToForm = true;
      $('barcodeResult').classList.add('hidden');
      switchView('scan');
      startBarcodeCamera();
    });
    $('btnCloseScanToForm').addEventListener('click', () => {
      scanReturnToForm = false;
      switchView('form');
    });
    document.querySelectorAll('.ocr-trigger-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ocrTarget = btn.dataset.ocrTarget;
        ocrReturnView = 'form';
        switchView('ocr');
        startOcrCamera();
      });
    });

    $('productForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = $('editProductId').value;
      const name = $('fName').value.trim();
      const barcode = normalizeDigits($('fBarcode').value).trim();
      const qty = Math.max(0, Number($('fQty').value) || 0);
      const buyPrice = Math.max(0, Number($('fBuyPrice').value) || 0);
      const sellPrice = Math.max(0, Number($('fSellPrice').value) || 0);

      if (!name) {
        showToast('اكتب اسم المنتج أولًا');
        return;
      }

      if (id) {
        const idx = products.findIndex((p) => p.id === id);
        if (idx !== -1) {
          products[idx] = { ...products[idx], name, barcode, unit: selectedUnit, qty, buyPrice, sellPrice, updatedAt: Date.now() };
          showToast('تم تحديث المنتج بنجاح');
        }
      } else {
        products.unshift({
          id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          name, barcode, unit: selectedUnit, qty, buyPrice, sellPrice, updatedAt: Date.now()
        });
        showToast('تمت إضافة المنتج بنجاح');
      }
      saveProducts();
      switchView('list');
    });

    // Barcode controls
    $('btnToggleBarcodeCam').addEventListener('click', () => {
      if (barcodeActive) stopBarcodeCamera();
      else startBarcodeCamera();
    });
    $('manualBarcodeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      handleBarcodeDetected($('manualBarcodeInput').value);
    });
    $('barcodeImageInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) scanBarcodeFromFile(file);
      e.target.value = '';
    });

    // OCR controls
    document.querySelectorAll('.ocr-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ocrTarget = btn.dataset.ocrMode;
        updateOcrModeButtons();
      });
    });
    $('btnCloseOcrBack').addEventListener('click', () => switchView(ocrReturnView));
    $('btnToggleOcrCam').addEventListener('click', () => {
      if (ocrStream) stopOcrCamera();
      else startOcrCamera();
    });
    $('btnCaptureOcr').addEventListener('click', () => {
      const video = $('ocrVideo');
      const canvas = $('ocrPreviewCanvas');
      if (!ocrStream) return;
      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      // Crop strictly to the yellow focus rectangle (72% width x 40% height centered)
      const cw = Math.round(vw * 0.72);
      const ch = Math.round(vh * 0.40);
      const sx = Math.round((vw - cw) / 2);
      const sy = Math.round((vh - ch) / 2);
      canvas.width = cw;
      canvas.height = ch;
      canvas.getContext('2d').drawImage(video, sx, sy, cw, ch, 0, 0, cw, ch);
      canvas.classList.remove('hidden');
      stopOcrCamera();
      runOcrOnCanvas(canvas);
    });
    $('ocrImageInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        const canvas = $('ocrPreviewCanvas');
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext('2d').drawImage(img, 0, 0);
        canvas.classList.remove('hidden');
        $('ocrPlaceholder').classList.add('hidden');
        stopOcrCamera();
        URL.revokeObjectURL(objUrl);
        runOcrOnCanvas(canvas);
      };
      img.src = objUrl;
      e.target.value = '';
    });
    $('ocrCandidates').addEventListener('click', (e) => {
      const chip = e.target.closest('button[data-pick-price]');
      if (!chip) return;
      $('ocrManualPrice').value = chip.dataset.pickPrice;
      showToast(`تم اختيار ${fmt(chip.dataset.pickPrice)} ج.م`);
    });
    $('btnApplyOcrPrice').addEventListener('click', () => {
      const val = $('ocrManualPrice').value;
      if (val === '' || Number(val) < 0) {
        showToast('أدخل سعرًا صحيحًا أولًا');
        return;
      }
      if (ocrTarget === 'buy') {
        $('fBuyPrice').value = val;
        showToast(`تم تطبيق ${fmt(val)} ج.م على سعر الشراء`);
      } else {
        $('fSellPrice').value = val;
        showToast(`تم تطبيق ${fmt(val)} ج.م على سعر البيع`);
      }
      switchView('form');
    });

    // Data modal actions
    $('btnExportCsv').addEventListener('click', () => {
      exportCsv();
      $('dataModal').classList.add('hidden');
    });
    $('btnExportJson').addEventListener('click', () => {
      exportJson();
      $('dataModal').classList.add('hidden');
    });
    $('importJsonInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!Array.isArray(parsed)) throw new Error('Invalid JSON');
          products = parsed;
          saveProducts();
          renderList();
          showToast(`تم استيراد ${products.length} منتج`);
        } catch {
          showToast('ملف النسخة الاحتياطية غير صالح');
        }
        $('dataModal').classList.add('hidden');
      };
      reader.readAsText(file);
      e.target.value = '';
    });
    $('btnClearAll').addEventListener('click', () => {
      $('dataModal').classList.add('hidden');
      pendingDeleteMode = { type: 'all' };
      $('confirmText').textContent = 'سيتم مسح جميع المنتجات المحفوظة نهائيًا. يُنصح بحفظ نسخة احتياطية أولًا.';
      $('confirmModal').classList.remove('hidden');
    });
  }

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  applySavedTheme();
  bindEvents();
  switchView('list');
})();
