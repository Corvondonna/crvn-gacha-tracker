import { GAMES, type GameId } from "./games"

/**
 * Community-mined per-pull rate increment after soft pity.
 *
 * HoYoverse character banners (Genshin, HSR, ZZZ):
 *   Pulls 1-73: 0.6% flat
 *   Pull 74+: base 0.6% + 6.0% per pull past 73
 *   Pull 90: hard pity (100%)
 *
 * HoYoverse weapon banners:
 *   Pulls 1-62: 0.7% flat (Genshin) or similar
 *   Pull 63+: base + 7.0% per pull past 62
 *   Pull 80: hard pity (100%)
 *
 * Wuthering Waves character banner:
 *   Pulls 1-65: 0.8% flat
 *   Pull 66+: base 0.8% + 6.0% per pull past 65
 *   Pull 80: hard pity (100%)
 *
 * Wuthering Waves weapon banner:
 *   Pulls 1-55: 0.8% flat
 *   Pull 56+: base + 6.0% per pull past 55
 *   Pull 80: hard pity (100%)
 *
 * Sources: community data mining, paimon.moe aggregate stats,
 * starrailstation.com aggregate data.
 */

const SOFT_PITY_INCREMENT: Record<string, number> = {
  "genshin:char": 0.06,
  "genshin:weapon": 0.07,
  "hsr:char": 0.06,
  "hsr:weapon": 0.07,
  "zzz:char": 0.06,
  "zzz:weapon": 0.07,
  "wuwa:char": 0.06,
  "wuwa:weapon": 0.06,
  "nte:char": 0.06,
  "nte:weapon": 0.06,
  // Silver Palace: 5-star rate goes 0.8% -> 14.4% at pull 79.
  // Char soft pity 66 (14 steps to 79), Motive soft pity 65 (15 steps).
  // Fits the stated consolidated featured rates (~1.42% / ~1.50%).
  "sp:char": (0.144 - 0.008) / 14,
  "sp:weapon": (0.144 - 0.008) / 15,
}

/**
 * Builds the per-pull probability table for hitting a 5-star
 * using community-mined escalating soft pity rates.
 *
 * After soft pity starts, each subsequent pull adds a fixed
 * increment (~6-7%) on top of the base rate, capping at 100%
 * at hard pity.
 */
function buildRateTable(
  baseRate: number,
  softPity: number,
  hardPity: number,
  increment: number
): number[] {
  const table: number[] = []

  for (let pull = 1; pull <= hardPity; pull++) {
    if (pull < softPity) {
      table.push(baseRate)
    } else if (pull < hardPity) {
      const pullsIntoPity = pull - softPity + 1
      table.push(Math.min(baseRate + increment * pullsIntoPity, 1.0))
    } else {
      table.push(1.0)
    }
  }

  return table
}

// Cache rate tables: "gameId:char" or "gameId:weapon"
const rateTableCache: Record<string, number[]> = {}

function getCharRateTable(gameId: GameId): number[] {
  if (gameId === "uma") {
    // Uma has no pity system — all call sites must route to the spark
    // model (computeSparkProbability). Falling through here would produce
    // silently wrong numbers with the default soft-pity increment.
    console.warn("[probability] Pity rate table requested for uma; use computeSparkProbability instead")
  }
  const key = `${gameId}:char`
  if (!rateTableCache[key]) {
    const c = GAMES[gameId]
    const increment = SOFT_PITY_INCREMENT[key] ?? 0.06
    rateTableCache[key] = buildRateTable(c.baseRate5Star, c.softPityStart, c.pity5Star, increment)
  }
  return rateTableCache[key]
}

function getWeaponRateTable(gameId: GameId): number[] {
  const key = `${gameId}:weapon`
  if (!rateTableCache[key]) {
    const c = GAMES[gameId]
    const increment = SOFT_PITY_INCREMENT[key] ?? 0.07
    rateTableCache[key] = buildRateTable(c.weaponBaseRate, c.weaponSoftPityStart, c.weaponPity, increment)
  }
  return rateTableCache[key]
}

/**
 * Per-pull probability of the FEATURED 5-star for games where losing the
 * 50/50 keeps pity (lossKeepsPity). Every non-hard-pity 5-star is a coin
 * flip, so featured rate = 5-star rate / 2; hard pity is always featured.
 * The pity counter is "pulls since last featured 5-star".
 */
