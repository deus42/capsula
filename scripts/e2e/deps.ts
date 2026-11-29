// Dev-only dependencies of the E2E agent, resolved from app/node_modules (scripts/ has no node_modules of its own).
// playwright-core is a devDependency: `npm prune --omit=dev` in the Dockerfile keeps it out of the production image.
import { createRequire } from 'node:module';
import type SharpFn from '../../app/node_modules/sharp/dist/index.d.mts';
import type * as Playwright from '../../app/node_modules/playwright-core/index.js';

const require = createRequire(new URL('../../app/package.json', import.meta.url));

export const sharp = require('sharp') as typeof SharpFn;
export const loadPlaywright = (): typeof Playwright => require('playwright-core') as typeof Playwright;
export type { Browser, BrowserContext, Page, ConsoleMessage, Response as PwResponse } from '../../app/node_modules/playwright-core/index.js';
