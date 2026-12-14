/* eslint-disable prettier/prettier */
import type { DemoStoreDefinition } from './demo-store.types';
import { skinClinic } from './content/skin-clinic';
import { dentalClinic } from './content/dental-clinic';
import { gym } from './content/gym';
import { salon } from './content/salon';

/** Every demo store an admin can create, by kind. Add a definition in `content/` and list it here. */
export const DEMO_STORES: Record<string, DemoStoreDefinition> = {
  'skin-clinic': skinClinic,
  'dental-clinic': dentalClinic,
  gym,
  salon,
};

/**
 * Where the demo photos are served from: the web app's public folder (`/demo/<kind>/<file>`). Section validators
 * only accept https addresses, so a plain-http dev FRONTEND_URL falls back to the live site.
 */
export function demoAssetsBaseUrl(): string {
  const explicit = (process.env.DEMO_ASSETS_BASE_URL || '').replace(/\/+$/, '');
  if (explicit.startsWith('https://')) return explicit;
  const frontend = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  return frontend.startsWith('https://') ? frontend : 'https://www.solvexo.store';
}
