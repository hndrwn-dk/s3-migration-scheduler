import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  // Client settings keep the names they had before the move to Vite.
  envPrefix: 'REACT_APP_',
  server: {
    // The server accepts requests from this address, so do not pick another port.
    port: 3000,
    strictPort: true
  },
  build: {
    // The server, the Docker image and the desktop package read this folder.
    outDir: 'build'
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/setupTests.ts'
  }
});
