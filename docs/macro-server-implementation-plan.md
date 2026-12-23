# Plan de réalisation de Macro Server

**État initial** — Les six lots sont à réaliser. Le [cahier des charges](macro-server.md)
définit le comportement attendu et les [scénarios de recette](macro-server.md#ordre-de-réalisation-et-critères-de-recette).
La première décision de poursuite intervient après la démonstration du lot 0.

## Répartition et ordre de travail

Opus prend en charge le moteur Rust, le service Linux et la persistance.
Astra prend en charge les contrats Connect, le pilotage Desktop et les
intégrations distantes. Chaque lot se termine par un test commun. Le responsable
de l’intégration vérifie les preuves et les régressions locales avant de passer
au suivant. Cette répartition décrit le travail prévu.

| Lot | Opus | Astra | Condition de passage |
| --- | --- | --- | --- |
| 0. Fondations | Extraire un chemin d’exécution autonome. | Définir les échanges avec l’hôte et le scénario de référence Desktop. | Même résultat observable dans les deux hôtes, sans dépendance graphique côté serveur. |
| 1. Serveur personnel | Installer le service et ouvrir le coffre de l’espace au démarrage. | Associer la machine et gérer les fournisseurs depuis Desktop. | Deux modèles utilisables après redémarrage sans session graphique. |
| 2. Déploiement manuel | Recevoir, vérifier et activer une version, exécuter les commandes. | Publier depuis Architect, suivre et piloter depuis Operate. | Une publication et un lancement uniques malgré la perte des reçus. |
| 3. Autonomie | Planifier et appliquer le mandat persistant. | Présenter les échéances, décisions et résultats après reconnexion. | Rapport du jour à 8 h, poste éteint. |
| 4. Exploitation | Mettre à jour, sauvegarder, restaurer et purger. | Réconcilier droits, commandes et événements. | Aucun double départ après restauration ou reconnexion. |
| 5. Invitations | Isoler les processus et appliquer les limites par espace. | Gérer les invitations, les accès Macro AI et leur retrait. | Deux comptes utilisent le même système sans accès croisé. |

## Lot 0 — Première démonstration

1. **Astra · 0A.** Choisir un système AgSDL minimal avec des entrées synthétiques
   et une réponse déterministe. Sur le parcours local, relever les événements
   attendus, l’état final et le contenu du rapport. Prévoir aussi un refus
   d’accès à une ressource d’un autre espace. Ce scénario sert aux deux hôtes.
2. **Opus · 0B.** En parallèle, inventorier les dépendances du
   [lancement](../src-tauri/src/architect_launch/start.rs) et de
   [l’hôte Argentic](../src-tauri/src/agsdl_host.rs). Dans le
   [workspace Cargo](../src-tauri/Cargo.toml), séparer le moteur commun et
   le binaire serveur. Garder les commandes IPC dans l’adaptateur Desktop.
   Conserver la révision Argentic du dépôt pour comparer les résultats.
3. **Ensemble · 0C.** Avant de modifier les appelants, convenir du contexte
   minimal transmis par l’hôte (identité de l’espace, racine privée, version,
   autorisations, accès au modèle et destination des événements). Opus possède
   les types Rust communs et le manifeste Cargo. Astra adapte le scénario
   Desktop à ces types. Une seule implémentation lance le système.
4. **Intégration · 0D.** Exécuter le scénario sur Linux sans session graphique,
   sans relais et sans fournisseur réel, puis sur Desktop. Comparer les
   résultats en ignorant dates et identifiants générés. Vérifier le refus
   entre deux racines et inspecter les dépendances du binaire serveur pour
   exclure Tauri et WebView. Consigner la cible testée, les commandes, les
   résultats et les écarts. Cette preuve ne qualifie ni le coffre après
   redémarrage ni l’isolation système complète.

Si le moteur exige encore l’application graphique, localiser le couplage et
le supprimer avant le lot 1. Ne pas dupliquer le moteur pour contourner ce point.

## Lot 1 — Machine personnelle

- **1A · Opus, après 0D.** Produire un paquet signé par architecture pour
  Ubuntu 24.04 LTS. Installer une unité systemd par espace avec une identité
  sans privilèges, une racine privée et un verrou exclusif. Séparer base,
  journaux, clés Connect et coffre. Vérifier le confinement avec les politiques
  système actives et refuser le démarrage d’un second processus sur le même espace.
- **1B · Astra, en parallèle de 1A.** Étendre les [contrats v2](../contracts/macro-pilot/v2/)
  sans casser les clients existants. Prévoir des exemples acceptés et refusés
  par capacité. Découpler le [producteur Connect](../src-tauri/src/connect/runtime.rs)
  de Tauri et vérifier comment livrer le codec avec le service. Conserver une
  seule commande d’installation. Associer l’instance au compte et à sa clé.
- **1C · Intégration.** Tester l’association et le renouvellement des secrets
  depuis Desktop sur les deux architectures. Redémarrer sans session graphique,
  utiliser deux fournisseurs et lire un service MCP HTTP. Vérifier que le relais
  ne reçoit aucun contenu privé en clair. Le test vise un serveur personnel.

Dès 1B, valider avec le relais externe les capacités, les reçus et les droits
par instance. Préparer avec Macro AI l’autorisation de service du lot 5.
Des simulations permettent de développer les adaptateurs, mais la validation
de chaque lot distant exige un échange avec les services concernés.

## Lot 2 — Déploiement et exécution

- **2A · Astra.** Définir la publication d’une version indépendamment du
  [transfert de conversations](../contracts/macro-pilot/v2/transfer-transit/contract.md).
  Partager entre les deux hôtes des exemples d’archive segmentée, d’identifiant
  d’opération, de plan vérifié, de révision et de reçu. Refuser la réutilisation
  d’un identifiant avec des paramètres différents.
- **2B · Opus, après 2A.** Vérifier l’archive, les droits et les capacités.
  Activer la révision confirmée sans lancement et sans horaire. Conserver
  le reçu pour une nouvelle tentative et purger les transferts abandonnés.
- **2C · Astra, en parallèle de 2B.** Présenter le plan dans
  [Architect](../src/stores/useArchitectLaunchStore.ts). Le
  [catalogue Pilot](../src/services/macroPilot/desktopTaskCatalog.ts) exclut
  actuellement AgSDL. N’exposer les actions que sur les instances compatibles.
  Dans [Operate](../src/services/operateInboxModel.ts), distinguer lancement,
  réponse, approbation et arrêt. Tester une interruption à chaque étape et
  vérifier que la bibliothèque locale reste disponible.

## Lot 3 — Rapport quotidien

- **3A · Opus.** Détacher la boucle du [planificateur](../src-tauri/src/architect_launch/schedule.rs)
  de l’application. Injecter une horloge et utiliser le fuseau IANA enregistré
  par Desktop. Contrôler le mandat avant de réserver une échéance. Enregistrer
  les motifs des départs manqués sans les rattraper.
- **3B · Astra.** Afficher la prochaine échéance, le dernier état confirmé
  et les révocations en attente. Tester à 8 h Paris sur un serveur UTC,
  y compris au changement d’heure. Couper Connect, tester juste avant et à
  24 heures de la dernière validation, puis révoquer avant reconnexion.
  Aucun renouvellement ne doit précéder le contrôle des révocations.

## Lot 4 — Exploitation et reprise

- **4A · Opus.** Tester les mises à jour et l’arrêt brutal de part et d’autre
  de la validation SQLite. Rapprocher les reçus avant de relancer le planificateur.
  Respecter les [limites de reprise](../src-tauri/src/architect_launch/recovery.rs)
  notamment en présence d’agents ou de secrets MCP. Signaler les interruptions
  sans répéter d’effet incertain. Rejouer les [tests de programmation](../src-tauri/src/architect_launch/schedule/tests.rs).
- **4B · Astra.** Tester la perte du flux d’événements, la resynchronisation,
  le changement de compte et les commandes visant une ancienne révision.
  Avec Opus, restaurer sur une seconde machine, réassocier ses accès et
  vérifier que la première ne peut plus exécuter le même horaire.

## Lot 5 — Bêta sur invitation

- **5A · Astra.** Distinguer autorisation de la machine, invitation nominative
  et accès de service Macro AI par instance. Garder ce dernier séparé de
  [l’activation Desktop](../src-tauri/src/ai/macro_ai.rs). Vérifier que la
  panne de Macro AI ne déclenche aucun recours aux fournisseurs du propriétaire.
- **5B · Opus.** Appliquer les limites par invité, y compris après redémarrage.
  Exécuter deux copies du même système à 8 h avec deux comptes du même service.
  Vérifier la séparation des fichiers, connexions, rapports et notifications.
  Retirer un compte pendant son travail sans interrompre l’autre.
- **5C · Intégration.** Avant ouverture, fixer le plafond quotidien, son unité
  et son heure de renouvellement. Vérifier la consommation des revues, la
  gestion des mesures manquantes et la cohérence entre la notice et les
  journaux réels de Macro AI. Rejouer la [recette des limites](macro-server.md#recette-des-limites-de-la-bêta).
