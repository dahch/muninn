export function createStore() {
  return {
    expenses: [],
    refunds: [],
    counters: { expense: 0, refund: 0 },
  };
}

export function nextId(store, kind, prefix) {
  store.counters[kind] = (store.counters[kind] ?? 0) + 1;
  return `${prefix}_${store.counters[kind]}`;
}
