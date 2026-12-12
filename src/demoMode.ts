export const isDemoBuild = import.meta.env.DEV && ['1', 'architect'].includes(import.meta.env.VITE_MACRO_DEMO ?? '');
