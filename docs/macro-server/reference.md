# Référence locale AgSDL du lot 0A

Depuis la racine du dépôt, avec les prérequis Rust et natifs de Desktop et les
dépendances Cargo déjà en cache, lancer le [test Desktop](../../src-tauri/src/architect_launch/tests.rs).

```sh
TAURI_CONFIG='{"bundle":{"externalBin":[]}}' CARGO_PROFILE_TEST_DEBUG=0 \
  cargo test --offline --locked --manifest-path src-tauri/Cargo.toml -j 4 \
  --lib architect_launch::tests::macro_server_reference -- --exact
```

La surcharge Tauri évite de devoir installer le binaire externe Macro AI.
Le test importe une version du [projet AgSDL 0.5.0](../../src-tauri/tests/fixtures/macro-server/project/agsdl.json)
dans une bibliothèque temporaire. Il prépare les permissions, transmet le
consentement, lance la version et attend la fin du superviseur. Une observation
Codex synthétique et le `ScriptedAgent` d’Argentic remplacent le profil et
l’exécuteur réels. Aucun fournisseur, relais ou processus graphique n’intervient.

## Comparaison des hôtes

Archiver uniquement le répertoire `project/`. Les deux hôtes doivent lire le
[même scénario](../../src-tauri/tests/fixtures/macro-server/scenario.json),
transmettre `input` au lancement et faire soumettre `submission` une seule fois.
Comparer les observations à `expected` en excluant les dates, chemins et
identifiants générés. Conserver les identifiants réels pour corréler les lectures.

- Sur Linux ARM64, le journal `engine_flow030_events` contient deux événements
  acceptés par ordre de révision du reçu, `Enter` puis `WorkResult`. Ce dernier
  inclut la fin physique de l’agent. L’entrée contient `{"orders":3}` dans `resources.input.value`.
- La projection donne le verdict `succeeded`. Le résultat durable de l’agent
  contient le rapport `Orders today: 3.` dans `results.report`. Ce scénario
  vérifie le texte soumis sans créer de fichier.
- La même requête de projection, avec l’identité, la source et l’instantané
  valides de A, renvoie `NOT_FOUND` sur une seconde base initialisée dans B.
  Le test choisit lui-même la base. En 0D, vérifier que l’hôte sélectionne
  l’espace à partir de l’identité autorisée et refuse aussi l’accès à une
  ressource sous l’autre racine. L’isolation système reste à qualifier.

## Appelants locaux

| Parcours | Points de passage |
| --- | --- |
| Manuel | [ArchitectLaunchDialog](../../src/components/operate/ArchitectLaunchDialog.tsx) appelle [architectLaunch.prepare et start](../../src/services/ipc/architectLaunch.ts). Les [commandes Tauri](../../src-tauri/src/commands/agsdl_execution.rs) préparent la version puis délèguent à `start_archive` avec le réglage de dossier automatique. |
| Programmé | [schedule::start_worker](../../src-tauri/src/architect_launch/schedule.rs) réserve une occurrence et appelle `start_archive` avec celle-ci. |
| Commun aux archives | `start_archive` assemble les services Desktop. [launch_occurrence](../../src-tauri/src/architect_launch/start.rs) contrôle la version, les entrées et les autorisations, enregistre le départ via `start030::start` puis rattache l’exécution à [Engine](../../src-tauri/src/agsdl_host.rs) via `attach_committed_start`. Le test entre ici par `start::launch`, sans IPC. |
| Reprise et lecture | [Initialisation Desktop](../../src-tauri/src/lib.rs) appelle [recovery::startup](../../src-tauri/src/architect_launch/recovery.rs). Pour Operate, `execution_read_runtime_projection030` passe par [read_runtime](../../src-tauri/src/db/operate_inbox/operator_controls.rs) puis `Engine::runtime_projection`. |
| Autre source | `execution_start` et les intentions de démarrage de `execution_submit_intent` passent par [start_linked](../../src-tauri/src/agsdl_host_start_adapter030.rs) avec le contexte Git de l’espace de travail. Ce chemin est hors de la référence des archives. |

## Démonstration dans le binaire Linux

