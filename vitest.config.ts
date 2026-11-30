import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

/**
 * Vitest configuration.
 *
 * It exists for one reason: **`.vue` files**. Every other suite in this repo tests plain `.ts`, so
 * Vitest's defaults were enough and there was no config to keep in step. `MailBodyFrame.vue` is the
 * first component with logic worth a unit test — the `event.source` guard — and without the Vue
 * plugin a test importing it fails at import analysis with "Install @vitejs/plugin-vue to handle
 * .vue files". That is also why the guard had *no* fast test before: the e2e driver was the only
 * thing that could load the component at all.
 *
 * The environment stays `node` by default. DOM tests opt in per file with
 * `// @vitest-environment jsdom`, because most of the suite is database and IPC work that neither
 * needs nor should pay for a DOM.
 */
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
  },
})
