const QUOTE = 10n ** 18n;
const BPS = 10_000n;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const LINK_ID = /^[A-Za-z0-9_-]{1,36}$/;
const SIDES = ['Buy', 'Sell'];
const errors = Object.freeze({
  invalid: 'Invalid Bybit order input.',
  action: 'Only opens and explicit full closes are supported.',
  mode: 'Order scope does not match the confirmed Bybit position mode.',
  market: 'A tradable linear USDT perpetual and its matching quote are required.',
  decimal: 'An order input has an invalid decimal value.',
  account: 'Verified account state and scope ownership are required.',
  direction: 'The order conflicts with the existing position direction or working entry.',
  close: 'A full close requires a single owned position with no competing working entry.',
  profitExit: 'The current book cannot confirm a full close at the requested net return.',
  price: 'No eligible limit price is available within the price bounds.',
  quantity: 'Order quantity does not meet the limit-order size and step rules.',
  notional: 'Order notional does not meet the configured and exchange limits.',
});

export class OrderPolicyError extends Error {
  constructor(code, constraint, details) {
    const key = typeof code === 'string' && Object.hasOwn(errors, code) ? code : 'invalid';
    super(errors[key]);
    this.name = 'OrderPolicyError';
    this.code = key;
    if (constraint !== undefined) this.constraint = constraint;
    if (details !== undefined) this.details = details;
  }
}

const reject = (code, constraint, details) => { throw new OrderPolicyError(code, constraint, details); };

function unsignedDecimal(value) {
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) value = String(value);
  const parsed = typeof value === 'string' && value.length <= 43 && /^(\d{1,24})(?:\.(\d{1,18}))?$/.exec(value);
  if (parsed) return BigInt(parsed[1]) * QUOTE + BigInt((parsed[2] ?? '').padEnd(18, '0'));
}

function decimal(value, allowZero = false) {
  const amount = unsignedDecimal(value);
  if (amount === undefined || (!allowZero && amount === 0n)) reject('decimal');
  return amount;
}

function formatDecimal(value) {
  const fraction = String(value % QUOTE).padStart(18, '0').replace(/0+$/, '');
  return `${value / QUOTE}${fraction ? `.${fraction}` : ''}`;
}

const ceilDiv = (value, divisor) => (value + divisor - 1n) / divisor;
const max = (a, b) => a > b ? a : b;
const min = (a, b) => a < b ? a : b;

function positionModeIndices(mode) {
  if (mode === 'oneWay' || mode === 'one-way' || mode === 0) return [0];
  if (mode === 'hedge' || mode === 3) return [1, 2];
  reject('mode');
}

function matchesPositionSide(positionIdx, side) {
  return SIDES.includes(side) && (positionIdx === 0 || (positionIdx === 1 ? side === 'Buy' : side === 'Sell'));
}

function readAccountScope(account, config, intent, indices) {
  const { symbol, positionIdx } = intent;
  if (account?.ready !== true || account.environment !== config.environment ||
      !Array.isArray(account.positions) || !Array.isArray(account.orders) ||
      (account.exclusive !== true && !(Array.isArray(account.allowedScopes) &&
        account.allowedScopes.some((scope) => scope?.symbol === symbol && scope.positionIdx === positionIdx)))) {
    reject('account');
  }
  const positions = [];
  const entryOrders = [];
  for (const row of account.positions) {
    if (!row || typeof row !== 'object') reject('account');
    if (row.symbol !== symbol) continue;
    if (!indices.includes(row.positionIdx)) reject('mode');
    if (row.positionIdx !== positionIdx) continue;
    const size = decimal(row.size, true);
    if (size === 0n) continue;
    if (!matchesPositionSide(positionIdx, row.side)) reject('mode');
    positions.push({ side: row.side, size, ownerAgentId: row.ownerAgentId, entryPrice: row.entryPrice });
  }
  for (const order of account.orders) {
    if (!order || typeof order !== 'object') reject('account');
    if (order.symbol !== symbol || order.open === false) continue;
    if (!indices.includes(order.positionIdx)) reject('mode');
    if (order.positionIdx !== positionIdx || order.reduceOnly === true) continue;
    if (order.open !== true || order.reduceOnly !== false || order.intent !== 'entry') reject('account');
    entryOrders.push(order);
  }
  return { positions, entryOrders };
}

