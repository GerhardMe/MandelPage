// @ts-check
import { defineConfig } from 'astro/config';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

export default defineConfig({
    markdown: {
        remarkPlugins: [remarkMath],
        rehypePlugins: [rehypeKatex],
    },
    site: 'https://mandel.page',
    base: '/',
    devToolbar: { enabled: false },
    server: {
        host: '0.0.0.0'
    },
    vite: {
        // render workers are ES modules (they import the engine + wasm)
        worker: { format: 'es' },
    },
})