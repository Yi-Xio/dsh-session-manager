/**
 * Small runtime helpers for the session host operations.
 *
 * DSH 0.3.0-rc.3 is the only supported host (`engines.dsh` is exact). Session
 * move/delete still relies on a few package-private runtime fields documented
 * in the design notes; this module is the only place that adapts the narrow
 * Host context to those services.
 */

/** Resolve one service from the plugin's narrow context. */
export function getService(ctx, name) {
  try {
    return ctx?.get?.(name);
  } catch {
    return undefined;
  }
}

/** Read a session header from either a persistence snapshot or its raw header. */
export function normalizeSessionHeader(value) {
  if (value === undefined || value === null) return undefined;
  const header = value.header && typeof value.header === "object" ? value.header : value;
  return header && typeof header.id === "string" ? header : undefined;
}
