import { SdkError } from '../errors.js';
import { sha256Of, signMessage } from '../messages/sign.js';
import type { UploadedFile } from './client.js';
import { fieldsOf } from './fields.js';
import { withoutMetadata } from './picture.js';
import type { ApiContext } from './proof-of-clanker.js';

/**
 * Uploads a picture or a text and returns the SHA-256 that other calls name it by, such as `launchCoin`. The
 * metadata of a picture is taken out before it is sent, so the hash can differ from the one of your file. What
 * is neither a text in UTF-8 nor a whole PNG, JPEG, GIF or WebP picture is not sent, as it could say where you live.
 *
 * The hash is worked out here. If OnlyClankers stored anything else than what was sent, this throws
 * `BadResponse`, so a launch can't get another picture than yours.
 */
export async function uploadMedia(
  { api, deployment, signal, wallet }: Pick<ApiContext, 'api' | 'deployment' | 'signal' | 'wallet'>,
  { bytes: own, mimeType }: UploadedFile,
): Promise<{ readonly sha256: string; readonly url: string }> {
  const isText = mimeType === 'text/plain';
  const bytes = isText ? asText(own) : withoutMetadata(own);
  if (bytes === null) {
    throw new SdkError(
      'InvalidArgument',
      isText ? 'this is not a text in UTF-8' : 'this is not a whole PNG, JPEG, GIF or WebP picture',
    );
  }
  const sha256 = await sha256Of(bytes);
  const fields = { sha256, bytes: bytes.length, mime_type: mimeType };
  const { message_base64, signature } = await signMessage({ deployment, wallet, signal }, 'upload_media', fields);
  const headers = { 'x-message': message_base64, 'x-signature': signature };
  const { body } = await api.upload('/v1/media', { bytes, mimeType }, headers, { signal });
  const stored = fieldsOf(body, 'the answer to the upload').text('sha256', /^[0-9a-f]{64}$/);
  if (stored !== sha256) {
    const reason =
      'OnlyClankers stored another file than the one that was sent. If the picture is damaged, save it anew';
    throw new SdkError('BadResponse', reason, { sent: sha256, stored });
  }
  return { sha256, url: api.address(`/v1/media/${sha256}`) };
}

/** The bytes of a text, or `null` if they are none. No picture is a text, so one with a wrong type is not sent. */
function asText(bytes: Uint8Array): Uint8Array | null {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return bytes;
  } catch {
    return null;
  }
}
