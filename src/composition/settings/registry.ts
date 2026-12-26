import type { ComponentType } from 'react';
import { ContributionRegistry, type Contribution } from '../../domains/shell/contributionRegistry';
import type { IconName } from '../../components/ui/Icon';
import type { SettingsTab } from '../../domains/shell/settings';

export interface SettingsContext {
  readonly settingsOpen: boolean;
}

interface SettingsEntry extends Contribution<SettingsContext> {
  readonly id: SettingsTab;
  readonly group?: 'preferences' | 'ai' | 'system';
  readonly icon: IconName;
  readonly labelKey: string;
  readonly label: string;
  readonly descriptionKey: string;
  readonly description?: string;

}

export type SettingsContribution = SettingsEntry & (
  | { readonly component: ComponentType; readonly load?: never }
  | { readonly load: () => Promise<{ default: ComponentType }>; readonly component?: never }
);

export const settingsRegistry = new ContributionRegistry<SettingsContribution, SettingsContext>();

settingsRegistry.register({
  id: 'general', owner: 'shell.settings', group: 'preferences', order: 0, icon: 'settings',
  labelKey: 'settings.general', label: 'General',
  descriptionKey: 'settings.desc.general',
  load: () => import('../../components/settings/views/GeneralView').then((module) => ({ default: module.GeneralView })),
});
settingsRegistry.register({
  id: 'notifications', owner: 'shell.settings', group: 'preferences', order: 2, icon: 'bell',
  labelKey: 'settings.notifications', label: 'Notifications',
  descriptionKey: 'settings.desc.notifications',
  description: 'Configure in-app and desktop notification delivery',
  load: () => import('../../components/settings/views/NotificationsView').then((module) => ({ default: module.NotificationsView })),
});
settingsRegistry.register({
  id: 'appearance', owner: 'shell.settings', group: 'preferences', order: 1, icon: 'palette',
  labelKey: 'settings.appearance', label: 'Appearance',
  descriptionKey: 'settings.desc.appearance',
  load: () => import('../../components/settings/views/AppearanceView').then((module) => ({ default: module.AppearanceView })),
});
settingsRegistry.register({
  id: 'providers', owner: 'shell.settings', group: 'ai', order: 4, icon: 'server',
  labelKey: 'providers.connections.title', label: 'AI connections',
  descriptionKey: 'providers.connections.description',
  load: () => import('../../components/settings/views/ai/ProvidersSettings').then((module) => ({ default: module.ProvidersSettings })),
});
settingsRegistry.register({
  id: 'models', owner: 'shell.settings', group: 'ai', order: 5, icon: 'cpu',
  labelKey: 'settings.models', label: 'AI Models',
  descriptionKey: 'settings.desc.models',
  load: () => import('../../components/settings/views/ai/ModelsSettings').then((module) => ({ default: module.ModelsSettings })),
});
settingsRegistry.register({
  id: 'speech', owner: 'shell.settings', group: 'ai', order: 6, icon: 'mic',
  labelKey: 'settings.speech', label: 'Dictation',
  descriptionKey: 'settings.desc.speech',
  description: 'Configure microphone dictation and speech-to-text providers',
  load: () => import('../../components/settings/views/ai/SpeechSettings').then((module) => ({ default: module.SpeechSettings })),
});
settingsRegistry.register({
  id: 'pilot', owner: 'shell.settings', group: 'system', order: 10, icon: 'cloud',
  labelKey: 'settings.pilot.label', label: 'Macro Connect',
  descriptionKey: 'settings.pilot.description',
  load: () => import('../../components/settings/views/PilotView').then((module) => ({ default: module.PilotView })),
});
settingsRegistry.register({
  id: 'tools', owner: 'shell.settings', group: 'ai', order: 7, icon: 'network',
  labelKey: 'settings.tools', label: 'MCP Servers',
  descriptionKey: 'settings.desc.tools',
  load: () => import('../../components/settings/views/ToolsView').then((module) => ({ default: module.ToolsView })),
});
settingsRegistry.register({
  id: 'skills', owner: 'shell.settings', group: 'ai', order: 8, icon: 'sparkles',
  labelKey: 'settings.skills', label: 'Skills',
  descriptionKey: 'settings.desc.skills',
  load: () => import('../../components/settings/views/SkillsView').then((module) => ({ default: module.SkillsView })),
});
settingsRegistry.register({
  id: 'prompts', owner: 'shell.settings', group: 'ai', order: 9, icon: 'message-square',
  labelKey: 'settings.prompts', label: 'System Prompts',
  descriptionKey: 'settings.desc.prompts',
  load: () => import('../../components/settings/views/PromptsView').then((module) => ({ default: module.PromptsView })),
});
settingsRegistry.register({
  id: 'shortcuts', owner: 'shell.settings', group: 'preferences', order: 3, icon: 'zap',
  labelKey: 'settings.shortcuts', label: 'Shortcuts',
  descriptionKey: 'settings.desc.shortcuts',
  load: () => import('../../components/settings/views/ShortcutsView').then((module) => ({ default: module.ShortcutsView })),
});
settingsRegistry.register({
  id: 'diagnostics', owner: 'shell.settings', group: 'system', order: 11, icon: 'file-text',
  labelKey: 'settings.diagnostics', label: 'Diagnostics',
  descriptionKey: 'settings.desc.diagnostics',
  load: () => import('../../components/settings/views/DiagnosticsView').then((module) => ({ default: module.DiagnosticsView })),
});
