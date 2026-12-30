/**
 * Things that exist for developers only: the interactive API docs and browser origins on this machine.
 * Both are OFF unless `NODE_ENV` is development or test, so a server with no `NODE_ENV` is treated as live.
 * A live server can switch one back on with `API_DOCS_ENABLED=true` / `CORS_ALLOW_LOCALHOST=true`.
 */
const isDevEnv = (env: NodeJS.ProcessEnv) => env.NODE_ENV === 'development' || env.NODE_ENV === 'test';

export const apiDocsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => isDevEnv(env) || env.API_DOCS_ENABLED === 'true';

export const localOriginsAllowed = (env: NodeJS.ProcessEnv = process.env): boolean => isDevEnv(env) || env.CORS_ALLOW_LOCALHOST === 'true';

export const isLocalOriginHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost');

const isLocalOrigin = (origin: string): boolean => {
  try {
    return isLocalOriginHost(new URL(origin).hostname);
  } catch {
    return false;
  }
};

export const withoutLocalOrigins = (origins: string[], env: NodeJS.ProcessEnv = process.env): string[] =>
  localOriginsAllowed(env) ? origins : origins.filter((o) => !isLocalOrigin(o));

/** socket.io CORS check, decided per request (gateway decorators are evaluated before `.env` is loaded). */
export const socketCorsOrigin =
  (origins: string[]) =>
  (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void): void =>
    callback(null, !!origin && withoutLocalOrigins(origins).includes(origin));
