import { InputError } from './input.js';

// Named single-slot locks for expensive work; a held lock rejects new work with 409 instead of queueing it.
export function createLocks() {
  const held = new Set();
  return {
    held: name => held.has(name),
    any: () => held.size > 0,
    async run(name, busyMessage, task) {
      if (held.has(name)) throw new InputError(busyMessage, 409);
      held.add(name);
      try { return await task(); } finally { held.delete(name); }
    },
  };
}

// Runs tasks for the same key one after another; a failed task is reported to onError and never blocks later ones.
export function createKeyedQueue() {
  const tails = new Map();
  return {
    has: key => tails.has(key),
    enqueue(key, task, { onError = () => {}, onSettled = () => {} } = {}) {
      const run = (tails.get(key) || Promise.resolve()).then(task);
      const settled = run.then(() => undefined, onError);
      tails.set(key, settled);
      settled.then(() => {
        if (tails.get(key) === settled) tails.delete(key);
        onSettled();
      });
      return run;
    },
  };
}
