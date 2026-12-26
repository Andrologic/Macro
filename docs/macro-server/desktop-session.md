# Session du serveur personnel dans Desktop

Desktop associe un serveur personnel depuis son lien, le retrouve au redémarrage et
fournit la même session authentifiée aux réglages, à Architect et à Operate.
Le [contrat F3](../../contracts/macro-pilot/v2/macro-server/contract.md) reste la
référence des messages. [`connect.md`](connect.md) décrit le côté serveur.

**Les essais restent locaux, avec des comptes fictifs.** Les [six scénarios
Desktop](#recette-linux-avec-ipc-natif) utilisent le relais de recette. Un essai
distinct relie les commandes natives au service Macro Connect exécuté localement.
Tant que le relais n’annonce pas
`macro-server-1`, Desktop n’envoie aucune preuve ni aucun message.

## Composants

| Fichier | Rôle |
| --- | --- |
| [`macroServerSession.ts`](../../src/composition/macroServerSession.ts) | Démarrage depuis `App` et raccord des ports de production. |
| [`serverSession.ts`](../../src/services/macroPilot/serverSession.ts) | Association, reprise, renouvellement et fin de session. |
| [`serverChannel.ts`](../../src/services/macroPilot/serverChannel.ts) | Échanges en clair avec Connect, échanges scellés avec l’instance. |
| [`serverRecord.ts`](../../src/services/macroPilot/serverRecord.ts) | Lecture du lien, preuve HMAC et enregistrement local. |
| [`nativeClient.ts`](../../src/services/macroPilot/nativeClient.ts) | `serverTransport()` : jeton de session, routes, coffre et déconnexion. |
| [`macroServerSurfaces.ts`](../../src/composition/macroServerSurfaces.ts) | Ports d’Architect et d’Operate. |
| [`architectPublicationTargets.ts`](../../src/services/architectPublicationTargets.ts) | Champs à remplir et déploiement à mettre à jour. |
| [`sealed.rs`](../../src-tauri/src/connect/sealed.rs), [`server.rs`](../../src-tauri/src/commands/pilot_secrets/server.rs) | HPKE et clé de l’appareil. |

## Raccord des trois surfaces

[`useMacroServerStore`](../../src/stores/useMacroServerStore.ts) publie l’état.

| Champ | Consommateur |
| --- | --- |
| `association` | `ServerAssociationContext`, fourni autour des réglages par [`ServerSettingsModal`](../../src/composition/settings/ServerSettingsModal.tsx). |
| `operate` | [`OperateServerNavigator`](../../src/components/operate/OperateServerNavigator.tsx) et [`OperateServerPanel`](../../src/components/operate/OperateServerPanel.tsx) partagent le même flux d’inventaire. |
| `session` | `openLink(texte)`, `dismiss()` et `forget()`, pour l’écran de saisie du lien. |

Architect reçoit son port par `useArchitectLaunchStore.bindPublication`.

[`ServerPairingSection`](../../src/components/settings/views/ServerPairingSection.tsx),
dans les réglages Macro Connect, reçoit le lien dans un champ masqué, le vide avant l’envoi et ne
garde pas le texte. `openLink` renvoie `opened`, `invalid_link`, `signed_out` ou
`relay_mismatch`. La vérification de la machine s’affiche ensuite dans la section
d’association. `dismiss()` quitte un lien expiré ou refusé et réaffiche le serveur
déjà connu.

Le lien est une adresse HTTPS à l’origine du relais de la session Connect. Son
fragment contient exactement `association_id`, `offer_sha256` et `secret`. Le chemin
est ignoré.

Pour une première installation, choisir **Paramètres → Macro Connect → Associer
un serveur**. Le lien doit être utilisé avant son expiration. Comparer le nom
de la machine et l’empreinte de l’offre avec les deux valeurs affichées dans
le terminal. En cas de refus, vérifier le compte et le relais. Une fois la
machine associée, passer au [modèle du serveur](providers-setup.md#dans-desktop).
Avant une déconnexion, Desktop rappelle comment conserver un accès depuis
un autre appareil. Il ne peut pas savoir si ce poste est le dernier autorisé.

## Du brouillon au résultat

1. Dans Architect, choisir **Enregistrer et déployer** pour un brouillon modifié
   ou **Déployer** pour une version enregistrée. La revue utilise le numéro
   effectivement attribué à la sauvegarde. Vérifier les entrées, les modèles
   et les accès. Une commande personnalisée garde son accord distinct.
2. Après confirmation, **Voir dans Operate** ouvre le déploiement attesté par
   le reçu. Cette action suppose les droits de lecture nécessaires. Ni la
   publication ni l’ouverture de la fiche ne lancent d’exécution.
3. Vérifier les effets et les appels potentiellement payants avant de confirmer
   **Lancer maintenant** ou **Planifier chaque jour**. La confirmation porte
   sur cette demande et, pour un horaire, sur les départs quotidiens à l’heure
   et dans le fuseau annoncés. Annuler n’envoie rien. En cas de doute sur la
   réponse, vérifier le reçu de la même opération.
4. Ouvrir une question, le fil ou le rapport dans le panneau central. Les trois
   exécutions liées les plus récentes apparaissent en premier. Les autres
   restent accessibles dans la limite de l’inventaire reçu. **Retour à ma liste**
   retrouve la sélection précédente sans effacer la recherche ni les filtres.

La [sélection](../../src/services/operateServerSelection.ts) contient une adresse,
sans texte de rapport. Le panneau recherche cette adresse dans l’inventaire
autorisé indépendamment des filtres de la liste. Pour un déploiement,
l’identifiant et la révision minimale viennent du reçu ou de la ligne choisie.
Un nom identique ne suffit jamais. Un changement de compte, de session, d’appareil
ou de génération des droits invalide la sélection. Si la bibliothèque locale
connaît le lien avec le déploiement, son titre complète la recherche. À défaut,
Desktop conserve le libellé de l’instance.

Le [contexte de lecture](../../contracts/macro-pilot/v2/macro-server/contract.md#droits-par-section)
permet de distinguer la version exécutée de la version actuelle et l’heure de
début de l’heure de synchronisation. Une instance plus ancienne peut fournir
moins de détails. Desktop signale les informations manquantes et ne déduit
aucune consommation du résultat. Un horaire suspendu reste visible comme
horaire conservé. La dernière échéance manquée, le dernier résultat et le
prochain départ sont distincts.

## Routes de l’appareil

| Méthode et route | Corps | Réponse 200 |
| --- | --- | --- |
| `GET /pilot/v2/macro-server` | Aucun, sans authentification | `contracts` doit contenir `macro-server-1`. Le relais peut aussi annoncer des `extensions`. |
| `POST /pilot/v2/macro-server/device/messages` | Message en clair du plan Connect | Message `response` ou `error`. Un refus de règle est un message `error`. |
| `POST /pilot/v2/macro-server/device/deliveries` | Enveloppe `sealed` | `{contract, outcome: "answered", message}` ou `{contract, outcome: "refused", code}` |
| `POST /pilot/v2/macro-server/device/rights` | `contract`, `extension`, `request_id` et `instance_id` | Les quatre champs et les [droits publiés pour ce poste](../../contracts/macro-pilot/v2/macro-server/contract.md#droits-du-poste-publiés-auprès-de-connect). |

- Les trois `POST` portent le jeton de la session Macro Connect existante. Le relais
  en déduit le compte, la session et l’appareil.
- `X-Request-Id` reprend le `request_id` du message. S’il revient, il doit être identique.
- Un refus HTTP contient `{contract, code}`. Après un 401, seule une réponse de `/me`
  peut mettre fin à la session Connect.
- Le client limite les réponses à 270 336 octets et l’attente à 75 secondes. Il ne suit aucune redirection.
- Le client ne lit jamais un `refused` comme une réponse de l’instance.

### Distinguer une panne d’un retrait d’accès

Si une livraison échoue ou si l’instance refuse les droits, Desktop consulte
`device/rights` quand Connect annonce `macro-server-device-rights-1`. Il vérifie
la cible, la session, l’appareil et la génération des droits. Un retrait confirmé
ferme les vues protégées. La perte de `server.read` affiche « Droits insuffisants ».
Dans les deux cas, les réglages permettent de demander une nouvelle autorisation
ou de [récupérer l’accès sur la machine](#reprendre-la-main-sans-autre-appareil). Après
l’autorisation, **Actualiser** vérifie les droits auprès du même serveur.

Une coupure, un relais plus ancien ou une publication absente ou périmée ne
prouvent aucun retrait. La lecture des droits ne rejoue jamais une commande.
Si sa réponse a été perdue, vérifier le reçu avant toute nouvelle tentative.

## Secrets et stockage

| Donnée | Emplacement |
| --- | --- |
| Clé privée X25519 de l’appareil | Coffre du système, par session. Créée et utilisée dans Rust. Aucune commande ne la renvoie et `pilot_secret_read` la refuse. |
| Empreinte de l’association confirmée | Coffre du système. |
| Association et nom de la machine | `app_settings`, sans secret. Une entrée qui ne correspond pas à l’empreinte apparaît comme invalide et n’est pas utilisée. |
| Confirmation en attente de reçu | `app_settings`, jusqu’au reçu. Elle contient le HMAC de cette offre, jamais le secret du lien. |
| Secret du lien | Mémoire, jusqu’au calcul du HMAC. |
| Lien entre un système et son déploiement, identité de la bibliothèque | `app_settings`. |

La déconnexion supprime la clé et l’empreinte. Une nouvelle session Connect est un
nouvel appareil pour le serveur. Un [appareil autorisé](#autoriser-un-autre-appareil)
doit lui accorder ses droits. À défaut, [passer par la machine](#reprendre-la-main-sans-autre-appareil).

HPKE utilise la caisse `hpke` 0.15.3, avec les mêmes options que `macro-server`.
Elle n’a pas d’audit formel connu. Une ouverture refusée ne ferme pas le coffre.

## Comportement

- **Confirmation perdue.** La demande est enregistrée avant l’envoi. Au redémarrage,
  Desktop renvoie la même opération et retrouve le même reçu, même après
  l’expiration de l’offre. Si Desktop démarre hors ligne, il le fait dès le retour
  de Connect.
- **Renouvellement.** Les droits et les capacités sont relus une minute avant leur
  expiration. Hors ligne, les essais s’espacent de 15 secondes à 5 minutes et
  reprennent dès le retour de Connect.
- **Fin de session.** Un changement de compte, de session ou de coffre ferme les
  flux. Un port déjà distribué ne peut plus rien envoyer.
- **Droits retirés.** Si l’instance ne reconnaît plus l’appareil, l’inventaire disparaît.
  Si la liaison est seulement coupée, la dernière lecture reste affichée hors
  ligne et la révocation d’un mandat reste possible par le relais.
- **Inventaire.** Il est relu chaque minute quand Operate est affiché, et après chaque
  commande. Une commande en cours suspend la relecture. La réponse en cours de
  saisie est conservée pendant la relecture, mais ne peut pas partir.
- **Publication.** Architect lit les champs de la version et l’inventaire avant
  d’ouvrir la fenêtre. Un déploiement connu n’est jamais recréé parce que
  l’inventaire manque : la publication est alors refusée.

## Autoriser un autre appareil

F3 définit `rights.set`, mais aucune opération pour annoncer un appareil ou
retrouver un serveur. Deux codes copiés par la personne remplacent ces échanges.

1. Le nouvel appareil affiche son code : relais, compte, session, appareil, nom et
   clé publique.
2. L’appareil qui détient `devices.manage` colle ce code, compare l’empreinte affichée
   sur les deux écrans, choisit l’accès et envoie `rights.set`.
3. Il affiche un code de réponse avec l’association et le nom de la machine. Le
   nouvel appareil le colle, vérifie la machine et se connecte.

Les codes ne contiennent aucun secret. Les substituer serait le vrai risque, d’où
l’empreinte de 64 bits. Le code de réponse n’est accepté que par la session et l’appareil
nommés. Les réponses du serveur sont ensuite authentifiées avec la clé qu’il contient.

| Accès | Droits accordés, parmi ceux que détient l’auteur |
| --- | --- |
| Consultation | `server.read`, `deployments.read`, `runs.read` |
| Utilisation | Tous, sauf les droits `*.manage` sur les appareils, fournisseurs, connexions et invitations |
| Contrôle complet | Tous |

[`serverDevices.ts`](../../src/services/macroPilot/serverDevices.ts) enregistre chaque
demande dans `app_settings` avant l’envoi, avec la génération attendue. Après une
réponse perdue, il lit le reçu. Il ne renvoie la même opération qu’à la demande de
l’utilisateur et après un `not_found`. Tant que le résultat est inconnu, aucune autre
modification de cet appareil n’est possible.

| Fichier | Rôle |
| --- | --- |
| [`ServerDevicesSection.tsx`](../../src/components/settings/views/ServerDevicesSection.tsx) | Liste, autorisation et retrait. |
| [`serverAccessCodes.ts`](../../src/services/macroPilot/serverAccessCodes.ts) | Format et contrôle des deux codes. |
| [`useServerDevicesStore.ts`](../../src/stores/useServerDevicesStore.ts), [`serverDevices.ts`](../../src/composition/serverDevices.ts) | Raccord, séparé de `useMacroServerStore`. |

### Reprendre la main sans autre appareil

Se déconnecter supprime la clé de l’appareil. Si c’était le seul autorisé, le propriétaire
retrouve l’accès depuis la machine, sans réinstaller ni réassocier le serveur.

1. Dans Desktop, se reconnecter avec le même compte et afficher le code de l’ordinateur.
2. Sur le serveur, lancer la commande affichée par Desktop, puis coller le code.

   ```sh
   sudo macro-server-setup recover-access
   ```

3. Comparer le contrôle affiché avec celui de Desktop et répondre `yes`. Le service
   redémarre, ce qui interrompt les travaux en cours.
4. Coller la réponse dans Desktop.

L’appareil reçoit les droits que Connect avait accordés au premier appareil, sauf
`invitations.manage`. Avec `--revoke-others`, tous les autres appareils perdent leur accès
dans la même transaction. Utiliser cette option si un ordinateur est perdu ou volé, et fermer
aussi sa session dans Macro Connect.

| Protection | Règle |
| --- | --- |
| Preuve | Être administrateur de la machine. Le code ne contient aucun secret et ne donne rien seul. |
| Compte | Le code doit nommer le relais et le compte de l’espace. Un autre compte est refusé avant l’arrêt du service. |
| Espace | Suspendu, retiré, en attente ou restauré, il refuse la commande. Elle ne modifie ni la politique ni l’association. |
| Compte retiré | L’instance publie les droits avec sa propre session. Connect la refuse après `withdraw-account` ou `revoke-instance`, et l’espace se ferme. |
| Session révoquée | Elle reste révoquée. Se déconnecter puis se reconnecter donne une autre session. |
| Répétition | La même commande rend la même réponse, sans nouvelle écriture. |

[`local_access`](../../src-tauri/crates/macro-server/src/connect/local_access.rs) écrit les
droits, que le producteur publie au démarrage suivant. Tant que Connect est injoignable,
Desktop ne peut pas se connecter. Le journal du système garde la date de l’opération, sans le code.
Aucune récupération n’est possible sans accès administrateur à la machine.

### Blocages à lever avec Connect ou le contrat

- **Liste des appareils.** Aucune opération ne donne les appareils d’une instance ni leur
  génération. Desktop ne montre que les accès accordés depuis cet ordinateur. Un
  accès accordé ailleurs, y compris celui du premier appareil, ne peut pas être
  retiré ici : la demande échoue avec `stale_revision`.
- **Annonce et découverte.** Une opération Connect qui publie la clé d’un appareil et
  une autre qui renvoie l’association du compte supprimeraient les deux codes.

## Limites

- Un seul serveur par session Connect. Confirmer un autre lien remplace le précédent
  sur ce poste, sans retirer ses droits sur le serveur.
- `forget()` oublie le serveur sur ce poste seulement.
- Pendant la relecture, les commandes qui nécessitent un inventaire à jour
  restent indisponibles. L’indication hors ligne apparaît si la lecture échoue.
- Desktop refuse une lecture datée après sa propre horloge. Si celle du serveur avance
  de plus que la durée d’un échange, la session reste périmée jusqu’à la correction
  de l’heure.
- Un brouillon de réponse reste en mémoire. Il disparaît à la fermeture de Desktop.
- Les champs facultatifs d’une version ne sont pas proposés, car la fenêtre actuelle
  exige une valeur pour chaque champ affiché.
- Les [connexions MCP](desktop-mcp.md) et les [fournisseurs](providers-setup.md)
  se règlent pour l’instance personnelle associée. Les invitations sont hors de ce parcours.
- Pour chaque script, Desktop retrouve la commande dans la version sélectionnée,
  vérifie son empreinte et son agent, puis affiche son texte intégral. La commande
  reste en mémoire pendant la revue et ne figure pas dans le journal des confirmations.
- Le mode navigateur (`tauri:dev:browser`) n’a pas accès au coffre et ne peut donc pas
  associer de serveur.
- Sous Linux, le coffre dépend d’un Secret Service déverrouillé.

## Vérification

```bash
bun test src/services/macroPilot/serverSession.test.ts src/services/macroPilot/serverTransport.test.ts src/composition/macroServerSurfaces.test.ts
bun test src/services/macroPilot/serverDevices.test.ts src/components/settings/views/ServerDevicesSection.test.tsx
bun test ./dev/generate-macro-server-validator.test.ts
bun test ./dev/macro-server/relay/desktop.test.tsx
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib -- connect::sealed pilot_secrets
```

### Recette Linux avec IPC natif

Sur Linux ARM64 et x86-64, les deux tests Rust et les six parcours avec IPC ont réussi.
Après le redémarrage du processus, la clé publique reste identique. La lecture
de la clé privée par IPC échoue avant comme après le redémarrage. La
[recette des paquets du serveur](installation.md#distribution-de-recette-du-26-décembre-2026)
ne lance pas l’application Desktop.

Sur ARM64 ou x86-64, installer les [prérequis Desktop](../../DEVELOPMENT.md),
Python 3, `dbus-run-session`, `gnome-keyring-daemon` et `findmnt` (util-linux).
Sur la machine à tester, lancer ces deux commandes depuis la racine du dépôt
avec un compte ordinaire.

```bash
bun install --frozen-lockfile
CARGO_BUILD_JOBS=1 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 dev/macro-server/relay/desktop-native.sh
```

Pour passer aussi par WebKitGTK, installer Xvfb et `xauth`, puis ajouter
`--xvfb`. Le bureau personnel reste indépendant de cet écran virtuel.

Le [script](../../dev/macro-server/relay/desktop-native.sh) compile le binaire
de tests de Desktop avec le verrou Cargo, sans embarquer le programme annexe
d’IA. Il crée ensuite un répertoire personnel temporaire et un bus D-Bus privé
avec un trousseau jetable. Les certificats et les identités sont générés pour
la recette. Le relais écoute sur `127.0.0.1` avec un port attribué par le système.
La compilation à un seul travail sans symboles de débogage limite la mémoire
nécessaire. Prévoir une machine dédiée avec suffisamment de mémoire pour
la compilation et l’édition de liens de Desktop. Une compilation interrompue
ne valide aucun scénario. Conserver l’architecture affichée et le bilan des tests.

Avant les vues React, le binaire exécute séparément la [référence Desktop](reference.md)
avec un agent scripté et la vérification de la paire archive-réglages dans la
bibliothèque. Attendre deux tests Rust réussis, puis six tests Bun réussis.

**Compilation sur une autre machine.** Les tests Rust peuvent être préparés
à part, avec les mêmes sources, le même verrou Cargo et la même révision
d’Argentic. Utiliser les exécutables de test des bibliothèques `macro_lib` et
`macro_server`, issus de `cargo test --lib --no-run`, et les placer sous ces
deux noms dans un dossier privé. Sur la machine de compilation, y exécuter
`sha256sum macro_lib macro_server > SHA256SUMS`. Vérifier l’origine et les
empreintes du transfert par un canal indépendant. Le fichier voisin vérifie
la copie, son contenu ne prouve pas l’identité de l’émetteur.

Sur la machine de recette, conserver les sources TypeScript correspondantes,
les dépendances Bun, les bibliothèques d’exécution, `readelf` et les programmes
du banc Linux. L’option `--prebuilt` remplace la compilation et contrôle
l’empreinte, l’architecture et la présence de chaque test requis.

```bash
dev/macro-server/relay/desktop-native.sh --prebuilt "$bin" --xvfb
dev/macro-server/relay/desktop-native.sh --prebuilt "$bin" --xvfb --connect
```

Le 26 décembre 2026, ces deux commandes ont réussi pour Macro `9a828744a`
sur un processeur x86-64 sous Ubuntu 24.04.5 avec WebKitGTK 2.52.6 et Bun
1.3.14. Les deux références Rust, les six scénarios IPC (41 assertions)
et le parcours Connect avec deux fournisseurs simulés passent sans le
répertoire de compilation. Les résultats correspondent à ceux d’ARM64.

Le banc attend l’initialisation du client avant de chronométrer les actions.
Sur ARM64, les reprises d’une publication et d’une réponse après interruption
ont aussi réussi avec neuf secondes de retard imposées au démarrage du nouveau
processus. Le délai de chaque action reste de huit secondes. À la fermeture,
le banc attend le démontage du portail de fichiers avant de retirer le
répertoire temporaire.

Le [parcours Desktop](../../dev/macro-server/relay/desktop.test.tsx) vérifie dans
les deux modes les six scénarios suivants.

1. Perdre la réponse de confirmation, rouvrir hors ligne et retrouver l’association.
2. Conserver le brouillon pendant la relecture, corriger une réponse trop courte,
   perdre le reçu puis retrouver la réponse et le résumé du rapport dans Operate.
3. Lire un fil en entier, rouvrir Desktop, relire le rapport complet puis
   vérifier que la suppression de l’exécution en retire le contenu.
4. Perdre la demande avant l’envoi et répondre à nouveau après réouverture.
5. Publier depuis Architect, perdre la confirmation et ouvrir le bon déploiement
   dans Operate malgré un filtre de liste. Vérifier que l’instance a reçu une
   seule confirmation et qu’aucun lancement n’a été demandé.
6. Ajouter deux fournisseurs dans les réglages, renouveler la première clé,
   puis relire le modèle par défaut et les générations des deux connexions.

| Partie | Test Bun seul | Script Linux |
| --- | --- | --- |
| Client, session, canal, stores, journaux et vues React | Code Desktop via `startMacroServerSession` dans un DOM de test | Identique |
| Relais | HTTPS local avec transport Bun, compte, jeton et `/me` de recette | Identique |
| Instance | Double TypeScript, fournisseurs, question MCP, moteur et rapport simulés | Identique |
| Architect | Préparation, archive et plan synthétiques | Identique |
| Stockage Desktop | SQLite sur disque avec commandes simulées, état Connect en mémoire | Commandes Rust, migrations SQLite et gestionnaire d’état sur disque |
| Clé et chiffrement de l’appareil | Coffre en mémoire et HPKE TypeScript | Secret Service Linux et HPKE Rust, refus de lecture de la clé privée par IPC |
| Réouverture | Vues démontées, session arrêtée et nouveau client dans Bun | En plus, arrêt puis relance du processus Rust avec le même répertoire et le même trousseau |

Le [pont de test](../../dev/macro-server/relay/desktopIpc.ts) transporte les
appels des adaptateurs TypeScript par les flux standard. Le [processus Rust](../../src-tauri/src/commands/pilot_secrets/tests/desktop_relay.rs)
les distribue avec `tauri::test::get_ipc_response` aux commandes de production
sous `MockRuntime` par défaut. Avec `--xvfb`, une fenêtre Wry de test exécute
les invocations par WebKitGTK. Dans les deux cas, les vues React sont testées
dans Bun. Ces six scénarios ne couvrent pas les événements du coffre, le
transport HTTP natif, le service Macro Connect ou un appel de modèle réel.

### Essai distinct avec Macro Connect local

Sur Linux avec Xvfb, la commande suivante lance le
[banc Connect](../../dev/macro-server/system-test/connect-bench.ts) avec
le pont IPC natif et un espace personnel Rust.

```bash
dev/macro-server/relay/desktop-native.sh --xvfb --connect
```

Sur ARM64 et x86-64, Desktop a retrouvé l’association après la perte de la réponse
et le redémarrage du processus IPC. Avant chaque lancement, le lecteur
d’Operate a vérifié la cible disponible, le modèle et la permission réseau.
Après chaque demande rejouée, il a retrouvé une seule exécution liée, sa
version, son heure de début et son rapport intégral.

Le 26 décembre, la recette a réussi avec des réponses simulées sur les deux
architectures. Sur ARM64, elle a également réussi avec
[deux services locaux d’inférence](../../dev/macro-server/providers-live/README.md#rejouer-avec-deux-modèles-locaux).
Le modèle par défaut et celui du second fournisseur ont chacun rendu le
résumé attendu. Les deux processus utilisaient des quantifications différentes
de LFM3-Omni-2B. Cet essai ne qualifie pas deux familles de modèles.

### Essai avec le service de comptes et Nginx

Préparer la [copie locale du service de comptes](../../services/macro-connect/README.md#identité).
Définir `accounts` à son chemin absolu et vérifier que Node 24.14 ou ultérieur
et Nginx sont disponibles. L’option `--prebuilt "$bin"` peut précéder `--xvfb`.

```bash
dev/macro-server/relay/desktop-native.sh --xvfb --accounts "$accounts" "$(command -v nginx)"
```

Desktop démarre sans configuration. Son client demande un code, vérifie le
compte de test et confirme la connexion auprès du service de comptes. Seul
le fournisseur d’identité GitHub est simulé dans cet échange. Desktop écrit
l’accès dans le trousseau temporaire. Après la perte volontaire du reçu
d’association, le banc redémarre le processus IPC et vérifie que le compte,
la session et l’appareil sont inchangés. Il retrouve ensuite l’espace et lit
les deux rapports dans Operate.

Par défaut, deux fournisseurs simulés répondent aux demandes du serveur.
Pour exercer aussi l’inférence, démarrer [deux services locaux de test](../../dev/macro-server/providers-live/README.md#rejouer-avec-deux-modèles-locaux)
sur la boucle locale, puis ajouter les ports et modèles correspondants.
Utiliser exclusivement des services gratuits réservés à cet essai, avec les
clés fictives du banc. Les arrêter après vérification des deux générations.

```bash
dev/macro-server/relay/desktop-native.sh --xvfb --accounts "$accounts" "$(command -v nginx)" 37651 lfm-q4 37652 lfm-q8
```

Le 26 décembre 2026 sur ARM64, avec Macro `abb53ccb4` et les comptes
`f0e248c02`, les 33 contrôles ont réussi avec les réponses simulées puis
avec deux quantifications de LFM3-Omni-2B (Q4_K_M et Q8_0). Une autre
session du même compte et le compte témoin n’ont pas pu lire les droits
publiés pour le poste associé.
Chaque processus d’inférence a terminé une génération. Operate a retrouvé
un seul lancement par publication et le rapport complet `3 orders` dans les
deux cas. Cet essai vérifie le routage entre deux services du même modèle.

La manipulation de l’application React complète avec un compte réel entre
deux réseaux reste à vérifier.

Les autres tests TypeScript simulent aussi le relais. La [recette en VM](connect.md#recette-du-service-sous-systemd)
utilise le lecteur du lien, la confirmation, le canal TypeScript, le validateur et le
chiffrement Rust de Desktop contre le paquet installé. Elle renouvelle une clé
avec `ServerProviders` et relit une connexion avec `ServerMcp`. Le relais local
fournit une session synthétique et le processus de recette garde la clé de
l’appareil en mémoire. Le trousseau natif et la fenêtre graphique ne font pas
partie de cet essai. Les tests du coffre et de l’interface les couvrent séparément.

Après une modification du schéma F3, régénérer le validateur embarqué avec
`bun dev/generate-macro-server-validator.ts`.
