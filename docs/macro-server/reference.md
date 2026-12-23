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