function getFeaturedOnlyTable(gameId: GameId, banner: "char" | "weapon"): number[] {
  const key = `${gameId}:${banner}:featured`
  if (!rateTableCache[key]) {
    const base = banner === "char" ? getCharRateTable(gameId) : getWeaponRateTable(gameId)
    rateTableCache[key] = base.map((r, i) => (i === base.length - 1 ? 1.0 : r / 2))
  }
  return rateTableCache[key]
}

/**
 * Probability of getting at least one 5-star within N pulls,
 * starting from a known pity count.
 */
function probabilityOfAnyHit(
  table: number[],
  hardPity: number,
  currentPity: number,
  availablePulls: number
): number {
  if (availablePulls <= 0) return 0

  let pNoHit = 1.0
  let pity = currentPity

  for (let i = 0; i < availablePulls; i++) {
    pity++
    if (pity > hardPity) return 1.0
    const rate = table[pity - 1]
    pNoHit *= (1 - rate)
    if (pNoHit <= 0) return 1.0
  }

  return 1 - pNoHit
}

/**
 * Probability of getting the featured character, accounting for 50/50.
 */
function probabilityOfFeaturedCharacter(
  gameId: GameId,
  currentPity: number,
  availablePulls: number,
  isGuaranteed: boolean
): number {
  if (availablePulls <= 0) return 0

  const table = getCharRateTable(gameId)
  const hardPity = GAMES[gameId].pity5Star

  if (GAMES[gameId].lossKeepsPity) {
    // No guarantee carry-over; a single pity curve toward the featured item
    return probabilityOfAnyHit(getFeaturedOnlyTable(gameId, "char"), hardPity, currentPity, availablePulls)
  }

  if (isGuaranteed) {
    return probabilityOfAnyHit(table, hardPity, currentPity, availablePulls)
  }

  // On 50/50: sum over each possible first-hit position
  let totalProb = 0
  let pSurvival = 1.0
  let pity = currentPity

  for (let k = 0; k < availablePulls; k++) {
    pity++
    if (pity > hardPity) {
      const remaining = availablePulls - k - 1
      const pSecond = probabilityOfAnyHit(table, hardPity, 0, remaining)
      totalProb += pSurvival * (0.5 + 0.5 * pSecond)
      return Math.min(totalProb, 1.0)
    }

    const rate = table[pity - 1]
    const pHitHere = pSurvival * rate
    const remaining = availablePulls - k - 1
    const pSecond = probabilityOfAnyHit(table, hardPity, 0, remaining)
    totalProb += pHitHere * (0.5 + 0.5 * pSecond)

    pSurvival *= (1 - rate)
    if (pSurvival <= 1e-10) break
  }

  return Math.min(totalProb, 1.0)
}

/**
 * Probability of getting the featured weapon.
 *
 * For WuWa (weaponGuaranteed=true): just need to hit any 5-star weapon.
 * All other weapon banners use a simple 50/50 system (same as character):
 * lose the 50/50 → the next 5-star is guaranteed to be featured.
 * (The old fate-point system was removed from the tracked games.)
 */
function probabilityOfFeaturedWeapon(
  gameId: GameId,
  currentPity: number,
  availablePulls: number,
  isGuaranteed: boolean
): number {
  if (availablePulls <= 0) return 0

  const config = GAMES[gameId]
  const table = getWeaponRateTable(gameId)
  const hardPity = config.weaponPity

  if (config.lossKeepsPity) {
    return probabilityOfAnyHit(getFeaturedOnlyTable(gameId, "weapon"), hardPity, currentPity, availablePulls)
  }

  if (config.weaponGuaranteed || isGuaranteed) {
    // WuWa or already guaranteed: just need any 5-star weapon hit
    return probabilityOfAnyHit(table, hardPity, currentPity, availablePulls)
  }

  // All weapon banners now use a simple 50/50 system (same as character).
  // Lose the 50/50 → next 5-star is guaranteed to be featured.
  let totalProb = 0
  let pSurvival = 1.0
  let pity = currentPity

  for (let k = 0; k < availablePulls; k++) {
    pity++
    if (pity > hardPity) {
      const remaining = availablePulls - k - 1
      const pSecond = probabilityOfAnyHit(table, hardPity, 0, remaining)
      totalProb += pSurvival * (0.5 + 0.5 * pSecond)
      return Math.min(totalProb, 1.0)
    }

    const rate = table[pity - 1]
    const pHitHere = pSurvival * rate
    const remaining = availablePulls - k - 1
    const pSecond = probabilityOfAnyHit(table, hardPity, 0, remaining)
    totalProb += pHitHere * (0.5 + 0.5 * pSecond)

    pSurvival *= (1 - rate)
    if (pSurvival <= 1e-10) break
  }

  return Math.min(totalProb, 1.0)
}

