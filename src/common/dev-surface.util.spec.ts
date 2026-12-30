import { apiDocsEnabled, localOriginsAllowed, socketCorsOrigin, withoutLocalOrigins } from './dev-surface.util';

const env = (o: Record<string, string>) => o as NodeJS.ProcessEnv;
const ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:5173', 'http://evil.localhost', 'https://solvexo.store'];

describe('developer-only surface', () => {
  it('is off when NODE_ENV is production, staging or not set', () => {
    for (const e of [env({ NODE_ENV: 'production' }), env({ NODE_ENV: 'staging' }), env({})]) {
      expect(apiDocsEnabled(e)).toBe(false);
      expect(localOriginsAllowed(e)).toBe(false);
      expect(withoutLocalOrigins(ORIGINS, e)).toEqual(['https://solvexo.store']);
    }
  });

  it('is on in development and test', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(apiDocsEnabled(env({ NODE_ENV }))).toBe(true);
      expect(withoutLocalOrigins(ORIGINS, env({ NODE_ENV }))).toEqual(ORIGINS);
    }
  });

  it('can be switched back on for a live server, each on its own', () => {
    expect(apiDocsEnabled(env({ NODE_ENV: 'production', API_DOCS_ENABLED: 'true' }))).toBe(true);
    expect(localOriginsAllowed(env({ NODE_ENV: 'production', API_DOCS_ENABLED: 'true' }))).toBe(false);
    expect(localOriginsAllowed(env({ NODE_ENV: 'production', CORS_ALLOW_LOCALHOST: 'true' }))).toBe(true);
  });

  it('decides socket origins at request time', () => {
    const check = socketCorsOrigin(ORIGINS);
    const allowed = (origin?: string) => {
      let result: boolean | undefined;
      check(origin, (_err, ok) => (result = ok));
      return result;
    };
    const before = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(allowed('http://localhost:3000')).toBe(false);
      expect(allowed('https://solvexo.store')).toBe(true);
      expect(allowed('https://evil.test')).toBe(false);
      expect(allowed(undefined)).toBe(false);
      process.env.NODE_ENV = 'development';
      expect(allowed('http://localhost:3000')).toBe(true);
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});
