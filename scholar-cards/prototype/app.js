import {
  TIER_ORDER,
  PACK_SIZE,
  drawPack,
  drawReviewPack,
  computePackOdds,
  isHighTier,
} from './engine.js';
import { createLidTextures, drawLidPeel } from './lid-peel.js';

const STORAGE_KEY = 'scholar-cards-prototype-v1';

const SOURCE_LABELS = {
  direct: '直接关联',
  mentioned: '释义提及',
  unit: '同单元',
};

const $ = (id) => document.getElementById(id);
const refs = {
  loadError: $('load-error'),
  navDraw: $('nav-draw'),
  navCollection: $('nav-collection'),
  navOwned: $('nav-owned'),
  navTotal: $('nav-total'),
  drawView: $('view-draw'),
  collectionView: $('view-collection'),
  statPacks: $('stat-packs'),
  statOwned: $('stat-owned'),
  statTotal: $('stat-total'),
  statKnown: $('stat-known'),
  statPending: $('stat-pending'),
  statReviewed: $('stat-reviewed'),
  stageTitle: $('stage-title'),
  stageSub: $('stage-sub'),
  primaryBtn: $('primary-btn'),
  reviewBtn: $('review-btn'),
  rulesBtn: $('rules-btn'),
  rulesLink: $('rules-link'),
  booster: $('booster'),
  packGrid: $('pack-grid'),
  packStage: document.querySelector('.pack-stage'),
  packSummary: $('pack-summary'),
  collectionProgress: $('collection-progress'),
  resetBtn: $('reset-btn'),
  progressFill: $('progress-fill'),
  tierFilters: $('tier-filters'),
  ownedOnly: $('owned-only'),
  collectionGrid: $('collection-grid'),
  rulesDialog: $('rules-dialog'),
  rulesDynamic: $('rules-dynamic'),
  vocabDialog: $('vocab-dialog'),
  vocabContent: $('vocab-content'),
  resetDialog: $('reset-dialog'),
  resetCancel: $('reset-cancel'),
  resetConfirm: $('reset-confirm'),
  resetTitle: $('reset-title'),
};

let cards = [];
let cardsById = new Map();
let highPool = [];
let meta = null;
let odds = null;
let state = emptyState();
let activeFilter = 'ALL';
let bulkRevealing = false;
let revealToken = 0;
let sheetCardId = null;
let boosterTearing = false;
let boosterFinishing = false;
let boosterDrag = null;
let tearTimer = 0;
let tearFrame = 0;
let sealToken = 0;
let tearValue = 0;
let lidFrame = 0;
let lidTextures = null;

function emptyState() {
  return { version: 1, opened: 0, owned: {}, known: {}, reviewed: 0, current: null };
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return entities[character];
  });

function formatPercent(value, digits = 1) {
  return `${(value * 100).toFixed(digits)}%`;
}

function nameClass(name) {
  const length = [...name].length;
  if (length >= 23) return 'is-xlong';
  if (length >= 17) return 'is-long';
  return '';
}

function displayCategories(card) {
  if (card.categories?.length) return card.categories.join(' · ');
  if (card.units?.length) return card.units.slice(0, 2).join(' · ');
  return card.papers.join(' · ');
}

function createRng() {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    return () => {
      globalThis.crypto.getRandomValues(buffer);
      return buffer[0] / 4294967296;
    };
  }
  return Math.random;
}

/** Owned cards that are not marked as remembered yet. */
function pendingPoolIds() {
  return cards
    .filter((card) => state.owned[card.id] && !state.known[card.id])
    .map((card) => card.id);
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== 1 ||
      !Number.isInteger(parsed.opened) ||
      parsed.opened < 0 ||
      !parsed.owned ||
      typeof parsed.owned !== 'object' ||
      Array.isArray(parsed.owned)
    ) {
      return emptyState();
    }

    const owned = {};
    for (const [id, count] of Object.entries(parsed.owned)) {
      if (cardsById.has(id) && Number.isInteger(count) && count > 0) owned[id] = count;
    }

    // Review marks were added in prototype-0.2; older saves simply have none.
    const known = {};
    if (parsed.known && typeof parsed.known === 'object' && !Array.isArray(parsed.known)) {
      for (const [id, mark] of Object.entries(parsed.known)) {
        if (mark && owned[id]) known[id] = 1;
      }
    }
    const reviewed = Number.isInteger(parsed.reviewed) && parsed.reviewed >= 0 ? parsed.reviewed : 0;

    let current = null;
    const savedCurrent = parsed.current;
    if (savedCurrent && Array.isArray(savedCurrent.cards)) {
      const mode = savedCurrent.mode === 'review' ? 'review' : 'draw';
      const savedCards = savedCurrent.cards;
      const validSize =
        mode === 'draw'
          ? savedCards.length === PACK_SIZE
          : savedCards.length >= 1 && savedCards.length <= PACK_SIZE;
      const validIds = savedCards.every((id) => cardsById.has(id) && owned[id]);
      const validRevealed =
        Array.isArray(savedCurrent.revealed) && savedCurrent.revealed.length === savedCards.length;
      const validMode = mode === 'draw' || savedCurrent.mode === 'review';
      if (validSize && validIds && validRevealed && validMode) {
        const newFlags =
          mode === 'review'
            ? savedCards.map(() => false)
            : Array.isArray(savedCurrent.newFlags) && savedCurrent.newFlags.length === savedCards.length
              ? savedCurrent.newFlags.map(Boolean)
              : savedCards.map((id) => (owned[id] || 0) === 1);
        current = {
          mode,
          cards: [...savedCards],
          revealed: savedCurrent.revealed.map(Boolean),
          newFlags,
          pityTriggered: mode === 'draw' && Boolean(savedCurrent.pityTriggered),
        };
      }
    }

    return { version: 1, opened: parsed.opened, owned, known, reviewed, current };
  } catch (error) {
    console.warn('读取存档失败，按空进度开始。', error);
    return emptyState();
  }
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch (error) {
    console.warn('无法写入本地存档，本次进度只在当前页面有效。', error);
    return false;
  }
}

