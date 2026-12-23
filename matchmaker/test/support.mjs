import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// The package's ES module build imports a file that isn't in it; CommonJS works.
export const sodium = createRequire(import.meta.url)('libsodium-wrappers-sumo');
await sodium.ready;

export const VECTORS = new URL('../../server/tests/data/join_vectors.json', import.meta.url);

// The shipped file itself. Its package isn't "type": "module", so it is loaded
// from a copy named .mts, whose types Node strips.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'join-code-'));
const copy = path.join(tmp, 'joinCode.mts');
fs.copyFileSync(new URL('../../client/app/utils/joinCode.ts', import.meta.url), copy);
export const joinCode = await import(pathToFileURL(copy));
fs.rmSync(tmp, { recursive: true });
