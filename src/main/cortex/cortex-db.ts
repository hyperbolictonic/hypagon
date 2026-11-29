/**
 * Cortex adapter.
 *
 * The stores live in `@hyperbolictonic/hypagon-memory`; this adapter keeps the app's data directory
 * and the app-wide singleton.
 */
import { dataPath } from '../data-paths.js';
import { CortexDB as PortableCortexDB } from '../../../packages/memory/src/cortex/cortex-db.ts';

export type {
  BookmarkItem,
  BookmarkRow,
  HistoryItem,
  PageHistoryRow,
  RecallResult,
  ScriptItem,
  ScriptRow,
  UrlSuggestion,
} from '../../../packages/memory/src/cortex/types.ts';

/** When to use: the bookmarks, scripts and history stores over the app's Cortex directory. */
export class CortexDB extends PortableCortexDB {
  constructor(customStorageDir?: string) {
    super(customStorageDir || dataPath('cortex'));
  }
}

// Global singleton instance for the main chassis process
/** When to use: the app-wide Cortex handle the memory tools and services share. */
export const cortex = new CortexDB();
