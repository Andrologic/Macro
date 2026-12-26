import { expect, test } from 'bun:test';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import fr from '../i18n/locales/fr.json';
import { ProfileStartupError } from '../services/ipc/profileStartup';
import { StartupErrorScreen } from './StartupErrorScreen';

test('offers restart and diagnostics for a profile startup failure', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  const error = new ProfileStartupError({ diagnostics: 'Synthetic workspace failure' });
  const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}><StartupErrorScreen error={error} /></I18nextProvider>);
  expect(html).toContain('Macro n’a pas pu ouvrir le profil');
  expect(html).toContain('Réessayer</button>');
  expect(html).toContain('Quitter</button>');
  expect(html).toContain('Synthetic workspace failure');
});

test('offers reload when the browser runtime session is replaced or unavailable', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  for (const [code, title] of [
    ['BROWSER_RUNTIME_SESSION_REPLACED', 'Session ouverte dans un autre onglet'],
    ['BROWSER_RUNTIME_UNAVAILABLE', 'Moteur de bureau indisponible'],
  ]) {
    const error = Object.assign(new Error('Synthetic transport failure'), { code });
    const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}><StartupErrorScreen error={error} /></I18nextProvider>);
    expect(html).toContain(title);
    expect(html).toContain('</button>');
  }
});
