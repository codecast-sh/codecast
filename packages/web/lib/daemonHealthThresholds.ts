/** Pure daemon overload thresholds shared by hooks/useDaemonHealth.ts and
 *  hook-free / mobile-shared helpers such as lib/machineWait.ts. */

/** Blocked event-loop ms in the trailing minute before a machine reads as under load. */
export const OVERLOADED_FREEZE_MS = 30 * 1000;

/** Blocked event-loop ms in the trailing hour before a machine reads as overloaded
 *  (mirrors LOOP_FREEZE_ALERT_MS in convex/daemonLogs.ts). */
export const OVERLOADED_HOUR_MS = 120 * 1000;
