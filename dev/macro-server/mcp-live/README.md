# Connexions MCP avec de vrais services

Ce banc facultatif vérifie les [services MCP personnels](../../../docs/macro-server/mcp.md)
contre des programmes que Macro n’a pas écrits. Il ne fait partie ni de la CI ni du paquet.

Il faut Linux, Rust avec les dépendances Cargo en cache et un compilateur C. Le mode local
demande aussi Bun, Node.js 22 et OpenSSL. Lancer depuis la racine du dépôt

```sh
sh dev/macro-server/mcp-live/run.sh --local
sh dev/macro-server/mcp-live/run.sh --public
```

Chaque essai réussi affiche `ok:` suivi de son nom. Compter une à deux minutes par mode après
la première compilation, limitée à trois tâches.

## Mode `--local`

Bun installe les versions figées par `bun.lock`, sans script d’installation, depuis le registre
npm si elles ne sont pas en cache. Ensuite, tout reste sur `127.0.0.1`. Le certificat, les
comptes, les jetons et les notes sont fictifs. Ils disparaissent à la fin.

| Programme | Rôle |
| --- | --- |
| `@modelcontextprotocol/server-everything` | Serveur MCP de référence, publié et non modifié |
| `oidc-provider` | Autorité OAuth : inscription, PKCE, consentement, rotation et retrait des jetons |
| `@modelcontextprotocol/sdk` | Transport, métadonnées et contrôle `Bearer` du service de notes |
| [`services.mjs`](services.mjs) | Façade HTTPS, deux outils synthétiques, durées des jetons et journal sans secret |
| [`browser.mjs`](browser.mjs) | Personne et navigateur simulés, qui remplissent les pages de l’autorité |

1. Une demande scellée ouvre la page de connexion. Un refus n’enregistre rien. Un accord met
   les jetons au coffre, et le service les accepte.
2. Les jetons sont renouvelés avec rotation. Après un retrait chez l’autorité, la connexion
   devient `reauth_required`, puis une nouvelle autorisation la rétablit.
3. Avec des jetons de cinq minutes, cinq contrôles d’une exécution n’en renouvellent aucun.
4. Une exécution d’agent appelle `get-sum` sur le serveur de référence, puis `read-notes` avec
   le jeton obtenu à la première étape. L’outil d’effacement n’est jamais appelé.

## Mode `--public`

Ce mode contacte des services tiers, sans compte, clé ni inscription. Il envoie l’agent
utilisateur `Macro-Server` et une question fixe sur Azure Functions.

| Services | Ce qui est lu |
| --- | --- |
| Microsoft Learn, Cloudflare Docs, AWS Knowledge | Catalogue des outils, en mode `auto` puis `legacy` |
| Microsoft Learn | Une recherche de documentation par une exécution d’agent |
| Notion, Linear, Stripe | Réponse 401 et métadonnées OAuth, jugées compatibles |
| GitHub | Même lecture. Refus attendu, faute d’inscription dynamique |

Ces services peuvent changer ou limiter les appels. Un échec isolé se vérifie d’abord chez eux.

## Ce que chaque partie prouve

| Partie | Preuve | Limite |
| --- | --- | --- |
| Services publics | Résolution, adresses publiques, certificats, protocole et appel en lecture tels qu’en service | Aucun compte réel n’a été autorisé |
| Serveur de référence et SDK | Compatibilité avec le code publié par le projet MCP | Une seule version de chacun, sur la boucle locale |
| `oidc-provider` | Flux OAuth complet contre une autorité indépendante | Ses réglages ne représentent pas tous les services |
| Simulations | Relais Connect, Desktop, navigateur, modèle et horloge de l’espace | Aucune preuve sur l’interface, le réseau Connect ou un vrai modèle |

En mode local, les adresses `example.test` mènent à la boucle locale par deux moyens réservés
aux essais : une option compilée seulement pour les tests de la bibliothèque et la bibliothèque
[`network.c`](../../../src-tauri/crates/macro-server/tests/support/network.c). Le refus des adresses
privées n’y est donc pas éprouvé. Le mode public garde la résolution réelle
et la politique réseau du produit : `network.c` n’y détourne que `mcp.example.test`, jamais appelé.

Les étapes `call`, l’écran Desktop, son écoute du retour navigateur et le paquet installé ne
sont pas couverts ici.
