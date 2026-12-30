import { describe, expect, mock, spyOn, test } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import fr from '../../i18n/locales/fr.json';
import * as updater from '../../services/appUpdater';
import { useAppUpdateStore } from '../../stores/useAppUpdateStore';
import { notify } from '../ui/toastService';
import { getUpdateButtonPresentation, UpdateStatusButton } from './UpdateStatusButton';

const translate = (_key: string, fallback: string, options?: Record<string, unknown>) =>
  fallback.replace('{{version}}', String(options?.version ?? ''))
    .replace('{{progress}}', String(options?.progress ?? ''));

describe('update status button presentation', () => {
  test('describes checking and download progress without emphasizing a restart', () => {
    expect(getUpdateButtonPresentation('checking', null, null, translate)).toMatchObject({
      icon: 'refresh-cw',
      spinning: true,
      emphasis: 'neutral',
    });
    expect(getUpdateButtonPresentation('downloading', '0.2.0', 42, translate)).toMatchObject({
      label: 'Downloading update: 42%',
      emphasis: 'neutral',
    });
  });

  test('makes a downloaded update and failures visible', () => {
    expect(getUpdateButtonPresentation('ready', '0.2.0', 100, translate)).toMatchObject({
      label: 'Macro v0.2.0 is ready',
      icon: 'check-circle',
      emphasis: 'ready',
    });
    expect(getUpdateButtonPresentation('error', '0.2.0', null, translate)).toMatchObject({
      icon: 'triangle-alert',
      emphasis: 'error',
    });
  });
});

test('announces the failed operation in French and offers the matching action', async () => {
  const i18n = createInstance();
  await i18n.init({ showSupportNotice: false, lng: 'fr', resources: { fr: { translation: fr } } });
  const initial = useAppUpdateStore.getState();
  const enabled = spyOn(updater, 'isAutomaticUpdaterEnabled').mockReturnValue(true);
  const error = spyOn(notify, 'error').mockReturnValue('update-failure');
  const openDetails = mock(() => undefined);
  const checkForUpdates = mock(async () => {
    useAppUpdateStore.setState({ errorOperation: 'download' });
    return 'error' as const;
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const button = () => container.querySelector('button')!;
  const expectLabel = (label: string) => {
    expect(button().title).toBe(label);
    expect(button().getAttribute('aria-label')).toBe(label);
    expect(button().disabled).toBe(false);
  };
  try {
    useAppUpdateStore.setState({ phase: 'error', errorOperation: 'check', checkForUpdates, openDetails });
    await act(async () => {
      root.render(createElement(I18nextProvider, { i18n }, createElement(UpdateStatusButton)));
    });
    expectLabel('Impossible de rechercher les mises à jour — Réessayer');
    await act(async () => button().click());
    expect(checkForUpdates).toHaveBeenCalledWith({ explicit: true });
    expect(error).toHaveBeenCalledWith(fr.updates.downloadFailed);
    expectLabel('La mise à jour n’a pas pu être téléchargée — Réessayer');
    await act(async () => button().click());
    expect(checkForUpdates).toHaveBeenCalledTimes(2);
    expect(openDetails).not.toHaveBeenCalled();

    const update = {
      currentVersion: '0.1.9', version: '0.2.0', date: null, notes: '',
      activationAttempts: 1, activationError: null,
    };
    await act(async () => {
      useAppUpdateStore.setState({ errorOperation: 'install', availableUpdate: update });
    });
    expectLabel('La mise à jour n’a pas pu être installée — Détails');
    await act(async () => button().click());
    expect(openDetails).toHaveBeenCalledTimes(1);
    expect(checkForUpdates).toHaveBeenCalledTimes(2);

    await act(async () => {
      useAppUpdateStore.setState({ availableUpdate: { ...update, activationPhase: 'unconfirmed' } });
    });
    expectLabel('Macro n’a pas pu confirmer l’installation.');
  } finally {
    await act(async () => root.unmount());
    useAppUpdateStore.setState(initial, true);
    enabled.mockRestore();
    error.mockRestore();
  }
});
