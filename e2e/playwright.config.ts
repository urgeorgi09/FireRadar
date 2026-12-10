import { defineConfig, devices } from '@playwright/test'
import { config as loadDotenv } from 'dotenv'
import { resolve } from 'node:path'

// Зарежда e2e/.env при наличие — не презаписва вече зададени env vars.
// Ако файлът липсва dotenv игнорира тихо.
loadDotenv({ path: resolve(import.meta.dirname, '.env'), override: false })

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://admin.localhost:15174'

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  retries: 0,
  use: {
    baseURL: BASE_URL,
    headless: true,
    locale: 'bg-BG',
  },
  projects: [
    {
      name: 'ui',
      testMatch: /dispatcher\.ui\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'live',
      testMatch: /live\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
