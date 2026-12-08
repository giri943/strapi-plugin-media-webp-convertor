import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/middlewares/file-type-policy';
import { getSharp } from '../src/host-sharp';
import {
  installUrlUploadGuard,
  isStrapiUrlUpload,
  urlUploadScope,
} from '../src/middlewares/url-upload-guard';
import * as fx from './fixtures';

/**
 * From 5.55.0 the admin's "From URL" tab posts a JSON list of URLs and core fetches them itself,
 * so no multipart body ever reaches the middleware. These cover the service-level guard that
 * closes that route, and check that it stays out of the way of every other caller.
 */

const files = fx.createFileFactory();
afterAll(() => files.cleanup());

const SETTINGS = {
  webpConversionEnabled: true,
  webpQuality: 82,
  pdfValidationEnabled: true,
  maxSvgSizeMb: 5,
  blockPdfActiveContent: true,
  fileTypePolicyEnabled: true,
  allowedFileExtensions: [...DEFAULT_ALLOWED_EXTENSIONS],
  blockMultipleExtensions: true,
  randomizeStoredFilenames: false,
};

function fakeStrapi() {
  const coreUpload = vi.fn(async (args: { files: unknown }) => args.files);
  const uploadService: { upload: (args: unknown, opts?: unknown) => Promise<unknown> } = { upload: coreUpload };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const strapi = {
    log,
    plugin: (name: string) => ({
      service: (svc: string) => {
        if (name === 'upload' && svc === 'upload') return uploadService;
        return { get: async () => SETTINGS };
      },
    }),
  } as any;
  return { strapi, uploadService, coreUpload };
}

const realPng = () =>
  getSharp()({ create: { width: 4, height: 4, channels: 3, background: '#c00' } }).png().toBuffer();

describe('isStrapiUrlUpload', () => {
  it.each([
    ['/upload/actions/upload-from-urls', 'admin "From URL", 5.52.1+ (default UI from 5.55.0)'],
    ['/upload/unstable/stream-from-urls', 'future media library, up to 5.47.0'],
    ['/cms/upload/actions/upload-from-urls', 'mounted under a base path'],
    ['/upload/actions/upload-from-urls/', 'trailing slash'],
  ])('matches %s (%s)', (path) => {
    expect(isStrapiUrlUpload({ request: { method: 'POST' }, path })).toBe(true);
  });

  it.each([
    ['/upload', 'multipart, handled by the middleware'],
    ['/upload/files', 'multipart, handled by the middleware'],
    ['/upload/actions/bulk-delete', 'JSON, stores nothing'],
    ['/upload/actions/upload-from-urls-extra', 'not the route'],
  ])('ignores %s (%s)', (path) => {
    expect(isStrapiUrlUpload({ request: { method: 'POST' }, path })).toBe(false);
  });

  it('ignores anything that is not a POST', () => {
    expect(isStrapiUrlUpload({ request: { method: 'GET' }, path: '/upload/actions/upload-from-urls' })).toBe(false);
  });
});

describe('URL upload guard', () => {
  it('refuses a scripted SVG fetched from a URL before core stores it', async () => {
    const { strapi, uploadService, coreUpload } = fakeStrapi();
    expect(installUrlUploadGuard(strapi)).toBe(true);
    const file = files.make('logo.svg', 'image/svg+xml', fx.svg.script);

    await expect(
      urlUploadScope.run(true, () => uploadService.upload({ data: { fileInfo: { name: 'logo.svg' } }, files: [file] }))
    ).rejects.toMatchObject({ name: 'UploadRejectedError' });
    expect(coreUpload).not.toHaveBeenCalled();
  });

  it('refuses an executable fetched under an image name', async () => {
    const { strapi, uploadService, coreUpload } = fakeStrapi();
    installUrlUploadGuard(strapi);
    const file = files.make('photo.png', 'image/png', fx.WINDOWS_EXE);

    await expect(
      urlUploadScope.run(true, () => uploadService.upload({ data: { fileInfo: { name: 'photo.png' } }, files: [file] }))
    ).rejects.toMatchObject({ name: 'UploadRejectedError' });
    expect(coreUpload).not.toHaveBeenCalled();
  });

  it('converts a fetched PNG to WebP and keeps name, mime and detected type in step', async () => {
    const { strapi, uploadService, coreUpload } = fakeStrapi();
    installUrlUploadGuard(strapi);
    const file = Object.assign(files.make('photo.png', 'image/png', await realPng()), {
      // What core's own validation recorded from the bytes before the guard ran.
      detectedMimeType: 'image/png',
    });
    const data = { fileInfo: { name: 'photo.png', folder: null } };

    await urlUploadScope.run(true, () => uploadService.upload({ data, files: [file] }));

    expect(coreUpload).toHaveBeenCalledOnce();
    expect(file.originalFilename).toBe('photo.webp');
    expect(file.mimetype).toBe('image/webp');
    expect(file.detectedMimeType).toBe('image/webp');
    expect(data.fileInfo.name).toBe('photo.webp');
    expect(readFileSync(file.filepath).subarray(8, 12).toString()).toBe('WEBP');
  });

  it('lets a clean PDF through untouched', async () => {
    const { strapi, uploadService, coreUpload } = fakeStrapi();
    installUrlUploadGuard(strapi);
    const file = files.make('report.pdf', 'application/pdf', fx.PDF_CLEAN);

    await urlUploadScope.run(true, () => uploadService.upload({ data: { fileInfo: { name: 'report.pdf' } }, files: [file] }));
    expect(coreUpload).toHaveBeenCalledOnce();
  });

  it('does not touch uploads made outside a URL-upload request', async () => {
    const { strapi, uploadService, coreUpload } = fakeStrapi();
    installUrlUploadGuard(strapi);
    // A host seed script calling the service directly: not this plugin's business to rewrite.
    const file = files.make('logo.svg', 'image/svg+xml', fx.svg.script);

    await uploadService.upload({ data: { fileInfo: {} }, files: [file] });
    expect(coreUpload).toHaveBeenCalledOnce();
    expect(file.originalFilename).toBe('logo.svg');
  });

  it('reports false when the upload service is not the expected shape', () => {
    const strapi = { log: { debug: vi.fn() }, plugin: () => ({ service: () => undefined }) } as any;
    expect(installUrlUploadGuard(strapi)).toBe(false);
  });
});
