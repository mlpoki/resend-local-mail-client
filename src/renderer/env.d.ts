/// <reference types="vite/client" />
import type { MailApi } from '../preload/api'

declare global {
  interface Window {
    api?: MailApi
  }
}
