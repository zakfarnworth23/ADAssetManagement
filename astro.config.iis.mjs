// The build for your own server: IIS, or any other HTTPS proxy in front of Node.
import node from '@astrojs/node';
import vercel from './astro.config.mjs';

export default {
  ...vercel,
  outDir: './dist-iis',
  adapter: node({ mode: 'standalone', bodySizeLimit: 10 * 1024 * 1024 }),
};
