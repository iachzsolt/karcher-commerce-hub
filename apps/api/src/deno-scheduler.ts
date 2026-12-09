/**
 * Decides whether the data connection schedule crons should fall back to the
 * static daily scheduler.
 *
 * Returns true only when the env value is explicitly "false" after trimming
 * and lowercasing. Every other value -- including undefined, an empty string,
 * "true", or garbage -- keeps the database-backed registration path.
 */
export function shouldUseFallbackDailyScheduler(
  envValue: string | undefined,
): boolean {
  return envValue?.trim().toLowerCase() === 'false'
}
