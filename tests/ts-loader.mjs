// Resolve extensionless TypeScript imports the Next.js app uses, and load
// those files as ESM so the route can run under node:test.
export async function resolve(specifier, context, nextResolve) {
  const isRelative =
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:");

  if (!isRelative) {
    try {
      return await nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.endsWith(".js")) {
        try {
          return await nextResolve(`${specifier}.js`, context);
        } catch {
          throw error;
        }
      }
      throw error;
    }
  }

  try {
    return tagAppModule(await nextResolve(specifier, context));
  } catch (error) {
    for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
      try {
        return tagAppModule(await nextResolve(specifier + ext, context));
      } catch {
        // try the next extension
      }
    }
    throw error;
  }
}

function tagAppModule(resolved) {
  if (resolved.url.includes("/src/app/") && resolved.url.endsWith(".js")) {
    return { ...resolved, format: "module" };
  }
  return resolved;
}