function readMarket(instrument, ticker, symbol) {
  if (instrument?.symbol !== symbol || ticker?.symbol !== symbol || instrument.contractType !== 'LinearPerpetual' ||
      instrument.status !== 'Trading' || instrument.quoteCoin !== 'USDT' || instrument.settleCoin !== 'USDT' ||
      instrument.isPreListing === true) reject('market');
  const prices = instrument.priceFilter;
  const sizes = instrument.lotSizeFilter;
  const minPrice = decimal(prices?.minPrice);
  const maxPrice = decimal(prices?.maxPrice);
  const tick = decimal(prices?.tickSize);
  const minQty = decimal(sizes?.minOrderQty);
  const maxQty = decimal(sizes?.maxOrderQty);
  const step = decimal(sizes?.qtyStep);
  const minNotional = decimal(sizes?.minNotionalValue, true);
  const bid = decimal(ticker.bid1Price);
  const ask = decimal(ticker.ask1Price);
  if (minPrice > maxPrice || minQty > maxQty || bid > ask || bid % tick !== 0n || ask % tick !== 0n) reject('market');
  return { minPrice, maxPrice, tick, minQty, maxQty, step, minNotional, bid, ask };
}

// Profit targets originate as JSON numbers, which may serialize in scientific notation.
// Round above the fixed precision outward so a positive threshold can never become zero.
function profitPercent(value) {
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) reject('profitExit', 'invalidTerms');
  const [, whole, fraction = '', exponent = '0'] = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  const amount = BigInt(whole + fraction);
  const shift = 18 + Number(exponent) - fraction.length;
  return shift >= 0 ? amount * 10n ** BigInt(shift) : ceilDiv(amount, 10n ** BigInt(-shift));
}

function displayedSize(levels, selling, best, limitPrice, tick) {
  if (!Array.isArray(levels) || levels.length === 0 || levels.length > 50) return undefined;
  let total = 0n;
  let previous;
  for (const level of levels) {
    if (!Array.isArray(level) || level.length !== 2) return undefined;
    const price = unsignedDecimal(level[0]);
    const size = unsignedDecimal(level[1]);
    if (!price || !size || price % tick !== 0n) return undefined;
    const ordered = previous === undefined ? price === best : (selling ? price < previous : price > previous);
    if (!ordered) return undefined;
    previous = price;
    if (selling ? price >= limitPrice : price <= limitPrice) total += size;
  }
  return total;
}

function planProfitLimit({ terms, position, market, side, slipPrice, ticker, takerFeeRate }) {
  const { bid, ask, tick, minPrice, maxPrice } = market;
  const { size } = position;
  if (!terms || typeof terms !== 'object') reject('profitExit', 'invalidTerms');
  const target = profitPercent(terms.targetNetPct);
  const configuredFee = profitPercent(terms.roundTripFeePct);
  const entry = unsignedDecimal(position.entryPrice);
  const takerFee = unsignedDecimal(takerFeeRate);
  if (!entry || takerFee === undefined || takerFee >= QUOTE) reject('profitExit', 'invalidTerms');

  // Both the configured estimate on entry notional and current taker fees on
  // each leg must fit. Use the stricter bound and round to a favorable tick.
  const ratio = QUOTE * 100n;
  const fee = takerFee * 100n;
  const selling = side === 'Sell';
  const configuredBound = selling ? ceilDiv(entry * (ratio + target + configuredFee), ratio * tick) :
    entry * (ratio - target - configuredFee) / (ratio * tick);
  const takerBound = selling ? ceilDiv(entry * (ratio + target + fee), (ratio - fee) * tick) :
    entry * (ratio - target - fee) / ((ratio + fee) * tick);
  const limitPrice = selling ? max(slipPrice, max(configuredBound, takerBound) * tick) :
    min(slipPrice, min(configuredBound, takerBound) * tick);
  const details = {
    bid: formatDecimal(bid), ask: formatDecimal(ask), limitPrice: formatDecimal(max(0n, limitPrice)),
    requiredSize: formatDecimal(size), targetNetPct: formatDecimal(target), roundTripFeePct: formatDecimal(configuredFee),
    takerFeeRate: formatDecimal(takerFee),
  };
  if (limitPrice < minPrice || limitPrice > maxPrice || (selling ? limitPrice > bid : limitPrice < ask)) {
    reject('profitExit', 'threshold', { ...details, availableSize: '0' });
  }
  const availableSize = displayedSize(selling ? ticker.bids : ticker.asks, selling, selling ? bid : ask, limitPrice, tick);
  if (availableSize === undefined) reject('profitExit', 'depth', details);
  const profitExitQuote = { ...details, availableSize: formatDecimal(availableSize) };
  if (availableSize < size) reject('profitExit', 'depth', profitExitQuote);
  return { limitPrice, profitExitQuote };
}

