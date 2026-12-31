/**
 * Pure pack-drawing rules for the scholar-card prototype.
 * Kept DOM-free so the same code is used by the page and Node tests.
 */

export const TIER_ORDER = ['UR', 'SR', 'R', 'N', 'C'];
export const HIGH_TIERS = ['UR', 'SR'];
export const PACK_SIZE = 5;
export const STANDARD_DRAWS = 4;

export function isHighTier(tier) {
  return HIGH_TIERS.includes(tier);
}

/**
 * Draw one pack.
 *
 * Rule (v0.2):
 *   - first 4 cards: independently uniform over the whole pool (duplicates allowed);
 *   - if none of those 4 is UR/SR, the 5th comes uniformly from the UR/SR pool;
 *   - otherwise the 5th is another independent uniform draw from the whole pool.
 *
 * @param {Array<{id:string, tier:string}>} cards
 * @param {() => number} [rng] returns a number in [0, 1)
 * @returns {{cards: string[], pityTriggered: boolean}}
 */
export function drawPack(cards, rng = Math.random) {
  if (!Array.isArray(cards) || cards.length === 0) {
    throw new TypeError('卡池为空，无法拆包');
  }
  const highPool = cards.filter((card) => isHighTier(card.tier));
  if (highPool.length === 0) {
    throw new Error('卡池缺少 UR/SR，无法执行高稀有度保底');
  }

  const pick = (pool) => {
    const rawIndex = Math.floor(rng() * pool.length);
    const index = Math.min(pool.length - 1, Math.max(0, rawIndex));
    return pool[index];
  };

  const firstFour = Array.from({ length: STANDARD_DRAWS }, () => pick(cards));
  const hasHigh = firstFour.some((card) => isHighTier(card.tier));
  const fifth = hasHigh ? pick(cards) : pick(highPool);

  return {
    cards: [...firstFour, fifth].map((card) => card.id),
    pityTriggered: !hasHigh,
  };
}

/**
 * Draw a review pack: up to `max` distinct cards from the review pool
 * (owned cards not yet marked as remembered). No rarity rules apply here.
 * If the pool has fewer than `max` cards, all of them are returned.
 *
 * @param {string[]} poolIds
 * @param {() => number} [rng] returns a number in [0, 1)
 * @param {number} [max]
 * @returns {string[]}
 */
export function drawReviewPack(poolIds, rng = Math.random, max = PACK_SIZE) {
  if (!Array.isArray(poolIds)) {
    throw new TypeError('复习池必须是卡片 ID 数组');
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new TypeError('复习包张数无效');
  }
  const unique = [...new Set(poolIds)];
  for (let index = unique.length - 1; index > 0; index -= 1) {
    const value = rng();
    const raw = Number.isFinite(value) ? value : 0;
    const slot = Math.min(index, Math.max(0, Math.floor(raw * (index + 1))));
    [unique[index], unique[slot]] = [unique[slot], unique[index]];
  }
  return unique.slice(0, Math.min(max, unique.length));
}

/**
 * Exact probabilities/expectations under the rule above, for the rules dialog.
 *
 * @param {Array<{tier:string}>} cards
 */
export function computePackOdds(cards) {
  if (!Array.isArray(cards) || cards.length === 0) {
    throw new TypeError('卡池为空，无法计算概率');
  }
  const poolSize = cards.length;
  const tierCounts = Object.fromEntries(
    TIER_ORDER.map((tier) => [tier, cards.filter((card) => card.tier === tier).length]),
  );
  const highPoolSize = cards.filter((card) => isHighTier(card.tier)).length;
  if (highPoolSize === 0) {
    throw new Error('卡池缺少 UR/SR，无法计算保底概率');
  }

  // Probability that the first four cards contain no UR/SR -> fifth is a pity draw.
  const pityRate = Math.pow((poolSize - highPoolSize) / poolSize, STANDARD_DRAWS);
  const nonPityRate = 1 - pityRate;

  const expected = {};
  const atLeastOne = {};

  for (const tier of TIER_ORDER) {
    const tierCount = tierCounts[tier];
    const fifthExpected = isHighTier(tier)
      ? pityRate * (tierCount / highPoolSize) + nonPityRate * (tierCount / poolSize)
      : nonPityRate * (tierCount / poolSize);

    expected[tier] = STANDARD_DRAWS * (tierCount / poolSize) + fifthExpected;

    // P(no card of this tier in the whole pack)
    const noTierInFirstFour = Math.pow((poolSize - tierCount) / poolSize, STANDARD_DRAWS);
    const fifthNoTier = isHighTier(tier)
      ? (highPoolSize - tierCount) / highPoolSize // first 4 had no high -> pity pool only
      : 1; // first 4 had no high; a low tier cannot be drawn from the high pool
    const noTierWhenFirstFourHaveHigh = (poolSize - tierCount) / poolSize;
    const probabilityNoTier =
      pityRate * fifthNoTier +
      (noTierInFirstFour - pityRate) * noTierWhenFirstFourHaveHigh;

    atLeastOne[tier] = 1 - probabilityNoTier;
  }

  return {
    poolSize,
    highPoolSize,
    pityRate,
    firstFourHasHighRate: nonPityRate,
    guaranteedAtLeastOneHigh: true,
    expected,
    atLeastOne,
    expectedHigh:
      STANDARD_DRAWS * (highPoolSize / poolSize) +
      pityRate * 1 +
      nonPityRate * (highPoolSize / poolSize),
  };
}
