// CAL-7 fixture build: copy src/ to dist/. No dependencies. The failed-build scenario (R→X2)
// replaces this file with fixtures/build-fail/build.mjs, which exits 1.
import { cpSync, rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
cpSync('src', 'dist', { recursive: true });
console.log('CAL-7 build: copied src/ to dist/');