function renderStats() {
  const ownedCount = Object.keys(state.owned).length;
  let knownCount = 0;
  let pendingCount = 0;
  for (const card of cards) {
    if (!state.owned[card.id]) continue;
    if (state.known[card.id]) knownCount += 1;
    else pendingCount += 1;
  }
  refs.statPacks.textContent = String(state.opened);
  refs.statOwned.textContent = String(ownedCount);
  refs.statTotal.textContent = String(cards.length);
  refs.statKnown.textContent = String(knownCount);
  refs.statPending.textContent = String(pendingCount);
  refs.statReviewed.textContent = String(state.reviewed || 0);
  refs.navOwned.textContent = String(ownedCount);
  refs.navTotal.textContent = String(cards.length);
}

function buildOpenFaceMarkup(card, { copyMark = '', showMore = true } = {}) {
  const categories = displayCategories(card);
  const papers = (card.papers || [])
    .map((paper) => `<span class="paper-chip">${escapeHtml(paper.replace('Paper ', 'P'))}</span>`)
    .join('');
  return `
    <span class="card-face card-open">
      <span class="card-top">
        <span class="tier-badge">${card.tier}<i>${escapeHtml(card.tierLabel)}</i></span>
        <span class="card-rank">NO.${String(card.rank).padStart(3, '0')}</span>
      </span>
      <span class="card-middle">
        <span class="card-name ${nameClass(card.name)}">${escapeHtml(card.name)}</span>
        <span class="card-rule"></span>
        <span class="card-cats">${escapeHtml(categories)}</span>
        ${showMore ? '<span class="card-more">点开看词条</span>' : ''}
      </span>
      <span class="card-bottom">
        <span class="card-papers">${papers}</span>
        ${copyMark}
      </span>
    </span>
  `;
}

function buildCardMarkup(card, index) {
  const current = state.current;
  const isNew = Boolean(current?.newFlags?.[index]);
  const copies = state.owned[card.id] || 0;
  const copyMark = isNew
    ? '<span class="card-new">NEW</span>'
    : `<span class="card-dup">拥有 ×${copies}</span>`;

  return `
    <span class="card-inner" aria-hidden="true">
      <span class="card-face card-closed">
        <span class="card-closed-top">9699 · SCHOLARS</span>
        <span class="card-emblem"><i>社</i></span>
        <span class="card-closed-bottom">点击翻开</span>
      </span>
      ${buildOpenFaceMarkup(card, { copyMark, showMore: true })}
    </span>
  `;
}

/* ---------- foil booster ---------- */

function boosterObject() {
  return refs.booster.querySelector('.booster-object');
}

function ensureBoosterMarkup() {
  if (refs.booster.dataset.ready === '1') return;
  const print = `
    <div class="booster-print">
      <p class="foil-kicker">SOCIOLOGY · 9699</p>
      <p class="foil-title"><span class="foil-word">SCHOLAR</span><span class="foil-sub">CARDS</span></p>
      <div class="booster-fan">
        <span class="art-card art-card-a"><i></i></span>
        <span class="art-card art-card-b"><i></i></span>
      </div>
      <div class="art-crest"><b>社</b></div>
      <p class="foil-edition"><i></i>VOL. 01 · 5 CARDS<i></i></p>
      <p class="foil-badge">1 RARE OR BETTER · EVERY PACK</p>
    </div>
  `;
  refs.booster.innerHTML = `
    <div class="booster-aura" aria-hidden="true"></div>
    <div class="booster-object" id="booster-object" role="button" tabindex="0" aria-label="未拆的学者卡包：按住封口向右撕开，点击卡包或按回车一键拆包">
      <div class="booster-ground-shadow" aria-hidden="true"></div>
      <div class="booster-pack" aria-hidden="true">
        <div class="booster-back"></div>
        <div class="booster-body">
          <div class="booster-rays"></div>
          ${print}
          <span class="booster-sheen"></span>
          <div class="booster-crimp-bottom">
            <span class="booster-crimp-text">SOCIOLOGY · 9699 · SCHOLAR CARDS · VOL. 01 · 5 CARDS</span>
          </div>
        </div>
        <span class="booster-tear-glint"></span>
        <div class="booster-lid">
          <div class="booster-lid-face">
            <span class="booster-notch"></span>
            <span class="booster-pull">PULL TO TEAR <i>→</i></span>
          </div>
          <div class="booster-lid-back"></div>
          <canvas class="booster-lid-sheet" aria-hidden="true"></canvas>
        </div>
      </div>
    </div>
    <p class="booster-hint">
      <span class="booster-hint-hand" aria-hidden="true">→</span>
      <span><b>按住封口，向右撕开</b><em>或点击卡包 / 点「拆一包」一键打开</em></span>
    </p>
  `;
  refs.booster.dataset.ready = '1';
}

function resetBoosterMotion() {
  if (tearTimer) {
    window.clearTimeout(tearTimer);
    tearTimer = 0;
  }
  if (tearFrame) {
    window.cancelAnimationFrame(tearFrame);
    tearFrame = 0;
  }
  if (lidFrame) {
    window.cancelAnimationFrame(lidFrame);
    lidFrame = 0;
  }
  boosterDrag = null;
  boosterTearing = false;
  boosterFinishing = false;
  tearValue = 0;
  const object = boosterObject();
  if (object) {
    object.classList.remove('is-dragging', 'is-tearing', 'is-curling', 'is-lid-gone');
    object.style.setProperty('--tear', '0');
  }
}

function showBooster() {
  ensureBoosterMarkup();
  resetBoosterMotion();
  sealToken += 1;
  refs.booster.hidden = false;
  refs.packGrid.hidden = true;
}

