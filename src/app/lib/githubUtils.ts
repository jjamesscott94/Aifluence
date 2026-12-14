interface RepoInfo {
  readmeContent: string;
  stars: number;
  latestVersion: string;
  websiteUrl: string | null;
  licenseType: string | null;
}

// Each model token covers at least one UTF-8 byte, so this also bounds prompt tokens.
export const MAX_README_BYTES = 4000;

export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

async function readTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return truncateUtf8(await response.text(), maxBytes);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (received < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, maxBytes - received);
    chunks.push(chunk);
    received += chunk.length;
  }
  await reader.cancel().catch(() => {});

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes, { stream: true });
}

export async function getRepoInfo(githubUrl: string): Promise<RepoInfo> {
  const [owner, repo] = githubUrl.split('/').slice(3, 5);
  const apiBaseUrl = `https://api.github.com/repos/${owner}/${repo}`;

  const [readmeResponse, repoInfoResponse, releasesResponse] = await Promise.all([
    fetch(`${apiBaseUrl}/readme`, {
      headers: { 'Accept': 'application/vnd.github.v3.raw' },
    }),
    fetch(apiBaseUrl),
    fetch(`${apiBaseUrl}/releases/latest`),
  ]);

  if (!readmeResponse.ok || !repoInfoResponse.ok) {
    throw new Error(`Failed to fetch repository information: ${readmeResponse.statusText || repoInfoResponse.statusText}`);
  }

  const [readmeContent, repoInfo, latestRelease] = await Promise.all([
    readTextCapped(readmeResponse, MAX_README_BYTES),
    repoInfoResponse.json(),
    releasesResponse.ok ? releasesResponse.json() : null,
  ]);

  return {
    readmeContent,
    stars: repoInfo.stargazers_count,
    latestVersion: latestRelease ? latestRelease.tag_name : 'No releases found',
    websiteUrl: repoInfo.homepage || null,
    licenseType: repoInfo.license ? repoInfo.license.spdx_id : null,
  };
}