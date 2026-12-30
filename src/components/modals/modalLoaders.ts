export const modalLoaders = {
  architectLaunch: () => import('../operate/ArchitectLaunchDialog'),
  settings: () => import('../../composition/settings/ServerSettingsModal'),
  codeFileViewer: () => import('./CodeFileViewerModal'),
};
