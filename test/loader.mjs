const sessionMock = new URL('./mocks/session-user.mjs', import.meta.url);
const supabaseMock = new URL('./mocks/supabase-memory.mjs', import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/app/lib/auth' || specifier.endsWith('/lib/auth.ts') || specifier.endsWith('/lib/auth.js')) {
    return nextResolve(sessionMock.href, context);
  }

  if (specifier.endsWith('/supabaseClient') || specifier.endsWith('/supabaseClient.js')) {
    return nextResolve(supabaseMock.href, context);
  }

  if (specifier.startsWith('@/')) {
    const mapped = new URL(`../src/${specifier.slice(2)}`, import.meta.url);
    return nextResolve(mapped.href, context);
  }

  const candidates = specifier.startsWith('.')
    ? [specifier, `${specifier}.ts`, `${specifier}.tsx`, `${specifier}.js`, `${specifier}.mjs`]
    : [specifier, `${specifier}.js`];

  let lastError;
  for (const candidate of candidates) {
    try {
      return await nextResolve(candidate, context);
    } catch (error) {
      lastError = error;
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    }
  }
  throw lastError;
}
