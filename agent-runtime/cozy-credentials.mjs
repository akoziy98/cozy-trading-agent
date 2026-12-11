export const isCozyProfileToken = (token) => typeof token === 'string' && /^cozy_agent_[A-Za-z0-9_-]{43}$/.test(token);
export const isCozyScopedToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
export const isCozyObservationToken = (token) => isCozyScopedToken(token) || isCozyProfileToken(token);

export function readCozyOrigin(value) {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash) throw new Error('Invalid Cozy origin');
  return url.origin;
}
