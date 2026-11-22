import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { cloudflare } from '@cloudflare/vite-plugin'

// https://vite.dev/config/
export default defineConfig({
  build: {
    sourcemap: true,  // see error causes in console
  },
  plugins: [vue(), cloudflare({
    configPath: '../wrangler.jsonc',
    remoteBindings: false,
  })],
})
