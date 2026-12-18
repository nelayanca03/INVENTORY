import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

function resolvePort(): number {
  if (process.env.PORT) {
    const parsed = Number(process.env.PORT);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 3000;
}

const PORT = resolvePort();

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Security headers via Helmet (compatible with Firebase Auth popup, Cloudinary CDN & embedded preview)
  app.use(
    helmet({
      frameguard: false,
      contentSecurityPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    next();
  });

  // Rate limit any /api/* traffic to prevent abuse
  const apiRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Terlalu banyak permintaan. Coba lagi beberapa menit lagi.' },
  });

  app.use('/api', apiRateLimiter, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  // Health check confirming Firebase is the active backend (no local JSON store or legacy auth routes)
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      backend: 'firebase',
      timestamp: new Date().toISOString(),
    });
  });

  // Legacy /api/* routes have been retired in favor of Firebase Auth & Firestore
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: `Endpoint API tidak tersedia (${req.method} ${req.path}). Aplikasi menggunakan backend Firebase secara langsung.`,
    });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/api')) {
      next(err);
      return;
    }
    console.error('[API Error]', req.method, req.originalUrl, err);
    res.status(500).json({
      error: 'Terjadi gangguan pada server saat memproses permintaan.',
    });
  });

  // --- Frontend Serving (Vite dev middleware or static production dist) ---
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndex));

  if (isProduction) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `StokLintas server running on http://0.0.0.0:${PORT} (${isProduction ? 'production' : 'development'}, Firebase backend)`
    );
  });
}

void startServer();