function hideBooster() {
  resetBoosterMotion();
  sealToken += 1;
  refs.booster.hidden = true;
  refs.packGrid.hidden = false;
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function lidTexturesOnce() {
  if (!lidTextures) {
    const scale = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
    lidTextures = createLidTextures(scale);
  }
  return lidTextures;
}

function stopLidFrame() {
  if (lidFrame) {
    window.cancelAnimationFrame(lidFrame);
    lidFrame = 0;
  }
}

/** Paint the curled lid; `pose` is only passed while the sheet drifts away. */
function paintBoosterLid(progress, pose) {
  const object = boosterObject();
  if (!object) return;
  const clamped = Math.max(0, Math.min(1, progress));
  tearValue = clamped;
  object.style.setProperty('--tear', clamped.toFixed(3));
  const canvas = object.querySelector('.booster-lid-sheet');
  if (!canvas) return;
  if (clamped <= 0.0005 && !pose) {
    object.classList.remove('is-curling');
    return;
  }
  object.classList.remove('is-lid-gone');
  object.classList.add('is-curling');
  drawLidPeel(canvas, lidTexturesOnce(), clamped, pose || {});
}

function setTear(progress) {
  stopLidFrame();
  paintBoosterLid(progress);
}

/** A drag that stops short of the tear point relaxes the curl back flat. */
function relaxBoosterLid(from) {
  stopLidFrame();
  if (from <= 0.001 || prefersReducedMotion()) {
    paintBoosterLid(0);
    return;
  }
  const token = sealToken;
  const start = performance.now();
  const duration = 280;
  const frame = (now) => {
    if (token !== sealToken || boosterTearing) {
      lidFrame = 0;
      return;
    }
    const t = Math.min(1, (now - start) / duration);
    const ease = 1 - Math.pow(1 - t, 3);
    paintBoosterLid(from * (1 - ease));
    if (t < 1) lidFrame = window.requestAnimationFrame(frame);
    else lidFrame = 0;
  };
  lidFrame = window.requestAnimationFrame(frame);
}

/** Once the peel has consumed the lid, let the curled sheet lift away. */
function driftBoosterLid(token) {
  const startProgress = Math.max(0.05, tearValue);
  const peelWindow = startProgress < 0.995 ? 320 : 0;
  const total = 580;
  const start = performance.now();
  const frame = (now) => {
    if (token !== sealToken || !boosterFinishing) {
      lidFrame = 0;
      return;
    }
    const elapsed = now - start;
    if (elapsed < peelWindow) {
      const u = elapsed / peelWindow;
      const ease = 1 - Math.pow(1 - u, 2.2);
      paintBoosterLid(startProgress + (1 - startProgress) * ease, { shadowAlpha: 1 });
      lidFrame = window.requestAnimationFrame(frame);
      return;
    }
    const v = Math.max(0, Math.min(1, (elapsed - peelWindow) / (total - peelWindow)));
    const ease = 1 - Math.pow(1 - v, 2.3);
    const flutter = Math.sin(v * Math.PI * 2) * 0.018;
    const fade = v <= 0.18 ? 1 : Math.max(0, 1 - (v - 0.18) / 0.82);
    paintBoosterLid(1, {
      offsetX: 44 * ease,
      offsetY: -78 * ease,
      rotation: 0.2 * ease + flutter,
      alpha: Math.pow(fade, 1.25),
      shadowAlpha: Math.max(0, 1 - v * 3.2),
    });
    if (v < 1) {
      lidFrame = window.requestAnimationFrame(frame);
    } else {
      lidFrame = 0;
      const object = boosterObject();
      if (object) {
        object.classList.remove('is-curling');
        object.classList.add('is-lid-gone');
      }
    }
  };
  lidFrame = window.requestAnimationFrame(frame);
}

function finishBoosterTear() {
  if (boosterFinishing || state.current) return;
  const object = boosterObject();
  if (!object) return;
  if (tearFrame) {
    window.cancelAnimationFrame(tearFrame);
    tearFrame = 0;
  }
  boosterTearing = true;
  boosterFinishing = true;
  stopLidFrame();
  const token = sealToken;
  const activePointer = boosterDrag?.pointerId;
  boosterDrag = null;
  if (activePointer !== undefined) {
    try {
      object.releasePointerCapture(activePointer);
    } catch (error) {
      /* pointer capture may already be gone */
    }
  }
  object.classList.remove('is-dragging');
  object.classList.add('is-tearing');
  if (prefersReducedMotion()) {
    object.classList.remove('is-curling');
    object.classList.add('is-lid-gone');
  } else {
    driftBoosterLid(token);
  }
  syncPackUI({ syncFlipClasses: false });
  tearTimer = window.setTimeout(() => {
    tearTimer = 0;
    if (token !== sealToken) return;
    boosterTearing = false;
    boosterFinishing = false;
    drawNewPack();
  }, 600);
}

function autoTearBooster() {
  if (state.current || boosterTearing || boosterFinishing || !boosterObject()) return;
  const reduceMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) {
    setTear(1);
    finishBoosterTear();
    return;
  }
  boosterTearing = true;
  const token = sealToken;
  const object = boosterObject();
  object.classList.add('is-dragging');
  const start = performance.now();
  const duration = 420;
  syncPackUI({ syncFlipClasses: false });
  const frame = (now) => {
    if (token !== sealToken || !boosterTearing || boosterFinishing) return;
    const progress = Math.min(1, (now - start) / duration);
    setTear(1 - Math.pow(1 - progress, 3));
    if (progress < 1) tearFrame = window.requestAnimationFrame(frame);
    else {
      tearFrame = 0;
      finishBoosterTear();
    }
  };
  tearFrame = window.requestAnimationFrame(frame);
}

function onBoosterPointerDown(event) {
  if (state.current || boosterTearing || boosterFinishing) return;
  const object = event.target.closest?.('.booster-object');
  if (!object) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  stopLidFrame();
  if (tearValue > 0) paintBoosterLid(0);
  boosterDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
  };
  object.classList.add('is-dragging');
  try {
    object.setPointerCapture(event.pointerId);
  } catch (error) {
    /* pointer capture is a progressive enhancement */
  }
  event.preventDefault();
}

