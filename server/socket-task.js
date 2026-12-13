'use strict';

function guardedSocketTask(ws, label, handler) {
  return (...args) => {
    Promise.resolve().then(() => handler(...args)).catch(error => {
      console.error(`${label}:`, error.message);
      try { ws.close(1011, 'Temporary server error'); } catch (_) {}
    });
  };
}

// WebSocket frames arrive in order, but async authorization/routing checks
// do not finish in order. Preserve that order for encrypted call sequences.
// Bound pending work so a client cannot create an unbounded promise queue.
function serializedSocketTask(ws, label, handler, maxPending = 128) {
  let tail = Promise.resolve(), pending = 0, stopped = false;
  return (...args) => {
    if (stopped) return;
    if (pending >= maxPending) {
      stopped = true;
      try { ws.close(1008, 'Too many pending signals'); } catch (_) {}
      return;
    }
    pending++;
    tail = tail.then(async () => {
      if (stopped || (ws.readyState !== undefined && ws.readyState !== ws.OPEN)) return;
      await handler(...args);
    }).catch(error => {
      stopped = true;
      console.error(`${label}:`, error.message);
      try { ws.close(1011, 'Temporary server error'); } catch (_) {}
    }).finally(() => { pending--; });
    return tail;
  };
}

module.exports = { guardedSocketTask, serializedSocketTask };
