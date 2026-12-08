import { AsyncLocalStorage } from 'node:async_hooks';
import type { Core } from '@strapi/strapi';
import { PLUGIN_NAME } from '../constants';
import { processUploadFiles, type UploadFile } from './upload-transform-helpers';
import { UploadRejectedError, isUploadRejectedError, toClientSafeMessage } from './upload-rejection';

const LOG_PREFIX = `[${PLUGIN_NAME}]`;

/**
 * Endpoints that take a JSON list of URLs and fetch the files *server-side*.
 *
 * The bytes never cross the request boundary, so the multipart middleware has nothing to look at:
 * core fetches each URL inside the controller and hands the result straight to the upload service.
 * From 5.55.0 the admin media library's "From URL" tab uses this route by default, which made it
 * a way round every check this plugin applies. `stream-from-urls` is the pre-5.48 name of the same
 * thing behind the `unstableMediaLibrary` future flag.
 */
const URL_UPLOAD_ENDPOINT = /(?:^|\/)upload\/(?:actions\/upload-from-urls|unstable\/stream-from-urls)$/;

export function isStrapiUrlUpload(ctx: { request?: { method?: string }; path?: string }) {
  if (ctx.request?.method !== 'POST') return false;
  const p = (ctx.path || '').replace(/\/+$/, '');
  return URL_UPLOAD_ENDPOINT.test(p);
}

/**
 * Marks the async context of a URL-upload request.
 *
 * The upload service is shared by every caller — host seed scripts and other plugins included — so
 * it is only intercepted while this scope is active. Applying the policy to all programmatic
 * uploads would be a much larger behaviour change than closing the admin bypass, and multipart
 * uploads have already been through the middleware by the time they reach the service.
 */
export const urlUploadScope = new AsyncLocalStorage<true>();

type UploadArgs = { data?: Record<string, unknown>; files?: unknown };
type UploadFn = (args: UploadArgs, opts?: unknown) => Promise<unknown>;
type FetchedFile = UploadFile & { detectedMimeType?: string };

/**
 * Run the plugin's per-file pipeline over files core fetched from URLs, then let core store them.
 *
 * Errors are re-raised rather than answered: the controller streams each URL's outcome as a
 * server-sent event and reports `error.message` per file, so a refusal shows up against the right
 * URL while the others in the batch carry on.
 */
export async function guardFetchedFiles(strapi: Core.Strapi, args: UploadArgs) {
  const files = (Array.isArray(args.files) ? args.files : [args.files]).filter(Boolean) as FetchedFile[];
  if (files.length === 0) return;

  // The same shape the middleware sees, so fileInfo `name` follows a `.jpg` → `.webp` rename.
  const pseudoCtx = { request: { body: args.data ?? {}, files: { files: args.files } } };
  const declared = files.map((f) => f.mimetype);

  try {
    await processUploadFiles(pseudoCtx, strapi);
  } catch (error) {
    if (isUploadRejectedError(error)) {
      throw new UploadRejectedError(toClientSafeMessage(error.message));
    }
    // Already logged with its stack by processUploadFiles; keep temp paths out of the client event.
    throw new Error('Upload processing failed.');
  }

  // Core sniffed the bytes *before* this ran and prefers that result over `mimetype`. Once a JPEG
  // has become a WebP the earlier answer is stale, and storing it would label WebP bytes as JPEG.
  files.forEach((file, i) => {
    if (file.mimetype !== declared[i] && file.detectedMimeType !== undefined) {
      file.detectedMimeType = file.mimetype;
    }
  });
}

/**
 * Wrap `plugin::upload.upload` so URL-fetched files go through the same checks as multipart ones.
 * Returns false when the service shape is not what this plugin expects, so bootstrap can say so.
 */
export function installUrlUploadGuard(strapi: Core.Strapi): boolean {
  const service = strapi.plugin('upload')?.service('upload') as { upload?: UploadFn } | undefined;
  if (!service || typeof service.upload !== 'function') return false;

  const original = service.upload;
  service.upload = async function guardedUpload(this: unknown, args: UploadArgs, opts?: unknown) {
    if (urlUploadScope.getStore()) {
      await guardFetchedFiles(strapi, args ?? {});
    }
    return original.call(this, args, opts);
  };
  strapi.log.debug(`${LOG_PREFIX} URL upload guard installed on plugin::upload.upload`);
  return true;
}
