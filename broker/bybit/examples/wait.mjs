// Startup reference only. This strategy never proposes an order.
export function createAdapter() {
  return {
    async decide() {
      return { action: 'wait', reason: 'Connection check only' };
    },
  };
}
