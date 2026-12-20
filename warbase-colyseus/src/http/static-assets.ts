import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import express, { type Application } from 'express';
import { assetCacheControl } from '../static-cache.js';

/** Mount precompressed (.br / .gz) candidate static hosting when STATIC_DIR is configured. */
export function mountStaticCandidateAssets(app: Application, staticDirectory: string): void {
  if (!staticDirectory || !existsSync(staticDirectory)) return;

  const root = resolve(staticDirectory);
  const manifestFile = resolve(root, 'candidate-manifest.json');
  let manifestFiles = new Set<string>();
  let noCacheFiles = new Set<string>();

  try {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
      files?: Record<string, unknown>;
      cachePolicy?: { noCacheAssets?: unknown };
    };
    manifestFiles = new Set(Object.keys(manifest.files ?? {}));
    noCacheFiles = new Set(
      Array.isArray(manifest.cachePolicy?.noCacheAssets)
        ? manifest.cachePolicy!.noCacheAssets.filter((name): name is string => typeof name === 'string')
        : [],
    );
  } catch {
    /* Source/dev static folders may not ship a candidate manifest. */
  }

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let requestPath: string;
    try {
      requestPath = decodeURIComponent(new URL(req.originalUrl, 'http://localhost').pathname);
    } catch {
      return res.sendStatus(400);
    }
    const relative = requestPath.replace(/^\/+/, '');
    if (!relative || relative === 'candidate-manifest.json' || relative.includes('..') || relative.includes('\\')) {
      return next();
    }
    const identityFile = resolve(root, relative);
    if (!identityFile.startsWith(`${root}/`) || !existsSync(identityFile) || !manifestFiles.has(relative)) {
      return next();
    }

    const encoding = req.header('accept-encoding') ?? '';
    const sidecar =
      encoding.includes('br') && existsSync(`${identityFile}.br`)
        ? { path: `${identityFile}.br`, value: 'br' }
        : encoding.includes('gzip') && existsSync(`${identityFile}.gz`)
          ? { path: `${identityFile}.gz`, value: 'gzip' }
          : undefined;

    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cache-Control', assetCacheControl(relative, manifestFiles, noCacheFiles)!);
    if (!sidecar) return next();

    res.type(extname(relative));
    res.setHeader('Content-Encoding', sidecar.value);
    return res.sendFile(sidecar.path);
  });

  app.use(
    express.static(root, {
      index: ['index.html'],
      setHeaders(res, filePath) {
        const relative = filePath.startsWith(`${root}/`) ? filePath.slice(root.length + 1).replaceAll('\\', '/') : '';
        if (filePath.endsWith('.wasm')) res.type('application/wasm');
        if (filePath.endsWith('.dlink')) res.type('application/octet-stream');
        const cacheControl = assetCacheControl(relative, manifestFiles, noCacheFiles);
        if (cacheControl) res.setHeader('Cache-Control', cacheControl);
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      },
    }),
  );

  app.get('/', (_req, res) => res.sendFile(resolve(root, 'index.html')));
}
