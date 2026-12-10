import path from 'path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup-postgrest.ts'],
    env: {
      NEXT_PUBLIC_SUPABASE_URL: 'http://in-memory-postgrest.local',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-placeholder',
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
})
