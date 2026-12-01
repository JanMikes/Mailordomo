import { EventEmitter } from 'node:events';

/** Fires 'change' whenever a mail or the queue state changes; the UI listens via SSE. */
export const changes = new EventEmitter();
changes.setMaxListeners(100);

let pending: NodeJS.Timeout | undefined;

/** Coalesces bursts (e.g. a batch of 50 new drafts) into a single push. */
export function emitChange() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = undefined;
    changes.emit('change');
  }, 100);
}
