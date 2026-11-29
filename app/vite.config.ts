import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

const base = (process.env.VITE_BASE || '/').replace(/\/?$/, '/')
const apiPrefix = `${base === '/' ? '' : base.replace(/\/$/, '')}/risex-testnet`

const risexProxy = {
  [apiPrefix]: {
    target: 'https://api.testnet.rise.trade',
    changeOrigin: true,
    rewrite: (path: string) => path.slice(apiPrefix.length) || '/',
  },
}

export default defineConfig({
  base,
  plugins: [react()],
  envDir: fileURLToPath(new URL('..', import.meta.url)),
  server: { proxy: risexProxy },
  preview: { proxy: risexProxy },
})
