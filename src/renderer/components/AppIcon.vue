<script lang="ts">
const paths = {
  mail: 'M3 5h18v14H3z M3 6l9 7 9-7',
  inbox: 'M3 13l3-8h12l3 8v6H3z M3 13h5l2 3h4l2-3h5',
  send: 'M22 2L9 15 M22 2l-7 20-4-9-9-4z',
  globe: 'M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0z M2 12h20 M12 2c-5 5-5 15 0 20 5-5 5-15 0-20z',
  identity: 'M3 5h18v14H3z M14 10h4m-4 4h4 M11 10a2 2 0 1 0-4 0 2 2 0 0 0 4 0z M5 16c0-4 8-4 8 0',
  settings: 'M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z M15 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0z',
  sun: 'M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0z M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  moon: 'M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z',
  monitor: 'M3 4h18v13H3z M8 21h8m-4-4v4',
  edit: 'M4 20l4-1 12-12-3-3L5 16z M14 7l3 3',
  check: 'M5 12l4 4L19 6',
  refresh: 'M20 11a8 8 0 1 0-2 6 M20 5v6h-6',
  warning: 'M12 3L2 20h20z M12 9v4m0 3h.01',
  info: 'M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0z M12 11v5m0-8h.01',
  search: 'M16 10a6 6 0 1 0-12 0 6 6 0 0 0 12 0z M14.5 14.5l5 5',
  star: 'M12 3l2.9 5.9 6.5 1-4.7 4.6 1.1 6.5-5.8-3.1L6.2 21l1.1-6.5-4.7-4.6 6.5-1z',
  archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
  back: 'M20 12H4m7-7-7 7 7 7',
  reply: 'M10 5l-7 7 7 7 M3 12h11a6 6 0 0 1 6 6',
  attachment: 'M21 11l-8 8a5 5 0 0 1-7-7l8-8a3 3 0 0 1 4 4l-8 8a1 1 0 0 1-2-2l7-7',
  upload: 'M12 16V3m-5 5 5-5 5 5 M4 15v6h16v-6',
  image: 'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M15 8h.01',
  palette: 'M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1-3.7 2 2 0 0 1 1-3.7h2c3 0 4-2.1 4-4.1C21 6 17 3 12 3z M7 11h.01 M10 7h.01 M15 7h.01',
  permanentDelete: 'M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14 M10 10l4 6m0-6-4 6',
  trash: 'M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14 M10 11v5 M14 11v5',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  chevronLeft: 'M15 6l-6 6 6 6',
  sidebar: 'M3 5h18v14H3z M9 5v14',
  close: 'M6 6l12 12 M18 6L6 18',
  atSign: 'M16 12a4 4 0 1 1-2-3.5 M16 8v5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  key: 'M15 7a4 4 0 1 0 2.8 6.8L21 17v3h-3v-2h-2l-2.1-2.1A4 4 0 0 0 15 7z M15.5 10.5h.01',
  arrowUp: 'M12 19V5 M5 12l7-7 7 7',
  copy: 'M9 9h10v10H9z M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  mailOpen: 'M3 9l9-6 9 6v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 9l9 6 9-6',
  mailUnread: 'M3 7v12h18V9 M3 7l9 6 5-3.3 M19 5a2 2 0 1 0 0 .01',
  filter: 'M4 5h16l-6 7v6l-4 2v-8z',
  moreHorizontal: 'M6 12h.01 M12 12h.01 M18 12h.01',
  pin: 'M12 17v5 M9 4h6l-1 6 3 3v2H7v-2l3-3z',
  eyeOff: 'M3 3l18 18 M10.6 10.6a2 2 0 0 0 2.8 2.8 M9.9 5.1A10.4 10.4 0 0 1 12 5c5.5 0 9.5 4.5 10 7a11.7 11.7 0 0 1-3.1 4.6 M6.6 6.6A11.8 11.8 0 0 0 2 12c.5 2.5 4.5 7 10 7 1.6 0 3.1-.4 4.4-1',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  restore: 'M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5',
} as const
</script>

<script setup lang="ts">
defineProps<{ name: keyof typeof paths }>()
</script>

<template>
  <svg
    class="app-icon"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path :d="paths[name]" />
  </svg>
</template>

<style scoped>
.app-icon { display: block; flex: none; }
</style>
