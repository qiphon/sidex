'use strict';

// The process handle/PID probe can remain valid after Windows terminates
// the supervisor. A bounded IPC heartbeat provides independent liveness.
function createSupervisorWatch({ now = () => performance.now(), timeout = 3000, startupGrace = 10000 } = {}) {
  let deadline = now() + startupGrace;
  return {
    heartbeat() { deadline = now() + timeout; },
    expired() { return now() >= deadline; },
  };
}

module.exports = { createSupervisorWatch };
