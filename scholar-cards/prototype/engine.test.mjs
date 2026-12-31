import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  drawPack,
  drawReviewPack,
  computePackOdds,
  isHighTier,
  PACK_SIZE,
} from './engine.js';

test('a pack always has five cards and at least one UR/SR', async () => {
  const { cards } = JSON.parse(
    await readFile(new URL('./cards.json', import.meta.url), 'utf8'),
  );
  const tierById = new Map(cards.map((card) => [card.id, card.tier]));

  for (let run = 0; run < 5000; run += 1) {
    const pack = drawPack(cards);
    assert.equal(pack.cards.length, PACK_SIZE);
    assert.ok(pack.cards.every((id) => tierById.has(id)));
    assert.ok(pack.cards.some((id) => isHighTier(tierById.get(id))));
  }
});

test('the fifth card comes from the high pool only when the first four are all low', () => {
  const cards = [
    { id: 'ur', tier: 'UR' },
    { id: 'sr', tier: 'SR' },
    { id: 'low', tier: 'C' },
  ];

  const alwaysLast = drawPack(cards, () => 0.999);
  assert.deepEqual(alwaysLast.cards, ['low', 'low', 'low', 'low', 'sr']);
  assert.equal(alwaysLast.pityTriggered, true);

  const alwaysFirst = drawPack(cards, () => 0);
  assert.deepEqual(alwaysFirst.cards, ['ur', 'ur', 'ur', 'ur', 'ur']);
  assert.equal(alwaysFirst.pityTriggered, false);
});

test('exact odds match the empirical distribution for the 194-card pool', async () => {
  const { cards } = JSON.parse(
    await readFile(new URL('./cards.json', import.meta.url), 'utf8'),
  );
  const odds = computePackOdds(cards);
  assert.equal(odds.poolSize, 194);
  assert.equal(odds.highPoolSize, 39);
  assert.ok(Math.abs(odds.pityRate - Math.pow(155 / 194, 4)) < 1e-12);
  assert.ok(Math.abs(odds.expected.UR - 0.3412125) < 1e-5);
  assert.ok(Math.abs(odds.expected.SR - 0.9895162) < 1e-5);
  assert.ok(Math.abs(odds.atLeastOne.UR - 0.3159769) < 1e-5);

  const tierById = new Map(cards.map((card) => [card.id, card.tier]));
  const trials = 30000;
  let pity = 0;
  const expectedTotals = Object.fromEntries(
    Object.entries(odds.expected).map(([tier, value]) => [tier, value * trials]),
  );
  for (let run = 0; run < trials; run += 1) {
    const pack = drawPack(cards);
    if (pack.pityTriggered) pity += 1;
    pack.cards.forEach((id) => {
      expectedTotals[tierById.get(id)] -= 1;
    });
  }
  assert.ok(Math.abs(pity / trials - odds.pityRate) < 0.02);
  for (const [tier, residual] of Object.entries(expectedTotals)) {
    assert.ok(
      Math.abs(residual) < trials * 0.045,
      `${tier} empirical count drifted by ${residual.toFixed(1)}`,
    );
  }
});

test('empty or high-tier-less pools fail loudly', () => {
  assert.throws(() => drawPack([]), /卡池为空/);
  assert.throws(() => computePackOdds([]), /卡池为空/);
  assert.throws(
    () => drawPack([{ id: 'low', tier: 'C' }]),
    /卡池缺少 UR\/SR/,
  );
});

test('a review pack draws distinct cards from the pool, at most five', () => {
  const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (let run = 0; run < 500; run += 1) {
    const picked = drawReviewPack(pool);
    assert.equal(picked.length, PACK_SIZE);
    assert.equal(new Set(picked).size, PACK_SIZE);
    assert.ok(picked.every((id) => pool.includes(id)));
  }
  // Duplicates in the pool are not offered twice, and order is rng-driven.
  assert.deepEqual(drawReviewPack(['a', 'a', 'b', 'c'], () => 0), ['b', 'c', 'a']);
  assert.deepEqual(drawReviewPack(['a', 'b', 'c'], () => 0.999), ['a', 'b', 'c']);
});

test('a smaller review pool returns every card once; bad input fails loudly', () => {
  assert.deepEqual(drawReviewPack(['only'], () => 0.5), ['only']);
  assert.deepEqual(drawReviewPack([], () => 0.5), []);
  assert.deepEqual(drawReviewPack(['a', 'b'], () => 0), ['b', 'a']);
  assert.throws(() => drawReviewPack('not-an-array'), /复习池/);
  assert.throws(() => drawReviewPack(['a'], () => 0, 0), /张数无效/);
});
