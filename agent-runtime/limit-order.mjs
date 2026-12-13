export const restingTimeInForce = Object.freeze(['PostOnly', 'GTC']);
export const limitDecimalPattern = /^\d{1,24}(?:\.\d{1,18})?$/u;

const positiveDecimal = (value) => typeof value === 'string' && limitDecimalPattern.test(value) && /[1-9]/u.test(value);

export function readLimitOrder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !['price', 'quantity', 'timeInForce'].includes(key))) return;
  const { price, quantity, timeInForce } = value;
  if (!positiveDecimal(price) || !restingTimeInForce.includes(timeInForce) ||
      (quantity !== undefined && !positiveDecimal(quantity))) return;
  return { price, ...(quantity !== undefined && { quantity }), timeInForce };
}

export function allowsRestingLimits(config) {
  return Array.isArray(config?.customParameters) && config.customParameters.some((parameter) =>
    parameter?.name === 'AllowRestingLimits' && parameter.value === 1);
}