Sur Linux, sous un compte ordinaire, lancer depuis la racine du dépôt

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml -p macro-server --features reference --test reference
```

Le test exécute le vrai binaire avec la commande `reference`, sans session
graphique et avec un environnement limité à un `HOME` vide et temporaire.
Argentic emploie ce chemin pour normaliser les permissions à l’admission.
Sans `HOME` ni `USERPROFILE`, l’admission échoue avec `PERMISSION`.
L’unité Linux devra fournir un répertoire personnel privé par espace,
indépendant du profil de l’administrateur.

La commande accepte uniquement le scénario embarqué. Elle prépare deux racines
jetables, ouvre pour chacune un coffre avec une clé temporaire distincte et
utilise directement sa base migrée `data/macro.db`. Elle vérifie le refus d’une identité A associée à la racine B, exécute le
scénario une seule fois dans A et contrôle le refus de lire son résultat ou
son projet depuis B. Le test compare la sortie JSON au scénario Desktop.
La fonctionnalité Cargo `reference` active les outils de simulation Argentic.
Elle est désactivée par défaut et doit rester absente des paquets distribués.

Cette démonstration vérifie le lancement partagé après préparation synthétique.
Les deux espaces utilisent le même UID. Elle ne qualifie ni l’association
Connect, ni la séparation entre comptes Linux, ni le démarrage du service
ordinaire sous systemd. La simulation ne passe pas par la politique
d’admission du service associé.

## Résultat du lot 0D sur Ubuntu 24.04 LTS ARM64

Les deux commandes ci-dessus donnent un départ unique, les événements
`Enter` puis `WorkResult`, le verdict `succeeded` et le rapport
`Orders today: 3.`. La lecture depuis le second espace donne `NOT_FOUND`.
Le contrôle suivant ne relève ni Tauri ni WebView dans les dépendances
normales et de compilation du serveur.

```sh
cargo tree --locked --offline --manifest-path src-tauri/Cargo.toml -p macro-server -e normal,build,features
```

Les deux scénarios ARM64 passent aussi sur la branche locale qui utilise
Argentic `30bdfa2`. La comparaison porte toujours sur le même rapport
synthétique. Elle ne sollicite aucun fournisseur externe.

## Résultats sur Ubuntu 24.04.5 LTS x86-64

Le 26 décembre 2026, la référence Desktop et le contrôle de la paire
archive-réglages ont réussi avec Macro `9a828744a` et Argentic `25cba5eb8`.
Les exécutables ont été compilés pour x86-64 sur ARM64 puis exécutés sur
un processeur x86-64. Les [six parcours avec IPC](desktop-session.md#recette-linux-avec-ipc-natif)
ont aussi réussi avec WebKitGTK 2.52.6, Xvfb et un trousseau jetable.

Le premier passage avec `d10115573` exigeait encore une copie du projet au
chemin de compilation. Le test embarque désormais le manifeste AGSDL et le
scénario. Les deux tests Rust sont passés sans accès au dépôt lors d’un
essai isolé sous QEMU. Le passage natif a ensuite réussi avec le lanceur
`--prebuilt` du dépôt et sans lien vers le répertoire de compilation.

### Essais antérieurs

Avec Macro `9bc2fad53` et Argentic `eda18da2`, la référence serveur passe en
2,65 secondes. Le scénario vérifie un départ unique, les événements `Enter`
puis `WorkResult`, le verdict `succeeded`, le rapport `Orders today: 3.` et le
refus `NOT_FOUND` depuis le second espace. L’arbre des dépendances du serveur
ne contient ni Tauri ni WebView. Les sept tests de déploiement MCP passent aussi.

Sur cette révision, le test de référence Desktop n’a pas démarré. Avec Rust 1.95.0, un seul
processus de compilation et les informations de débogage désactivées, la
compilation a saturé les 2 200 Mio de RAM et 1 450 Mio de mémoire d’échange
du conteneur. Elle a été interrompue manuellement.

Sur la révision `75cffe97a` avec Argentic `30bdfa2` chargé depuis son archive
Git locale, la référence serveur passe en 3,00 secondes. Elle retrouve le
rapport attendu et le refus `NOT_FOUND` depuis le second espace. Le contrôle
des dépendances ne trouve ni Tauri ni WebView.

Sur la révision `91dea074`, avec Rust 1.95.0 dans un conteneur Ubuntu, le
scénario serveur passe en 6,16 secondes. Le départ unique, les événements,
le verdict, le rapport et le refus depuis l’autre espace correspondent à la
référence ARM64. Le contrôle des dépendances ne trouve ni Tauri ni WebView.
Les deux compilations Desktop ont été interrompues avant le test. Même
avec un seul processus et sans informations de débogage, le conteneur a
atteint ses 2 200 Mio de mémoire et utilisé 894 Mio de swap. Ce résultat
porte uniquement sur le serveur et précède la nouvelle révision d’Argentic.
