/**
 * `drive` — the observe → decide → act loop.
 *
 * The loop lives in the agent package; this adapter keeps the app's two-argument
 * `driveTask(primitives, opts)` and supplies the app's guarded decision client.
 */
import type { Primitives } from '../primitives/primitives.js';
import { driveTask as runDrive } from '../../../packages/agent/src/drive/driver.ts';
import { decideGuarded } from '../decide/decision-guard.js';
import type { DriveOptions, DriveResult } from '../../../packages/agent/src/drive/driver.ts';

export type {
  DriveDecide,
  DriveDecisionRequest,
  DriveOptions,
  DriveResult,
  DriveStatus,
  DriveStep,
} from '../../../packages/agent/src/drive/driver.ts';

/** When to use: the drive route — run the loop with the app's decision guard. */
export function driveTask(primitives: Primitives, opts: DriveOptions): Promise<DriveResult> {
  return runDrive(primitives, opts, (request) => decideGuarded(request));
}
