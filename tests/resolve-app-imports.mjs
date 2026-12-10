import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSIONS = ['.js', '.ts', '.mjs', '.cjs', '.tsx', '.json'];

/**
 * Next compiles these route modules and resolves extensionless imports.
 * Node's native loader does not. This hook only completes that resolution
 * so the tests execute the route source; it does not replace handler logic.
 */
/**
 * Node loads the auth route's CJS dependencies with an extra default wrapper.
 * Next's compiler unwraps that. Undo only that wrapper so the real NextAuth
 * handler runs; the route body is otherwise unchanged.
 */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (typeof url !== 'string' || !url.includes('/src/app/api/auth/') || !url.endsWith('route.ts')) {
    return loaded;
  }
  const source = loaded.source.toString().replace(
    'import GoogleProvider from "next-auth/providers/google";',
    'import GoogleProviderModule from "next-auth/providers/google";\nconst GoogleProvider = typeof GoogleProviderModule === "function" ? GoogleProviderModule : GoogleProviderModule.default;',
  ).replace(
    'import NextAuth from "next-auth";',
    'import NextAuthModule from "next-auth";\nconst NextAuth = typeof NextAuthModule === "function" ? NextAuthModule : NextAuthModule.default;',
  );
  return { ...loaded, source };
}

export async function resolve(specifier, context, nextResolve) {
  if (isBuiltin(specifier) || specifier.startsWith('node:')) {
    return nextResolve(specifier, context);
  }

  if (specifier.startsWith('@/')) {
    if (process.env.MOCK_SESSION_USER === '1' && specifier === '@/app/lib/auth') {
      return nextResolve(pathToFileURL(path.join(ROOT, 'tests/fixtures/session-user.js')).href, context);
    }
    const mapped = path.join(ROOT, 'src', specifier.slice(2));
    return resolveExistingFile(mapped, context, nextResolve);
  }

  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;

    if (specifier.startsWith('.') || specifier.startsWith('file:')) {
      const parentDir = context.parentURL
        ? path.dirname(fileURLToPath(context.parentURL))
        : ROOT;
      const abs = specifier.startsWith('file:')
        ? fileURLToPath(specifier)
        : path.resolve(parentDir, specifier);
      return resolveExistingFile(abs, context, nextResolve, error);
    }

    if (!path.extname(specifier)) {
      try {
        return await nextResolve(`${specifier}.js`, context);
      } catch {
        throw error;
      }
    }

    throw error;
  }
}

async function resolveExistingFile(abs, context, nextResolve, originalError) {
  const candidates = [abs];
  for (const ext of EXTENSIONS) candidates.push(abs + ext);
  for (const ext of EXTENSIONS) candidates.push(path.join(abs, `index${ext}`));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return nextResolve(pathToFileURL(candidate).href, context);
    }
  }

  if (originalError) throw originalError;
  return nextResolve(pathToFileURL(abs).href, context);
}
