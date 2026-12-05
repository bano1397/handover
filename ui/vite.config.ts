import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Forge serves Custom UI from static/app/build with relative asset paths.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { outDir: '../static/app/build', emptyOutDir: true },
});
