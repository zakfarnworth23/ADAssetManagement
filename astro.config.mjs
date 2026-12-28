import { defineConfig, passthroughImageService } from 'astro/config';
import vercel from '@astrojs/vercel';

export default defineConfig({
  output: 'server',
  adapter: vercel({ maxDuration: 60 }),
  // The app never resizes pictures, so leave the image library out.
  image: { service: passthroughImageService() },
  devToolbar: { enabled: false },
  // Keep all CSS in files, so the content security policy can forbid inline styles.
  build: { inlineStylesheets: 'never' },
  // src/middleware.ts makes a stricter check, against PUBLIC_URL.
  security: { checkOrigin: false },
});
