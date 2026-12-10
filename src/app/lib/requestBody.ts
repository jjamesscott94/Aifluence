export const MAX_BODY_BYTES = 100_000;

interface BodyError {
  ok: false;
  status: 400 | 413;
  message: string;
}

type TextResult = { ok: true; text: string } | BodyError;
type JsonResult = { ok: true; body: any } | BodyError;

const PAYLOAD_TOO_LARGE: BodyError = { ok: false, status: 413, message: 'Payload too large' };
const INVALID_JSON: BodyError = { ok: false, status: 400, message: 'Invalid JSON body' };

/**
 * Reads the request body as text without ever holding more than `maxBytes`.
 * A declared Content-Length over the cap is refused before any byte is read;
 * otherwise the stream is read until it ends or passes the smaller of the cap
 * and the declared length.
 */
export async function readBodyText(req: Request, maxBytes = MAX_BODY_BYTES): Promise<TextResult> {
  const declared = req.headers.get('content-length');
  let limit = maxBytes;

  if (declared !== null) {
    const declaredBytes = Number(declared);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0 || declaredBytes > maxBytes) {
      return PAYLOAD_TOO_LARGE;
    }
    limit = declaredBytes;
  }

  if (!req.body) return { ok: true, text: '' };

  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      return PAYLOAD_TOO_LARGE;
    }
    text += decoder.decode(value, { stream: true });
  }

  return { ok: true, text: text + decoder.decode() };
}

export async function readJsonBody(req: Request, maxBytes = MAX_BODY_BYTES): Promise<JsonResult> {
  const result = await readBodyText(req, maxBytes);
  if (!result.ok) return result;

  try {
    return { ok: true, body: JSON.parse(result.text) };
  } catch {
    return INVALID_JSON;
  }
}