function onBoosterPointerMove(event) {
  if (!boosterDrag || event.pointerId !== boosterDrag.pointerId) return;
  const dx = event.clientX - boosterDrag.startX;
  const dy = event.clientY - boosterDrag.startY;
  if (Math.abs(dx) > 6 || Math.abs(dy) > 6) boosterDrag.moved = true;
  const progress = Math.max(0, Math.min(1, dx / 110));
  setTear(progress);
  if (progress >= 0.7) {
    const pointerId = boosterDrag.pointerId;
    const object = boosterObject();
    boosterDrag = null;
    if (object) {
      try {
        object.releasePointerCapture(pointerId);
      } catch (error) {
        /* ignore */
      }
    }
    finishBoosterTear();
  }
}

function releaseBoosterDrag(event) {
  if (!boosterDrag || event.pointerId !== boosterDrag.pointerId) return null;
  const drag = boosterDrag;
  boosterDrag = null;
  const object = boosterObject();
  if (object) {
    object.classList.remove('is-dragging');
    try {
      object.releasePointerCapture(event.pointerId);
    } catch (error) {
      /* ignore */
    }
  }
  return drag;
}

function onBoosterPointerUp(event) {
  const drag = releaseBoosterDrag(event);
  if (!drag || boosterTearing || boosterFinishing) return;
  relaxBoosterLid(tearValue);
  if (!drag.moved) autoTearBooster();
}

function onBoosterPointerCancel(event) {
  const drag = releaseBoosterDrag(event);
  if (!drag || boosterTearing || boosterFinishing) return;
  relaxBoosterLid(tearValue);
}

function spawnPackBurst() {
  refs.packStage.querySelectorAll('.pack-burst').forEach((element) => element.remove());
  const burst = document.createElement('span');
  burst.className = 'pack-burst';
  burst.setAttribute('aria-hidden', 'true');
  refs.packStage.appendChild(burst);
  window.setTimeout(() => burst.remove(), 1200);
}

function buildMarkRow(card) {
  const known = Boolean(state.known[card.id]);
  return `
    <div class="mark-row" role="group" aria-label="${escapeHtml(card.name)} 的复习标记">
      <button type="button" class="mark-btn mark-known${known ? ' is-active' : ''}" data-mark="known" data-card-id="${escapeHtml(card.id)}" aria-pressed="${known}" title="记住了：离开复习池">记住了</button>
      <button type="button" class="mark-btn mark-unknown${known ? '' : ' is-active'}" data-mark="unknown" data-card-id="${escapeHtml(card.id)}" aria-pressed="${!known}" title="还没记住：留在复习池">还没记住</button>
    </div>
  `;
}

function syncCardVisual(cardElement, index) {
  if (!state.current) return;
  const card = cardsById.get(state.current.cards[index]);
  const revealed = Boolean(state.current.revealed[index]);
  cardElement.classList.toggle('is-flipped', revealed);
  const slot = cardElement.closest('.card-slot');
  if (slot) slot.classList.toggle('is-revealed', revealed);
  cardElement.setAttribute('aria-pressed', String(revealed));
  cardElement.setAttribute(
    'aria-label',
    revealed
      ? `${card.name}，${card.tier} ${card.tierLabel}${
          state.current.mode === 'review' ? '' : state.current.newFlags[index] ? '，新获得' : '，重复'
        }，点击查看词条与关联词汇`
      : `第 ${index + 1} 张卡，点击翻开`,
  );
}

function renderPack(deal = false) {
  revealToken += 1;
  refs.packGrid.innerHTML = '';
  const current = state.current;

  if (!current) {
    showBooster();
    syncPackUI();
    return;
  }

  hideBooster();
  const fragment = document.createDocumentFragment();
  current.cards.forEach((id, index) => {
    const card = cardsById.get(id);
    const revealed = Boolean(current.revealed[index]);
    const slot = document.createElement('div');
    slot.className = `card-slot${revealed ? ' is-revealed' : ''}${
      state.known[id] ? ' is-known' : ''
    }`;
    slot.dataset.index = String(index);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = `card tier-${card.tier}${revealed ? ' is-flipped' : ''}${
      deal ? ' deal-in' : ''
    }`;
    button.dataset.index = String(index);
    if (deal) button.style.setProperty('--order', String(index));
    button.innerHTML = buildCardMarkup(card, index);
    slot.appendChild(button);
    slot.insertAdjacentHTML('beforeend', buildMarkRow(card));
    fragment.appendChild(slot);
  });
  refs.packGrid.appendChild(fragment);
  syncPackUI();
  if (deal) spawnPackBurst();
}