/**
 * Combined probability of getting both character AND weapon.
 *
 * Two modes depending on whether the game has separate pull items per banner:
 *
 * 1. Separate pull items with shared premium currency (WuWa: Radiant/Forging
 *    Tide, NTE: Solid Dice/Triple Key, SP: Judgement/Deduction Shot). Dedicated items are banner-locked, but
 *    currency converts into either kind. Modeled as char-first allocation:
 *    the character consumes dedicated char items, then currency; whatever
 *    currency remains converts into weapon pulls on top of dedicated weapon
 *    items. P(both) = sum over k of P(char secured at exactly k pulls)
 *    * P(weapon with weaponItems + leftover currency).
 *
 * 2. Shared pool (Genshin, HSR, ZZZ use the same pull item for both banners):
 *    Every pull spent on character is one fewer for weapon. Same sequential
 *    model with a single pool:
 *    P(both) = sum over k of P(char secured at exactly k pulls) * P(weapon with N-k pulls)
 *
 * @param sharedPulls - for separate-item games: how many of charPulls come
 *   from convertible currency (rather than dedicated char items). Ignored
 *   for shared-pool games.
 */
function probabilityOfCharAndWeapon(
  gameId: GameId,
  charPity: number,
  charPulls: number,
  charGuaranteed: boolean,
  weaponPity: number,
  weaponPulls: number,
  weaponGuaranteed: boolean,
  sharedPulls: number = 0
): number {
  const config = GAMES[gameId]

  if (charPulls <= 0) {
    // No character pulls at all: both cannot happen unless char needs 0 pulls,
    // which the model does not track — return 0.
    return 0
  }

  // Build CDF for character: cdf[k] = P(featured char secured in ≤ k pulls)
  const cdf: number[] = new Array(charPulls + 1)
  cdf[0] = 0
  for (let k = 1; k <= charPulls; k++) {
    cdf[k] = probabilityOfFeaturedCharacter(gameId, charPity, k, charGuaranteed)
  }

  // Separate dedicated items, shared convertible currency
  if (config.weaponPullItem !== null) {
    const shared = Math.max(0, Math.min(sharedPulls, charPulls))
    const dedicatedChar = charPulls - shared

    let combined = 0
    for (let k = 1; k <= charPulls; k++) {
      const pCharExactlyK = cdf[k] - cdf[k - 1]
      if (pCharExactlyK <= 1e-10) continue
      // Character consumes dedicated items first, then shared currency
      const sharedUsed = Math.max(0, k - dedicatedChar)
      const weaponBudget = weaponPulls + (shared - sharedUsed)
      const pWeapon = probabilityOfFeaturedWeapon(
        gameId, weaponPity, weaponBudget, weaponGuaranteed
      )
      combined += pCharExactlyK * pWeapon
    }
    return Math.min(combined, 1.0)
  }

  // Shared pool: charPulls and weaponPulls represent the same resources.
  // Use charPulls as the total pool size.
  const totalPulls = charPulls

  // Convolution: for each pull count k where character is secured,
  // compute weapon probability with the remaining pulls.
  let combined = 0
  for (let k = 1; k <= totalPulls; k++) {
    const pCharExactlyK = cdf[k] - cdf[k - 1]
    if (pCharExactlyK <= 1e-10) continue
    const remainingPulls = totalPulls - k
    const pWeapon = probabilityOfFeaturedWeapon(
      gameId, weaponPity, remainingPulls, weaponGuaranteed
    )
    combined += pCharExactlyK * pWeapon
  }

  return Math.min(combined, 1.0)
}

// --- Public API ---

export interface ProbabilityResult {
  /** 0-100 percentage */
  percent: number
  /** Color tier for display */
  tier: "guaranteed" | "high" | "medium" | "low" | "very-low"
  /** Total available pulls used for this calculation */
  pulls: number
}

