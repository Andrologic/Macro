# Frontière du moteur commun

**État : contrat F1.** Les types et le découpage Cargo existent et sont testés.
Le lancement reste dans Macro Desktop jusqu’à C1. `macro-server` ne lance encore
aucun système. Voir le [cahier des charges](../macro-server.md) et le
[plan](../macro-server-implementation-plan.md).

## Découpage Cargo

| Paquet | Rôle |
| --- | --- |
| `macro` (`src-tauri/`) | Application Desktop, commandes IPC et adaptateur Tauri. |
| [`macro-engine`](../../src-tauri/crates/macro-engine/src/lib.rs) | Frontière d’hôte, puis lancement commun après C1. Ne dépend ni de Tauri ni de `macro`. |
| [`macro-server`](../../src-tauri/crates/macro-server/src/main.rs) | Hôte Linux en cours de réalisation (C2). `space --space-id <id> --root <chemin>` vérifie l’identité et les dossiers de l’espace, puis quitte avec le code 69 tant que C1 et C3 ne sont pas raccordés. |

Les trois paquets partagent `Cargo.lock` et la révision Argentic déclarée dans
`[workspace.dependencies]`. Sans option `-p`, Cargo continue de cibler Desktop.

Sous Linux, exécuter ces tests avec un compte ordinaire (UID différent de 0).
Le serveur refuse de démarrer un espace sous root avant de vérifier ses dossiers.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-engine -p macro-server
```

Un test inspecte les dépendances résolues de `macro-server` pour la plateforme
courante et refuse Tauri, WebView, GTK et le paquet Desktop.

## Interface

- **`SpaceId`** est l’identité opaque d’un espace, associé à une seule instance
  Connect. Elle suit le format `opaqueId` de Connect (8 à 128 caractères).
  Elle ne donne aucun droit. Seul le [type strict du serveur](spaces.md#identités)
  peut servir à nommer un dossier Linux.
- **`PrivateRoot`** ouvre un dossier existant désigné par un chemin absolu,
  sans emplacement par défaut ni création. `resolve_existing` refuse les chemins
  et les liens symboliques qui en sortent. Une ressource absente et une ressource
  extérieure donnent la même erreur.
- **`Space`** réunit l’identité et les racines. Desktop conserve ses deux
  emplacements actuels avec `with_engine_root`, qui désigne sa racine de configuration.
- **`EngineHost`** fournit les services d’un seul espace. `host_context` les
  assemble en `HostContext` Argentic.

| Contexte convenu en 0C | Fourni par |
| --- | --- |
| Identité et racine privée | `EngineHost::space` |
| Autorisations | `policy`, avec les droits capturés au lancement ou à la reprise dans `PolicyCapture` |
| Accès au modèle | `argentic_adapter`, et `codex_auth_file` si l’hôte l’autorise explicitement |
| Accès réseau | `network` |
| Destination des événements | `events`. Le journal Argentic reste la source de l’état des exécutions. |
| Version | Argument de chaque lancement, à extraire avec `VersionInput` en C1 |

Les erreurs du moteur gardent le type `EngineFailure` d’Argentic. Sans interface
pour y répondre, une demande d’accès privé est indisponible par défaut.

## Planificateur

Le module [`schedule`](../../src-tauri/crates/macro-engine/src/schedule/mod.rs)
décide des départs d’un espace sans dépendre de Tauri ni de SQLite. L’hôte fournit
trois services à `Planner`.

| Service | Responsabilité |
| --- | --- |
| `Clock` | Heure courante. `SystemClock` lit celle de la machine. |
| `ScheduleStore` | Horaires, mandats, réservations et résultats dans une transaction exclusive (**C3**). |
| `DepartureLauncher` | Admission d’une exécution, sans attendre sa fin (**C1**). |

- **Réservation.** Un passage lit l’heure, enregistre la plus grande observée,
  contrôle le mandat, puis réserve ou refuse chaque échéance dans la même
  transaction. Une échéance traitée n’est jamais relancée.
- **Admission.** La transaction qui crée l’exécution appelle `authorize_departure`,
  puis lie l’exécution à la réservation. Une révocation, une expiration, une
  suspension ou une mise à jour survenue pendant la préparation annule le départ,
  tout comme une exécution déjà liée. Le lanceur transmet l’`ObservedClock` reçue.
  Elle garde l’heure lue malgré l’annulation de la transaction, et le règlement
  qui suit l’enregistre.
- **Fuseau.** `Timing` conserve le nom IANA et l’heure locale convenue. Une ligne
  Desktop sans fuseau est refusée. La base IANA est incluse dans le binaire et
  évolue avec lui.
- **Retard.** Une échéance antérieure au démarrage du planificateur, ou réservée
  plus de 60 secondes après l’heure prévue, est manquée. Des échéances manquées
  consécutives forment un seul enregistrement avec la première et la dernière date.
- **Reprise.** Une réservation sans résultat devient `Started` si une exécution
  lui est liée, sinon `Interrupted`.

| Motif | Code |
| --- | --- |
| Déploiement suspendu | `deployment_suspended` |
| Serveur arrêté ou en veille | `schedule_missed` |
| Déploiement encore actif | `deployment_busy` |
| Espace invité déjà occupé | `space_busy` |
| Mandat | `mandate_missing`, `mandate_invalid`, `mandate_scope`, `mandate_revoked`, `mandate_expired`, `clock_untrusted` |

Si l’horloge a avancé par erreur puis été corrigée, les départs restent refusés
jusqu’à ce qu’elle rattrape la plus grande heure enregistrée. `TickReport` signale
cet état avec `clock_untrusted`.

## Dépendances à isoler

| Couplage actuel | Destination |
| --- | --- |
| [`start_archive`](../../src-tauri/src/commands/agsdl_execution.rs) lit `HostState`, `ConfigManager`, `AiState` et le dossier de données dans `AppHandle` | **C1.** Garder cette lecture dans l’adaptateur Desktop. |
| [`start.rs`](../../src-tauri/src/architect_launch/start.rs) n’importe pas Tauri, mais dépend de `ConfigManager` pour les racines, les droits, les modèles et les changements MCP | **C1.** Passer par `EngineHost`. |
| [`agsdl_runtime_adapter.rs`](../../src-tauri/src/agsdl_runtime_adapter.rs) lit `ARGENTIC_HARNESS_CONFIG` et `ARGENTIC_CODEX_AUTH_FILE` dans l’environnement | **C1.** Garder ces replis dans l’hôte Desktop. Le serveur ne doit pas en hériter. |
| Le même fichier et [`mcp.rs`](../../src-tauri/src/architect_launch/mcp.rs) appellent `commands::web_fetch` et `commands::mcp` | **C1.** Sortir le transport et le contrôle des adresses des modules de commandes. |
| [`private_access.rs`](../../src-tauri/src/architect_launch/private_access.rs) mêle demandes d’accès, commandes IPC et émission vers la fenêtre | **C1.** Émettre `HostEvent::PrivateAccessChanged` et garder l’IPC dans Desktop. |
| [`agsdl_host_action_approval030.rs`](../../src-tauri/src/agsdl_host_action_approval030.rs) mêle la politique des archives et celle liée à `AppHandle` | **C1.** Extraire `ArchiveActionPolicy030`. |
| [`VersionInput`](../../src-tauri/src/architect_launch.rs) lit la bibliothèque Architect et ses tables SQLite | **C1**, puis I1 pour le catalogue de la cible. |
| [`secrets`](../../src-tauri/src/secrets/) utilise le trousseau du système et `tauri::async_runtime` | **F2 et C3.** Fournir un coffre par espace. |
| [`schedule.rs`](../../src-tauri/src/architect_launch/schedule.rs) démarre sa boucle avec `AppHandle` et l’exécuteur Tauri | **C5.** Le serveur utilise le [planificateur commun](#planificateur). Desktop garde sa boucle, son fuseau local et ses règles de rattrapage. |

[`agsdl_host.rs`](../../src-tauri/src/agsdl_host.rs) est déjà un simple alias du
moteur Argentic, sans dépendance à Tauri.

## Limites et points à confirmer

- Le [contrat des espaces](spaces.md) définit les identités serveur, les
  permissions, le verrou et le coffre. C1 choisit l’identité locale non publiée
  du Desktop non associé.
- `PrivateRoot` contrôle un chemin à un instant donné. Il ne confine ni les
  agents ni les sous-processus et ne remplace pas l’isolation Linux.
- `EngineHost` ne couvre pas encore les secrets MCP, le catalogue de versions
  ni l’horloge, fournie séparément au planificateur. C1 peut l’étendre avec F1 si
  l’extraction révèle un autre besoin.
- La CI native teste les deux paquets séparément de Desktop.