/** Prepare a bounded order and the opening exposure used by the final authorization. */
export function planOrderWithRisk(input) {
  if (!input || typeof input !== 'object') reject('invalid');
  const { intent, config, account, instrument, ticker, positionMode, slippageBps, orderLinkId, agentId, takerFeeRate } = input;
  if (intent?.action !== 'open' && intent?.action !== 'close') reject('action');
  const { action, symbol, positionIdx } = intent;
  if (typeof symbol !== 'string' || !SYMBOL.test(symbol) || config?.mode !== 'trade' ||
      !['mainnet', 'testnet'].includes(config.environment) || typeof agentId !== 'string' || !agentId ||
      typeof orderLinkId !== 'string' || !LINK_ID.test(orderLinkId) || !Number.isSafeInteger(slippageBps) ||
      slippageBps < 0 || slippageBps >= Number(BPS)) reject('invalid');
  const indices = positionModeIndices(positionMode);
  if (!indices.includes(positionIdx)) reject('mode');
  const { positions, entryOrders } = readAccountScope(account, config, intent, indices);
  const closing = action === 'close';
  let side;
  let qty;
  let entryNotionalUsdt;
  let profitExitQuote;
  if (closing) {
    if (positions.length !== 1 || positions[0].ownerAgentId !== agentId || entryOrders.length > 0) reject('close');
    side = positions[0].side === 'Buy' ? 'Sell' : 'Buy';
    qty = positions[0].size;
  } else {
    side = intent.side;
    if (!matchesPositionSide(positionIdx, side) || intent.reduceOnly === true || intent.profitExit !== undefined) reject('mode');
    if (positions.length > 1 || [...positions, ...entryOrders].some((row) => row.ownerAgentId !== agentId || row.side !== side)) {
      reject('direction');
    }
  }

  const market = readMarket(instrument, ticker, symbol);
  const { bid, ask, minPrice, maxPrice, tick, minQty, maxQty, step, minNotional } = market;
  const bps = BigInt(slippageBps);
  const askCap = ask * (BPS + bps);
  const bidFloor = bid * (BPS - bps);
  const rateStep = tick * BPS;
  let price = (side === 'Buy' ? askCap / rateStep : (bidFloor + rateStep - 1n) / rateStep) * tick;
  if (price < minPrice || price > maxPrice || (side === 'Buy' ? price < ask : price > bid)) reject('price');

  if (closing && intent.profitExit !== undefined) {
    ({ limitPrice: price, profitExitQuote } = planProfitLimit({
      terms: intent.profitExit, position: positions[0], market, side, slipPrice: price, ticker, takerFeeRate,
    }));
  }

  if (!closing) {
    const budget = decimal(intent.notionalUsdt);
    if (budget > decimal(config.limits?.entryNotionalUsdt)) reject('notional', 'entryLimit');
    // For a sell, the floor is not the highest possible fill. Size against the
    // upper currently observed quote envelope instead of borrowing room from it.
    const sizingPrice = side === 'Buy' ? price * BPS : askCap;
    const targetSteps = budget * QUOTE * BPS / (sizingPrice * step);
    const minimumQuotePrice = side === 'Buy' ? ask : price;
    const minimumSteps = max(ceilDiv(minQty, step), ceilDiv(minNotional * QUOTE, minimumQuotePrice * step));
    qty = max(targetSteps, minimumSteps) * step;
    entryNotionalUsdt = formatDecimal(ceilDiv(qty * sizingPrice, QUOTE * BPS));
  }
  if (qty < minQty || qty > maxQty || qty % step !== 0n) reject('quantity');
  const body = { category: 'linear', symbol, side, positionIdx, orderType: 'Limit', timeInForce: 'IOC',
    price: formatDecimal(price), qty: formatDecimal(qty), reduceOnly: closing, orderLinkId };
  return { body, ...(entryNotionalUsdt === undefined ? {} : { entryNotionalUsdt }),
    ...(profitExitQuote === undefined ? {} : { profitExitQuote }) };
}

export function planOrder(input) {
  return planOrderWithRisk(input).body;
}