function toResult(prob: number, pulls: number = 0): ProbabilityResult {
  const percent = Math.min(Math.round(prob * 100), 100)
  let tier: ProbabilityResult["tier"]
  if (percent >= 100) tier = "guaranteed"
  else if (percent >= 75) tier = "high"
  else if (percent >= 50) tier = "medium"
  else if (percent >= 25) tier = "low"
  else tier = "very-low"
  return { percent, tier, pulls }
}

/**
 * Compute probability for character only.
 */
export function computeCharacterProbability(
  gameId: GameId,
  currentPity: number,
  availablePulls: number,
  isGuaranteed: boolean
): ProbabilityResult {
  return toResult(probabilityOfFeaturedCharacter(gameId, currentPity, availablePulls, isGuaranteed), availablePulls)
}

/**
 * Compute combined probability for character + weapon.
 */
export function computeCombinedProbability(
  gameId: GameId,
  charPity: number,
  charPulls: number,
  charGuaranteed: boolean,
  weaponPity: number,
  weaponPulls: number,
  weaponGuaranteed: boolean,
  sharedPulls: number = 0
): ProbabilityResult {
  return toResult(
    probabilityOfCharAndWeapon(
      gameId, charPity, charPulls, charGuaranteed,
      weaponPity, weaponPulls, weaponGuaranteed, sharedPulls
    ),
    charPulls
  )
}

/**
 * Log of binomial coefficient C(n, k) using sum-of-logs for numerical stability.
 */
function logBinomialCoeff(n: number, k: number): number {
  if (k === 0 || k === n) return 0
  if (k > n) return -Infinity
  // Use the smaller of k and n-k for efficiency
  const m = Math.min(k, n - k)
  let result = 0
  for (let i = 0; i < m; i++) {
    result += Math.log(n - i) - Math.log(i + 1)
  }
  return result
}

/**
 * Binomial PMF: P(X = k) where X ~ Binomial(n, p).
 */
function binomialPMF(n: number, k: number, p: number): number {
  if (k > n || k < 0) return 0
  if (p <= 0) return k === 0 ? 1 : 0
  if (p >= 1) return k === n ? 1 : 0
  const logProb = logBinomialCoeff(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p)
  return Math.exp(logProb)
}

/**
 * Probability of getting at least `copiesNeeded` copies of a specific
 * rate-up item in a flat-rate spark gacha (Uma support cards).
 *
 * Natural copies follow Binomial(N, effectiveRate).
 * If pulls reach sparkThreshold, player gets 1 free copy (spark select).
 * Even with 200 pulls, the player still plays the odds during those pulls.
 * The spark copy is additive on top of whatever natural copies were pulled.
 *
 * @param copiesNeeded - total copies wanted (dupeCount + 1). 1 = base copy, 5 = max LB.
 */
function probabilityWithSpark(
  baseRate: number,
  rateUpShare: number,
  availablePulls: number,
  sparkThreshold: number,
  currentSparkCount: number = 0,
  copiesNeeded: number = 1
): number {
  if (availablePulls <= 0 || copiesNeeded <= 0) return 0

  const pullsToSpark = sparkThreshold > 0 ? sparkThreshold - currentSparkCount : Infinity
  const sparkBonus = availablePulls >= pullsToSpark ? 1 : 0
  const effectiveRate = baseRate * rateUpShare
  const requiredNatural = Math.max(0, copiesNeeded - sparkBonus)

  // Spark alone covers the requirement
  if (requiredNatural === 0) return 1.0

  // P(Binomial(N, p) >= requiredNatural) = 1 - sum_{k=0}^{requiredNatural-1} PMF(k)
  let cdfSum = 0
  for (let k = 0; k < requiredNatural; k++) {
    cdfSum += binomialPMF(availablePulls, k, effectiveRate)
  }

  return Math.max(0, Math.min(1 - cdfSum, 1.0))
}

/**
 * Compute probability for Uma-style gacha (flat rate, spark, no 50/50).
 * @param copiesNeeded - total copies wanted (default 1). For support cards, dupeCount + 1.
 */
export function computeSparkProbability(
  availablePulls: number,
  baseRate: number,
  rateUpShare: number,
  sparkThreshold: number,
  currentSparkCount: number = 0,
  copiesNeeded: number = 1
): ProbabilityResult {
  const prob = probabilityWithSpark(
    baseRate, rateUpShare, availablePulls, sparkThreshold, currentSparkCount, copiesNeeded
  )
  return toResult(prob, availablePulls)
}