function refreshMarkUI() {
  const current = state.current;
  refs.packGrid.querySelectorAll('.card-slot').forEach((slot) => {
    const id = current?.cards[Number(slot.dataset.index)];
    if (!id) return;
    const known = Boolean(state.known[id]);
    slot.classList.toggle('is-known', known);
    slot.querySelectorAll('.mark-btn').forEach((button) => {
      const active = (button.dataset.mark === 'known') === known;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  });
}

function syncPackUI({ syncFlipClasses = true } = {}) {
  const current = state.current;
  const mode = current?.mode === 'review' ? 'review' : 'draw';
  const packSize = current ? current.cards.length : 0;
  const revealedCount = current ? current.revealed.filter(Boolean).length : 0;
  const allRevealed = Boolean(current) && packSize > 0 && revealedCount === packSize;
  const poolCount = pendingPoolIds().length;

  if (syncFlipClasses) {
    refs.packGrid.querySelectorAll('.card').forEach((element) => {
      syncCardVisual(element, Number(element.dataset.index));
    });
  }

  if (!current) {
    if (boosterTearing) {
      refs.stageTitle.textContent = '嘶——封口撕开了';
      refs.stageSub.textContent = '五位学者正在跳出卡包…';
    } else {
      refs.stageTitle.textContent = '撕开封口，遇见五位学者';
      refs.stageSub.textContent =
        '按住卡包封口向右撕开，或点「拆一包」一键打开。每包 5 张，至少 1 张高稀有度。';
    }
  } else if (bulkRevealing) {
    refs.stageTitle.textContent = mode === 'review' ? '正在翻开复习包…' : '正在翻开这包卡…';
    refs.stageSub.textContent = `${packSize} 张卡依次揭晓，稍等一下。`;
  } else if (!allRevealed) {
    if (mode === 'review') {
      refs.stageTitle.textContent = '复习一包：还认不认得 TA？';
      refs.stageSub.textContent =
        revealedCount === 0
          ? `从复习池抽了 ${packSize} 位${packSize < PACK_SIZE ? '（池里只剩这些了）' : ''}。点击卡片翻开，点开翻开的卡看词条。`
          : `已翻开 ${revealedCount} / ${packSize}，还剩 ${packSize - revealedCount} 张。`;
    } else {
      refs.stageTitle.textContent =
        packSize === PACK_SIZE ? '点击卡牌，翻开你的五位学者' : '点击卡牌，翻开学者';
      refs.stageSub.textContent =
        revealedCount === 0
          ? '卡牌已就位。点击任意一张，或者用上方按钮一次翻开全部。'
          : `已翻开 ${revealedCount} / ${packSize}，还剩 ${packSize - revealedCount} 张。`;
    }
  } else {
    refs.stageTitle.textContent =
      mode === 'review' ? '复习包翻完了，还记得吗？' : '这包开完了，手气如何？';
    refs.stageSub.textContent =
      '点开已翻开的卡可看词条与关联词汇，顺手标记「记住了」或「还没记住」。';
  }

  let buttonLabel = '拆一包';
  let buttonDisabled = false;
  if (boosterTearing) {
    buttonLabel = '撕开中…';
    buttonDisabled = true;
  } else if (bulkRevealing) {
    buttonLabel = '翻开中…';
    buttonDisabled = true;
  } else if (!current) {
    buttonLabel = '拆一包';
  } else if (!allRevealed) {
    buttonLabel = '全部翻开';
  } else {
    buttonLabel = '再来一包';
  }
  refs.primaryBtn.textContent = buttonLabel;
  refs.primaryBtn.disabled = buttonDisabled;

  refs.reviewBtn.disabled =
    !cardsById.size ||
    bulkRevealing ||
    boosterTearing ||
    poolCount === 0 ||
    Boolean(current && !allRevealed);
  if (!cardsById.size) refs.reviewBtn.title = '';
  else if (boosterTearing) refs.reviewBtn.title = '正在撕开卡包，稍等一下';
  else if (poolCount === 0) {
    refs.reviewBtn.title = '复习池空了：拆一包新卡，或者把卡片标记为「还没记住」后回来复习';
  } else if (current && !allRevealed) refs.reviewBtn.title = '先把当前这包翻开';
  else refs.reviewBtn.title = `从复习池的 ${poolCount} 位里抽最多 5 位`;

  if (!current) {
    refs.packSummary.innerHTML = `
      <span class="summary-hint">${
        boosterTearing
          ? '正在撕开封口…'
          : `卡包未拆 · 卡池共 ${cards.length} 位学者，其中高稀有度 ${highPool.length} 位`
      }</span>
    `;
    return;
  }

  if (bulkRevealing || !allRevealed) {
    refs.packSummary.innerHTML = `
      <span class="summary-label">${mode === 'review' ? '复习进度' : '本包进度'}</span>
      <span class="summary-progress">${bulkRevealing ? '正在翻开…' : `已翻开 ${revealedCount} / ${packSize}`}</span>
      ${!bulkRevealing && revealedCount === 0 ? '<span class="summary-hint">点击任意卡牌开始</span>' : ''}
      ${!bulkRevealing && revealedCount > 0 ? '<span class="summary-hint">点击已翻开的卡可看词条</span>' : ''}
    `;
    return;
  }

  const packCards = current.cards.map((id) => cardsById.get(id));
  const knownInPack = packCards.filter((card) => state.known[card.id]).length;
  const best = [...packCards].sort(
    (a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || a.rank - b.rank,
  )[0];

  if (mode === 'review') {
    refs.packSummary.innerHTML = `
      <span class="summary-label">复习包结果</span>
      <span class="summary-best tier-${best.tier}"><b>${best.tier}</b>${escapeHtml(
        best.tierLabel,
      )} · ${escapeHtml(best.name)}</span>
      <span class="pill${knownInPack === packSize ? ' pill-pity' : ''}">本包记住 ${knownInPack} / ${packSize}</span>
      <span class="pill">复习池还剩 ${poolCount} 位</span>
      ${poolCount === 0 ? '<span class="summary-hint">池子清空了，去拆新卡吧。</span>' : ''}
    `;
    return;
  }

  const newCount = current.newFlags.filter(Boolean).length;
  const highCount = packCards.filter((card) => isHighTier(card.tier)).length;
  refs.packSummary.innerHTML = `
    <span class="summary-label">本包结果</span>
    <span class="summary-best tier-${best.tier}"><b>${best.tier}</b>${escapeHtml(
      best.tierLabel,
    )} · ${escapeHtml(best.name)}</span>
    <span class="pill">新获得 ${newCount}</span>
    <span class="pill">重复 ${packSize - newCount}</span>
    ${highCount > 1 ? `<span class="pill">高稀有度 ${highCount} 张</span>` : ''}
    ${current.pityTriggered ? '<span class="pill pill-pity">第 5 张保底触发</span>' : ''}
    ${knownInPack > 0 ? `<span class="pill pill-known">本包已记住 ${knownInPack}</span>` : ''}
  `;
}

function drawNewPack() {
  if (bulkRevealing) return;
  resetBoosterMotion();
  const pack = drawPack(cards, createRng());
  const newFlags = [];
  for (const id of pack.cards) {
    const isNew = !state.owned[id];
    newFlags.push(isNew);
    state.owned[id] = (state.owned[id] || 0) + 1;
  }
  state.opened += 1;
  state.current = {
    mode: 'draw',
    cards: pack.cards,
    revealed: Array(PACK_SIZE).fill(false),
    newFlags,
    pityTriggered: pack.pityTriggered,
  };
  bulkRevealing = false;
  persist();
  renderStats();
  renderPack(true);
  renderCollection();
}

function startReviewPack() {
  if (!cardsById.size || bulkRevealing || boosterTearing) return;
  if (state.current && state.current.revealed.some((revealed) => !revealed)) return;
  const pool = pendingPoolIds();
  if (!pool.length) return;
  const ids = drawReviewPack(pool, createRng());
  state.reviewed = (state.reviewed || 0) + 1;
  state.current = {
    mode: 'review',
    cards: ids,
    revealed: ids.map(() => false),
    newFlags: ids.map(() => false),
    pityTriggered: false,
  };
  bulkRevealing = false;
  persist();
  renderStats();
  renderPack(true);
}

function revealCard(index) {
  if (!state.current || bulkRevealing || state.current.revealed[index]) return;
  state.current.revealed[index] = true;
  persist();
  const cardElement = refs.packGrid.querySelector(`.card[data-index="${index}"]`);
  if (cardElement) syncCardVisual(cardElement, index);
  syncPackUI({ syncFlipClasses: false });
}

function revealAll() {
  if (!state.current || bulkRevealing) return;
  const pending = state.current.revealed
    .map((revealed, index) => (revealed ? -1 : index))
    .filter((index) => index >= 0);
  if (pending.length === 0) return;

  bulkRevealing = true;
  const token = revealToken;
  state.current.revealed = state.current.revealed.map(() => true);
  persist();
  syncPackUI({ syncFlipClasses: false });

  pending.forEach((index, order) => {
    window.setTimeout(() => {
      if (token !== revealToken) return;
      const cardElement = refs.packGrid.querySelector(`.card[data-index="${index}"]`);
      if (cardElement) syncCardVisual(cardElement, index);
      if (order === pending.length - 1) {
        window.setTimeout(() => {
          if (token !== revealToken) return;
          bulkRevealing = false;
          syncPackUI();
        }, 430);
      }
    }, order * 150);
  });
}

function onPrimaryClick() {
  if (!cardsById.size || bulkRevealing) return;
  if (!state.current) {
    if (!boosterTearing) autoTearBooster();
    return;
  }
  if (boosterTearing) return;
  if (state.current.revealed.some((revealed) => !revealed)) revealAll();
  else showSealedPack();
}

function showSealedPack() {
  resetBoosterMotion();
  state.current = null;
  persist();
  renderPack(false);
}

function markCard(cardId, remember) {
  if (!cardsById.has(cardId) || !state.owned[cardId]) return;
  const nextKnown = Boolean(remember);
  const wasKnown = Boolean(state.known[cardId]);
  if (wasKnown === nextKnown) return;
  if (nextKnown) state.known[cardId] = 1;
  else delete state.known[cardId];
  persist();
  renderStats();
  refreshMarkUI();
  syncPackUI({ syncFlipClasses: false });
  if (refs.vocabDialog.open) renderVocabSheet();
  if (!refs.collectionView.hidden) renderCollection();
}

/* ---------- vocab sheet ---------- */

function renderVocabSheet() {
  const card = cardsById.get(sheetCardId);
  if (!card) return;
  const known = Boolean(state.known[card.id]);
  const papers = (card.papers || [])
    .map((paper) => `<span class="paper-chip">${escapeHtml(paper.replace('Paper ', 'P'))}</span>`)
    .join('');
  const notes = card.notes || [];
  const related = card.related || [];
  const notesHtml = notes
    .map(
      (note) => `
        <article class="note-block">
          <div class="note-tags">
            <span class="note-paper">${escapeHtml((note.paper || '').replace('Paper ', 'P'))}</span>
            ${(note.units || []).map((unit) => `<span class="note-unit">${escapeHtml(unit)}</span>`).join('')}
          </div>
          <p class="note-def">${escapeHtml(note.definition)}</p>
        </article>
      `,
    )
    .join('');
  const relatedHtml = related
    .map(
      (term) => `
        <li class="related-item">
          <div class="related-head">
            <span class="related-term">${escapeHtml(term.term)}</span>
            <span class="related-zh">${escapeHtml(term.chinese)}</span>
            <span class="related-src">${SOURCE_LABELS[term.source] || '相关'}</span>
          </div>
          <p class="related-def">${escapeHtml(term.definition)}</p>
        </li>
      `,
    )
    .join('');

  refs.vocabContent.innerHTML = `
    <div class="vocab-head tier-${card.tier}">
      <div class="vocab-top">
        <span class="tier-badge">${card.tier}<i>${escapeHtml(card.tierLabel)}</i></span>
        <span class="card-rank">NO.${String(card.rank).padStart(3, '0')}</span>
      </div>
      <h2 id="vocab-title">${escapeHtml(card.name)}</h2>
      <p class="vocab-meta">
        <span class="vocab-cats">${escapeHtml(displayCategories(card))}</span>
        <span class="vocab-papers">${papers}</span>
      </p>
    </div>
    <section class="vocab-section">
      <h3 class="vocab-section-title">TA 在词库里 <span>${notes.length} 条</span></h3>
      ${notesHtml || '<p class="related-empty">这个词库里还没有这位学者的词条。</p>'}
    </section>
    <section class="vocab-section">
      <h3 class="vocab-section-title">关联词汇 <span>${related.length} 个</span></h3>
      <ul class="related-list">${relatedHtml || '<li class="related-empty">暂时没有可关联的词条。</li>'}</ul>
      <p class="vocab-footnote">关联词汇优先取词库中已有的上下位概念与释义中提到的词，不足时补充同单元的词汇；带标记说明来源。</p>
    </section>
    <div class="vocab-actions">
      <span class="vocab-state">${known ? '已记住 · 暂别复习池' : '在复习池里 · 之后还会再遇到'}</span>
      <div class="vocab-buttons">
        <button type="button" class="btn btn-primary btn-small" data-mark="known" aria-pressed="${known}">${known ? '✓ 已记住' : '记住了'}</button>
        <button type="button" class="btn btn-ghost btn-small" data-mark="unknown" aria-pressed="${!known}">还没记住</button>
      </div>
    </div>
  `;
}

function openVocabSheet(cardId) {
  const card = cardsById.get(cardId);
  if (!card || !state.owned[cardId]) return;
  sheetCardId = cardId;
  renderVocabSheet();
  if (typeof refs.vocabDialog.showModal === 'function') {
    if (!refs.vocabDialog.open) refs.vocabDialog.showModal();
  } else refs.vocabDialog.setAttribute('open', '');
  // showModal() would focus the first button (the mark buttons at the bottom)
  // and scroll the sheet past the scholar's name; focus the sheet itself instead.
  refs.vocabDialog.scrollTop = 0;
  refs.vocabContent.focus({ preventScroll: true });
}

/* ---------- collection ---------- */

function renderFilters() {
  const ownedTotal = Object.keys(state.owned).length;
  const parts = [];
  parts.push(`
    <button type="button" class="filter-btn${activeFilter === 'ALL' ? ' is-active' : ''}" data-filter="ALL" aria-pressed="${activeFilter === 'ALL'}">
      全部<span class="filter-count">${ownedTotal}/${cards.length}</span>
    </button>
  `);
  for (const tier of TIER_ORDER) {
    const tierInfo = meta.tiers[tier];
    const tierCards = cards.filter((card) => card.tier === tier);
    const ownedInTier = tierCards.filter((card) => state.owned[card.id]).length;
    parts.push(`
      <button type="button" class="filter-btn${activeFilter === tier ? ' is-active' : ''}" data-filter="${tier}" aria-pressed="${activeFilter === tier}">
        <span class="tier-dot tier-${tier}"></span>${tier} ${escapeHtml(tierInfo.label)}<span class="filter-count">${ownedInTier}/${tierInfo.count}</span>
      </button>
    `);
  }
  refs.tierFilters.innerHTML = parts.join('');
}

function renderCollection() {
  const ownedTotal = Object.keys(state.owned).length;
  const knownTotal = cards.filter((card) => state.owned[card.id] && state.known[card.id]).length;
  refs.collectionProgress.textContent = `已收集 ${ownedTotal} / ${cards.length} 位学者 · 已记住 ${knownTotal} 位 · 还差 ${
    cards.length - ownedTotal
  } 位`;
  refs.progressFill.style.width = `${(ownedTotal / cards.length) * 100}%`;
  renderFilters();

  const ownedOnly = Boolean(refs.ownedOnly.checked);
  const visibleCards = cards.filter(
    (card) =>
      (activeFilter === 'ALL' || card.tier === activeFilter) &&
      (!ownedOnly || state.owned[card.id]),
  );

  if (visibleCards.length === 0) {
    refs.collectionGrid.innerHTML =
      '<div class="collection-empty">这个筛选下还没有卡片。换一个档位，或者先回去拆一包。</div>';
    return;
  }

  refs.collectionGrid.innerHTML = visibleCards
    .map((card) => {
      const count = state.owned[card.id] || 0;
      const owned = count > 0;
      const known = owned && Boolean(state.known[card.id]);
      const categories = displayCategories(card);
      const tag = owned ? 'button' : 'article';
      const tagAttrs = owned
        ? `type="button" data-card-id="${escapeHtml(card.id)}" aria-label="${escapeHtml(
            card.name,
          )} 的词条与复习标记"`
        : '';
      return `
        <${tag} class="mini-card tier-${card.tier} ${owned ? 'is-owned' : 'is-locked'}${
          known ? ' is-known' : ''
        }" ${tagAttrs}>
          <span class="mini-head">
            <span class="mini-badge">${card.tier}<em>${escapeHtml(card.tierLabel)}</em></span>
            <span class="mini-head-right">
              ${known ? '<span class="mini-known">✓ 记住</span>' : ''}
              <span class="mini-rank">#${String(card.rank).padStart(3, '0')}</span>
            </span>
          </span>
          <span class="mini-body">
            ${
              owned
                ? `<span class="mini-name ${nameClass(card.name)}">${escapeHtml(card.name)}</span>
                   <span class="mini-cats">${escapeHtml(categories)}</span>`
                : '<span class="mini-lock-mark">?</span><span class="mini-lock-text">尚未获得</span>'
            }
          </span>
          <span class="mini-foot">
            <span>${owned ? `已获得 ×${count}` : `${card.tier} ${escapeHtml(card.tierLabel)}`}</span>
            <span>${(card.papers || []).slice(0, 2).map((paper) => paper.replace('Paper ', 'P')).join(' ')}</span>
          </span>
        </${tag}>
      `;
    })
    .join('');
}

function setActiveView(view) {
  const showCollection = view === 'collection';
  refs.drawView.hidden = showCollection;
  refs.collectionView.hidden = !showCollection;
  refs.navDraw.classList.toggle('is-active', !showCollection);
  refs.navCollection.classList.toggle('is-active', showCollection);
  refs.navDraw.setAttribute('aria-pressed', String(!showCollection));
  refs.navCollection.setAttribute('aria-pressed', String(showCollection));
  if (showCollection) renderCollection();
  window.scrollTo(0, 0);
}

function openRules() {
  if (typeof refs.rulesDialog.showModal === 'function') refs.rulesDialog.showModal();
  else refs.rulesDialog.setAttribute('open', '');
}

function resetProgress() {
  revealToken += 1;
  bulkRevealing = false;
  resetBoosterMotion();
  state = emptyState();
  activeFilter = 'ALL';
  refs.ownedOnly.checked = false;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    console.warn('无法清除本地存档。', error);
  }
  if (refs.vocabDialog.open) {
    refs.vocabDialog.close();
    sheetCardId = null;
  }
  if (refs.resetDialog.open) refs.resetDialog.close();
  setActiveView('draw');
  renderStats();
  renderPack(false);
  renderCollection();
}

function renderRules() {
  const expectedPills = TIER_ORDER.map(
    (tier) =>
      `<span class="prob-pill"><b>${tier}</b> ${odds.expected[tier].toFixed(3)} 张</span>`,
  ).join('');

  refs.rulesDynamic.innerHTML = `
    <ul class="rules-list">
      <li><strong>第 1–4 张</strong>：从全部 <strong>${cards.length}</strong> 位学者里分别均匀抽取，可以重复。</li>
      <li><strong>第 5 张</strong>：如果前 4 张都没有出现 UR/SR，就从 <strong>${highPool.length}</strong> 位 UR/SR 中均匀抽 1 张（保底）；否则继续从全部 ${cards.length} 位里抽。</li>
    </ul>
    <div class="rules-probs">
      <div class="rules-prob-head"><span>单包期望张数</span><span>按上述规则精确计算</span></div>
      <div class="prob-row">${expectedPills}</div>
      <div class="prob-meta">
        第 5 张保底触发率 <strong>${formatPercent(odds.pityRate)}</strong> ·
        单包至少 1 张 UR 的概率 <strong>${formatPercent(odds.atLeastOne.UR)}</strong><br />
        整包至少 1 张 UR/SR 由规则保证；单包 UR+SR 期望 <strong>${odds.expectedHigh.toFixed(2)}</strong> 张。
      </div>
    </div>
    <div class="rules-review">
      <strong>复习怎么玩（不计概率）</strong>
      拆到的学者会自动进入复习池。点开已翻开的卡或图鉴里的卡，可以看 TA 在词库里的词条和关联词汇。标记「记住了」的学者会离开复习池；其余仍可通过「复习一包」再遇到——从池里抽最多 5 位，不重复。复习包没有稀有度保底，也不消耗拆包次数。
    </div>
    <p class="rules-caveat">
      档位来自 importance-draft v0.3 的草案重要度，仅供试玩抽卡节奏；${meta.citationMissingCount} 张引用缺失或异常的卡（其中 ${meta.citationMissingGroupCount} 张合著团队卡）暂按中性处理。
      它不代表学者价值，也不是考纲必背顺序。
    </p>
  `;
}

function bindEvents() {
  refs.primaryBtn.addEventListener('click', onPrimaryClick);
  refs.reviewBtn.addEventListener('click', startReviewPack);
  refs.booster.addEventListener('pointerdown', onBoosterPointerDown);
  window.addEventListener('pointermove', onBoosterPointerMove);
  window.addEventListener('pointerup', onBoosterPointerUp);
  window.addEventListener('pointercancel', onBoosterPointerCancel);
  refs.booster.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!event.target.closest?.('.booster-object')) return;
    event.preventDefault();
    autoTearBooster();
  });
  refs.packGrid.addEventListener('click', (event) => {
    const markButton = event.target.closest('.mark-btn');
    if (markButton) {
      if (bulkRevealing) return;
      markCard(markButton.dataset.cardId, markButton.dataset.mark === 'known');
      return;
    }
    const cardElement = event.target.closest('.card');
    if (!cardElement || !state.current || bulkRevealing) return;
    const index = Number(cardElement.dataset.index);
    if (state.current.revealed[index]) openVocabSheet(state.current.cards[index]);
    else revealCard(index);
  });
  refs.collectionGrid.addEventListener('click', (event) => {
    const tile = event.target.closest('.mini-card.is-owned[data-card-id]');
    if (tile) openVocabSheet(tile.dataset.cardId);
  });
  refs.vocabDialog.addEventListener('click', (event) => {
    if (event.target === refs.vocabDialog) refs.vocabDialog.close();
  });
  refs.vocabDialog.addEventListener('close', () => {
    sheetCardId = null;
  });
  refs.vocabContent.addEventListener('click', (event) => {
    const button = event.target.closest('[data-mark]');
    if (!button || !sheetCardId) return;
    const mark = button.dataset.mark;
    markCard(sheetCardId, mark === 'known');
    refs.vocabContent.querySelector(`[data-mark="${mark}"]`)?.focus({ preventScroll: true });
  });
  refs.navDraw.addEventListener('click', () => setActiveView('draw'));
  refs.navCollection.addEventListener('click', () => setActiveView('collection'));
  [refs.rulesBtn, refs.rulesLink].forEach((button) => {
    button.addEventListener('click', openRules);
  });
  refs.rulesDialog.addEventListener('click', (event) => {
    if (event.target === refs.rulesDialog) refs.rulesDialog.close();
  });
  refs.tierFilters.addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]');
    if (!button) return;
    activeFilter = button.dataset.filter;
    renderCollection();
    refs.tierFilters.querySelector(`[data-filter="${activeFilter}"]`)?.focus({ preventScroll: true });
  });
  refs.ownedOnly.addEventListener('change', renderCollection);
  refs.resetBtn.addEventListener('click', () => refs.resetDialog.showModal());
  refs.resetCancel.addEventListener('click', () => refs.resetDialog.close());
  refs.resetConfirm.addEventListener('click', resetProgress);
  refs.resetDialog.addEventListener('click', (event) => {
    if (event.target === refs.resetDialog) refs.resetDialog.close();
  });
}

function showLoadError(error) {
  console.error(error);
  refs.loadError.hidden = false;
  refs.loadError.innerHTML = `无法读取卡牌数据：${escapeHtml(
    error?.message || String(error),
  )}。请通过本地服务器打开本页（见 README），不要直接双击 HTML 文件。`;
  refs.primaryBtn.disabled = true;
  refs.primaryBtn.textContent = '数据未加载';
}

async function boot() {
  try {
    const response = await fetch('./cards.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!payload || !Array.isArray(payload.cards) || payload.cards.length === 0 || !payload.meta) {
      throw new Error('cards.json 格式不正确');
    }

    cards = payload.cards.slice().sort((a, b) => a.rank - b.rank);
    cardsById = new Map(cards.map((card) => [card.id, card]));
    if (cardsById.size !== cards.length) throw new Error('卡牌 ID 有重复');
    meta = payload.meta;
    highPool = cards.filter((card) => isHighTier(card.tier));
    if (!highPool.length) throw new Error('卡池缺少 UR/SR');
    odds = computePackOdds(cards);
    state = loadState();

    renderRules();
    bindEvents();
    renderStats();
    renderPack(false);
    renderCollection();
    setActiveView('draw');
  } catch (error) {
    showLoadError(error);
  }
}

boot();
