import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register('./resolve-app-imports.mjs', {
  parentURL: import.meta.url,
});
