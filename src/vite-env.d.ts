/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_VERSION: string;
  readonly VITE_MACRO_CONNECT_PREPRODUCTION_ORIGIN: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
