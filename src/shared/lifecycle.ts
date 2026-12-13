/**
 * Process lifecycle flags shared by bootstrap and readiness.
 *
 * Readiness must be false before startup completes (database not yet
 * connected, scheduler not yet started, listener not yet accepting) and
 * must turn false the moment shutdown begins — before any resource is
 * closed — so probes stop routing work to a draining instance. Liveness
 * deliberately ignores both flags: the process is alive either way.
 */
let shuttingDown = false;
let startupComplete = false;

export const isShuttingDown = (): boolean => shuttingDown;

export const beginShutdown = (): void => {
    shuttingDown = true;
};

export const isStartupComplete = (): boolean => startupComplete;

export const markStartupComplete = (): void => {
    startupComplete = true;
};
