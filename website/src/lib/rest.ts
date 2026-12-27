import "server-only";

/**
 * Legacy compatibility shim: database access now lives in `@/lib/db`.
 * Kept so any remaining `isConfigured` import continues to work cleanly.
 */
export { isConfigured } from "@/lib/db";
