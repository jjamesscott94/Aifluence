export async function getSessionUser() {
  return globalThis.__apiKeyTestSessionUser ?? null;
}
