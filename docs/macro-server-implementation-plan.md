# Plan de réalisation de Macro Server

Le [cahier des charges](macro-server.md)
définit le comportement attendu et les [scénarios de recette](macro-server.md#ordre-de-réalisation-et-critères-de-recette).
Les lots 0 à 5 sont des **jalons de validation**. Les quatre vagues ci-dessous
organisent le travail en parallèle. Une tâche devient disponible dès que ses
prérequis sont intégrés. Les autres tâches de sa vague peuvent encore être
en cours.

## État des preuves au 26 décembre 2026

La [préproduction locale de Macro `abb53ccb4`](macro-server/recette-parcours-personnel.md#préproduction-locale-de-macro-abb53ccb4)
intègre les changements d’Argentic et du service de comptes sur des branches
locales. Connect publie les droits du poste pour sa session. Desktop distingue
un retrait confirmé, un droit insuffisant et une panne. Sur ARM64, le paquet
signé pour la recette a passé les neuf scénarios et l’essai de la commande
d’installation. Une VM x86-64 émulée a vérifié les signatures et installé le
nouveau paquet issu d’une compilation croisée. Les 27 tests du service lancés
dans cette VM ont réussi. Les résultats natifs x86-64 ci-dessous concernent
la campagne précédente.

L’ouverture du service exige encore un [hôte de préproduction dédié](../services/macro-connect/ops/preproduction.md),
une origine HTTPS et une application GitHub de recette avec Device Flow.
La [distribution officielle](macro-server/distribution.md) exige également
des révisions de Macro et d’Argentic intégrées à leurs branches publiques
et vérifiables sans identifiants. Les essais locaux utilisent une clé jetable.

### Campagne native de Macro `156f1dac6`

La [recette du parcours personnel](macro-server/recette-parcours-personnel.md)
vérifie l’ouverture du déploiement exact, l’accord avant un départ et la lecture
du rapport dans Operate. L’essai utilise le relais local et deux services
d’inférence locaux. Le [cahier des charges de Connect](macro-server/cahier-des-charges-connect.md)
précise les décisions et les essais sur comptes réels encore nécessaires.
La [distribution de recette](macro-server/installation.md#distribution-de-recette-du-26-décembre-2026)
réunit les paquets natifs ARM64 et x86-64 de Macro `156f1dac6` sous un
manifeste signé avec une clé jetable. Sur chaque architecture, les
**855 contrôles** des neuf scénarios ont réussi dans des VM Ubuntu 24.04 sous KVM.
Les 94 contrôles de la commande signée ont également réussi, dont 90 communs
avec le scénario Connect. La [fiche de distribution](macro-server/distribution.md)
a été contrôlée hors ligne sur les huit fichiers de cette recette. La clé,
le canal de confiance, les origines et la conservation de la version officielle
restent à approuver avant signature et publication.

Les [six parcours de Desktop avec IPC](macro-server/desktop-session.md#recette-linux-avec-ipc-natif)
et deux références Rust passent sur ARM64 et x86-64. Le [parcours avec le
programme de comptes et Nginx](macro-server/desktop-session.md#essai-avec-le-service-de-comptes-et-nginx)
passe sur ARM64 avec une session ouverte par Desktop, GitHub simulé et deux
services locaux d’inférence. Dans une [VM avec systemd](../services/macro-connect/ops/README.md#reprise-après-une-panne),
une suppression en attente a été transmise au redémarrage sans affecter l’autre
compte. Sur ARM64, la [recette avec le paquet signé](../dev/macro-server/system-test/account-lifecycle.md)
a vérifié les droits sans mandat et la purge après confirmation, en avançant
l’horloge de la VM. La recette avec des comptes réels sur deux réseaux reste
à effectuer.

### État des preuves au 25 décembre 2026

La [revue du parcours personnel](macro-server/revue-parcours-personnel.md)
suit dix étapes, de l’installation à la récupération d’un accès. Elle distingue
les corrections possibles dans Desktop, la distribution à préparer et les
essais qui exigent un compte Connect réel.

**Les paquets ARM64 et x86-64 de Macro `c6249d90b` avec Argentic `25cba5eb` ont passé
[855 contrôles chacun](macro-server/installation.md#commandes-sous-systemd-sur-arm64-et-x86-64).**
Le service installé refuse la publication sans accord exact pour la commande.
Après accord et lancement explicite, la commande s’exécute en lecture seule.
Le scénario mixte associant commande et appel MCP direct a réussi dans les
[tests de déploiement](../src-tauri/crates/macro-server/tests/deployment/mcp_steps.rs).

**Les paquets de Macro `d552757aa` ont passé 840 contrôles par architecture.**
Les neuf scénarios ont été exécutés séparément sur [ARM64](macro-server/installation.md#recette-consolidée-arm64).
Sur [x86-64](macro-server/installation.md#recette-consolidée-x86-64), le service,
Connect, les rapports et la résilience ont aussi réussi en une seule exécution.
Les 89 contrôles Connect ont réussi sur les deux architectures.
Ils couvrent notamment la récupération des reçus après redémarrage, la
révocation d’un mandat hors ligne et le [retrait d’un compte](macro-server/connect.md#retrait-confirmé-par-connect)
pendant un travail, confirmé sans commande locale. L’appel de
`confirm-account-deletion` par le vrai service de comptes et sa source de statut ont passé
[23 contrôles locaux](../services/macro-connect/README.md#identité). La révision `ca85c8d33` du service de comptes
reste à fusionner dans `develop` puis à déployer.
Le parcours utilise le canal de Desktop et les deux implémentations HPKE.
Les comptes Connect et les services de modèles restent simulés. La validation
avec les services réels et la diffusion du paquet restent ouvertes.

Après correction de deux courses dans le banc, une VM ARM64 a validé 90 contrôles
Connect avec un paquet de développement. Le contrôle ajouté vérifie la présence
du déploiement dans Operate avant la panne simulée. La cause des deux échecs
intermittents initiaux et des interruptions avec le code 143 reste à confirmer.

**Connexions MCP personnelles.** Le [banc MCP](../dev/macro-server/mcp-live/README.md)
a lu les catalogues publics de Microsoft Learn, Cloudflare Docs et AWS Knowledge.
Un agent a effectué une recherche sur Microsoft Learn. Le renouvellement et le
retrait d’accès ont été exercés avec une autorité OAuth locale indépendante.
Pour Notion, Linear et Stripe, la vérification s’arrête aux métadonnées de connexion.
Aucun compte tiers réel n’a été autorisé.

| Lot | Preuve obtenue | À vérifier avant validation |
| --- | --- | --- |
| 0 | [Même scénario Desktop et serveur](macro-server/reference.md) sur ARM64 et x86-64, refus entre espaces et dépendances graphiques exclues du serveur. Les [deux références Rust et six scénarios IPC](macro-server/desktop-session.md#recette-linux-avec-ipc-natif) passent sur les deux architectures. Sur x86-64, compilation croisée puis exécution native. | La fenêtre WebKitGTK de test couvre les appels Tauri. Le parcours dans l’application complète avec un compte réel reste à éprouver. |
| 1 | [Service installé](macro-server/connect.md#recette-du-service-sous-systemd) sur ARM64, 103 contrôles, dont l’association, les échanges chiffrés, la configuration de deux fournisseurs et de MCP, le renouvellement d’une clé, la mise à jour et le redémarrage. [Desktop](macro-server/desktop-session.md) fournit le canal TypeScript et la clé de l’appareil en Rust. Les [réglages](macro-server/providers-setup.md) gèrent les fournisseurs, le modèle par défaut et les clés du coffre. Une seconde VM a passé 55 contrôles lors d’une relance séparée avec le même paquet. Après redémarrage du service, elle vérifie les rapports avec le modèle par défaut puis avec le modèle imposé par la version. Les deux modèles sont simulés sur la boucle locale. Sur [x86-64](macro-server/installation.md#service-installé-et-mise-à-jour), les 158 contrôles des deux VM ont réussi avec le canal de Desktop sur `ceb0d2952`, puis sur `9bc2fad53` avec Argentic `eda18da2`. Sur x86-64, la [recette Connect](macro-server/installation.md#recette-x86-64) de `c116de746` a réussi 89 contrôles sans lien temporaire pour les schémas. La recette du service a passé 113 contrôles. Sur `9e32acb98`, les 89 contrôles Connect ont de nouveau réussi, sans refus de renouvellement dans le journal. | Parcourir l’interface avec un vrai compte Connect. |
| 2 | [Publication et lancement](macro-server/engine.md) d’une version personnelle avec un fournisseur de test. Lecture des archives Desktop par IPC. Sur ARM64, le relais HTTPS local perd les réponses de confirmation, de création d’horaire, de lancement et de révocation. Les clients retrouvent les reçus. Avec un modèle explicite puis avec le choix par défaut, chaque essai aboutit à une seule exécution manuelle, avec deux déclarations de fournisseurs distinctes et sans départ après révocation. La VM vérifie la suspension et la reprise avec conservation de l’échéance, le refus du lancement pendant la suspension et le retour au mode manuel. Operate identifie le travail qui continuera après révocation si l’appareil a le droit de le lire. Un client Operate sans journal relit le déploiement, l’horaire et le rapport depuis le serveur. Sur une exécution active, Operate récupère le reçu perdu de l’arrêt et le moteur confirme une seule demande. Operate accepte aussi une approbation binaire produite par une version publiée et récupère le reçu perdu sans deuxième décision. Pour une [question synthétique](../dev/macro-server/relay/README.md), Operate retrouve le reçu de refus après une perte de réponse sans réémettre la commande. Avec une question émise par un serveur MCP local, Argentic refuse un texte trop court puis accepte une seule fois la réponse d’Operate. Le reçu retrouvé est `applied`. Le banc démarre lui-même cette exécution et transmet la réponse au moteur. Avec Argentic `eda18da2`, un [test serveur](macro-server/mcp.md#limites-dargentic) lance aussi une version publiée en lecture seule et traite sa réponse via `SpaceControls`. La répétition de la commande restitue le reçu sans deuxième réponse au service MCP. Un [parcours des vues Desktop](macro-server/desktop-session.md#vérification) répond à une question texte, corrige un texte refusé et retrouve les reçus perdus après réouverture, avec le relais local et une instance simulée. | Rejouer les questions depuis l’interface Desktop avec Connect sur les deux architectures. |
| 3 | Départs Argentic à 8 h à Paris depuis UTC, y compris au changement d’heure. Sur ARM64 et x86-64, le service installé produit un rapport quotidien pendant une coupure du relais local. Après reconnexion, un seul nouveau rapport apparaît et la prochaine échéance est dans le futur. Sur le relais HTTPS local, Operate récupère le reçu perdu de création d’horaire. Après synchronisation, la boucle renouvelle le mandat. Avec une preuve distincte du relais local, un rapport démarre hors ligne plus de 24 heures après l’association. Sans preuve, le planificateur refuse le départ. Révoquer avant la première échéance empêche tout départ. Révoquer après un premier rapport produit hors ligne bloque le départ suivant dès la synchronisation, sans rattrapage. Le producteur Rust et [Connect local](../services/macro-connect/README.md#statut-du-compte-sans-desktop) ont renouvelé les droits pendant trois semaines simulées sans Desktop, avec une source de statut fictive. La [recette locale](../services/macro-connect/README.md#rapports-quotidiens-sans-desktop) vérifie 20 rapports quotidiens du moteur sans doublon avec un modèle simulé, puis le refus des départs après expiration et après révocation. Le [paquet installé en VM](../dev/macro-server/system-test/account-lifecycle.md) a renouvelé ses droits sans mandat ni Desktop. La panne du service de comptes a conservé la date antérieure, même après redémarrage. | Vérifier le renouvellement avec la source de statut déployée et une durée réelle supérieure à 24 heures. |
| 4 | [Sauvegarde et restauration hors ligne](macro-server/spaces.md), rapprochement des reçus et essais d’interruption. Sur ARM64 et [x86-64](macro-server/installation.md#recette-x86-64), la mise à jour en VM avec le service hôte réel et des espaces témoins a passé 214 contrôles par architecture puis 215 sur ARM64 avec le nouveau service. Le [transfert entre deux VM](macro-server/installation.md#transfert-hors-ligne-entre-deux-machines-virtuelles) a passé 59 contrôles sur chaque architecture puis 60 sur ARM64 avec le nouveau service. Après redémarrage de la cible, le travail interrompu reste en quarantaine, la commande sans reçu reste incertaine et le mandat reste révoqué. Sur le relais HTTPS local, un [espace restauré](../dev/macro-server/relay/attestations.md#restauration-entre-deux-espaces) reprend dès l’accusé signé de l’ancienne instance ou après 24 heures complètes sans accusé. Il conserve sa nouvelle identité après réouverture. Sur le [socket de l’hôte](../dev/macro-server/relay/attestations.md#remplacement-par-le-socket-de-lhôte), le vérificateur de test consulte directement le relais avant de remplacer une instance. Une répétition après perte du relais conserve la même révision. Sur la même machine de test, deux planificateurs traitent deux fois la même échéance avec des lanceurs synthétiques. Seule la cible enregistre un départ. Sur ARM64, le [service installé](macro-server/connect.md#interruptions-et-mises-à-jour-pendant-un-appel) passe 91 contrôles d’interruption et de mise à jour pendant un appel de modèle. L’horaire et la suspension sont conservés, le travail admis finit sur sa version et aucun départ n’est répété. La [recette entre deux VM associées](../dev/macro-server/relay/attestations.md#transfert-entre-deux-machines-associées) a passé 68 contrôles sur ARM64. Le relais simulé et un programme de test assurent le retrait et la reprise. Une seule machine traite chaque échéance, sans doublon au redémarrage. Sur x86-64, le paquet de `02b0eb898` a également passé les 91 contrôles de résilience et les 68 contrôles de transfert entre deux VM associées. Le [service Connect local](../services/macro-connect/README.md#retrait-et-reprise-sur-un-autre-serveur) fournit les preuves de retrait et de reprise. Le client Rust a été testé avec un adaptateur temporaire et des comptes fictifs, avec accusé puis sans accusé à la limite des 24 heures. Sur ARM64, le [transfert entre deux VM](../dev/macro-server/system-test/transfer.md) avec Connect local et les commandes `withdraw` et `resume` du paquet de `9824b9c18` a passé 68 contrôles, sans double départ après redémarrage. Sur Ubuntu 24.04 ARM64, la [restauration sur place après réinstallation](../dev/macro-server/system-test/restore.md) du paquet de `c88b95576` a passé 69 contrôles sous systemd avec Connect local, identité conservée et retrait confirmé. Aucun double départ sur les deux échéances observées. Le diagnostic et l’archivage avec conservation de l’historique ont réussi. Sur x86-64, la révision `c116de746` a passé 68 contrôles de transfert avec Connect local et 69 de restauration sur place. La [recette avec le paquet signé](../dev/macro-server/system-test/account-lifecycle.md) a vérifié le retrait puis la purge après suppression confirmée d’un compte dans une VM ARM64. | Confirmer le délai de conservation en temps réel avec le service déployé. |
| 5 | Cycle de vie local des invités et séparation entre comptes Linux dans les VM ARM64 et x86-64. Le [filtre réseau](macro-server/spaces.md) refuse la boucle locale et les adresses de l’hôte relevées au démarrage ou ajoutées à chaud en IPv4 et IPv6. Le DNS passe par un socket Unix. Le [relais de recette](../dev/macro-server/relay/attestations.md) confirme une invitation et le retrait de l’autorisation de la machine en HTTPS. Sur trois matins simulés à 8 h à Paris, deux planificateurs lancent Argentic avec le [simulateur Macro AI](macro-server/macro-ai.md). Le deuxième jour, le premier invité perd son accès pendant le dernier appel. La consommation est comptée, le rapport est écarté et le départ du lendemain est refusé. Le second invité produit ses trois rapports. Après réouverture, les rapports et mesures sont conservés sans double départ. | Le banc utilise un hôte de test et des droits injectés. Raccorder le lancement des invités dans le produit, puis vérifier les limites et la consommation auprès de Macro AI pour deux comptes distincts. |

Les preuves du paquet portent sur la révision indiquée dans la recette
d’installation. Le [relais local](../dev/macro-server/relay/README.md) et
les processus témoins permettent de reproduire les contrôles sans données
utilisateur. Les résultats d’un témoin ne qualifient pas le binaire du service.

## Répartition et ordre de travail

La répartition initiale vise environ **65 % de la charge d’implémentation
pour Opus 5.6 et 35 % pour Astra 6.3**. Opus traite en priorité les problèmes
de conception et de coordination entre services. Astra intervient sur les
migrations à comportement constant, les interfaces et la vérification des
régressions. Ce sont des hypothèses à vérifier sur Macro. La charge réelle
et les résultats priment sur le nombre de tâches attribuées.

Chaque ligne correspond à une mission indépendante. Les effectifs indiquent
le parallélisme possible sous réserve des ressources disponibles. Si les
places sont limitées, privilégier les tâches qui débloquent la prochaine
preuve, puis celles dont dépendent le plus de travaux. Les identifiants
restent attachés aux missions même si leur responsable change.

### Vague 0 — Contrats et référence locale · 4 missions

Les quatre analyses peuvent commencer ensemble sur la même révision.

| Mission | Responsable | Livrable attendu |
| --- | --- | --- |
| F1 | Opus | Frontière du moteur commun, dépendances Tauri à isoler, types Rust de l’hôte et découpage Cargo (0B, 0C). [Contrat](macro-server/engine.md). |
| F2 | Opus | Cycle de vie d’un espace, identité Linux, limites entre processus, schéma de stockage et contrat du coffre. |
| F3 | Opus | Contrats Connect pour l’association, les capacités, les droits, les reçus et la publication (1B, 2A). Exemples utilisables par Desktop. |
| F4 | Astra | Cartographie des appelants locaux et scénario AgSDL reproductible avec résultats de référence (0A). |

Le responsable de l’intégration vérifie en priorité la cohérence de F1 et
F2 sur l’identité d’espace, puis celle de F3 avec les types concernés.
Publier les contrats validés au fil de l’eau avec leurs exemples. La preuve
0D requiert uniquement le moteur extrait, un exécutable minimal et la référence
locale. Elle peut donc avancer pendant la définition du protocole distant.

### Vague 1 — Composants indépendants · 7 missions

| Mission | Responsable | Prérequis | Périmètre et première preuve |
| --- | --- | --- | --- |
| C1 | Astra | F1, F4, contexte d’espace de F2 | Extraire le lancement commun, adapter Desktop et comparer le résultat local à F4. |
| C2 | Opus | F1, F2 | Fournir d’abord le binaire minimal pour 0D, puis l’installation Linux et systemd (1A). |
| C3 | Opus | F2 | Séparer SQLite, clés et coffre par espace. Vérifier la réouverture et le verrou exclusif (1A). |
| C4 | Opus | F3, interface de F1 | Implémenter les échanges Connect, le producteur Rust et les contrôles par instance (1B). |
| C5 | Opus | F1, F2, mandat de F3 | Détacher le planificateur et tester les échéances avec une horloge contrôlée (3A). |
| C6 | Astra | Association de F3 | Construire les paramètres Desktop et le parcours d’association sur les réponses simulées de F3 (1C). |
| C7 | Astra | Publication de F3 | Préparer la confirmation dans Architect et tester le refus d’une capacité absente (2C). |

Dès que C1 et le binaire minimal de C2 sont disponibles, exécuter 0D.
Si la preuve échoue, corriger le couplage avant de généraliser l’extraction.
Les essais indépendants restent exploitables. Valider 1C avec C1 à C4, C6 et le parcours MCP d’I6
sans attendre la programmation ou la fin du travail sur Architect.

### Vague 2 — Intégrations fonctionnelles · 6 missions

| Mission | Responsable | Prérequis | Périmètre et preuve |
| --- | --- | --- | --- |
| I1 | Opus | 0D, C3, C4 | Publier et exécuter une version côté serveur (2B). Avec C7 et I5, vérifier la perte d’un reçu. |
| I2 | Opus | C2, C3, C4 | Isoler les processus invités, traiter les invitations et les retraits individuels (5A, 5B). |
| I3 | Opus | C3, C4, contrat de service Macro AI | Gérer l’accès de service et les quotas persistants avec deux identités de test (5A, 5B). |
| I4 | Opus | C3, C5 | Implémenter sauvegarde, reprise et restauration (4A). Rejouer les pannes avec I1 dès sa disponibilité. |
| I5 | Astra | F3, F4 | Intégrer le catalogue AgSDL et Operate sur les exemples, puis raccorder C4, I1 et C5 (2C, 3B, 4B). |
| I6 | Astra | C6, contrat du coffre de C3 | Intégrer les connexions MCP privées et l’administration des invitations. Vérifier le retrait avec I2 (1C, 5B). |

I5 peut commencer sur des exemples pendant la vague 1. I2 et I3 peuvent
progresser séparément jusqu’à la recette commune des invités. Les dépendances
externes sont suivies dès F3. Une simulation ne valide aucun parcours distant.

### Vague 3 — Qualification croisée · 4 missions

| Mission | Responsable | Déclencheur et preuve |
| --- | --- | --- |
| Q1 | Astra | Dès le premier changement Rust critique d’Opus, vérifier les contrats, les contrôles d’accès, les reçus et les cas d’échec. |
| Q2 | Opus | Dès C1, comparer les migrations d’Astra à la référence locale, puis relire les intégrations Desktop et leurs permissions. |
| Q3 | Astra | Dès C6 ou C7, vérifier les parcours et régressions Desktop, puis rejouer les scénarios réels des lots 1 à 5. |
| Q4 | Opus | Dès C2 et C3, tester les redémarrages et l’isolation sur les deux architectures, puis les pannes et restaurations avec I2 à I4. |

Q3 et Q4 reviennent à des agents distincts des auteurs des composants testés.
Pour chaque changement critique, Q1 ou Q2 assure la relecture par l’autre
modèle avant intégration. Rejouer les preuves concernées après correction.

## Coordination et intégration

- Créer un worktree et une branche par agent d’implémentation à partir d’une
  révision contenant ses prérequis. Préciser le périmètre de fichiers, les
  contrats consommés, les tests attendus et les exclusions dans chaque mission.
- Confier les manifestes Cargo, le verrou de dépendances et les types Rust
  partagés à F1, les migrations SQLite à C3 et les schémas Connect à F3.
  Toute évolution commune passe par le responsable concerné. Publier la
  révision du contrat avant de mettre à jour ses consommateurs.
- Pour chaque livraison, joindre le commit, les commandes de test, leurs
  résultats et les limites observées. Le responsable de l’intégration examine
  le diff, arbitre les interfaces, intègre les changements validés et rejoue
  les tests communs sur la révision assemblée.
- Dès la première vague, relever par mission le délai jusqu’à la première
  preuve, les corrections après revue, les régressions, les écarts au contrat,
  la qualité des tests et les ressources consommées lorsqu’elles sont mesurables.
  Comparer des travaux de difficulté voisine en distinguant l’attente externe
  du temps de réalisation. Réaffecter les tâches disponibles selon ces résultats.

## Critères des six jalons

### Lot 0 — Première démonstration

1. **Astra · 0A.** Choisir un système AgSDL minimal avec des entrées synthétiques
   et une réponse déterministe. Sur le parcours local, relever les événements
   attendus, l’état final et le contenu du rapport. Prévoir aussi un refus
   d’accès à une ressource d’un autre espace. Ce scénario sert aux deux hôtes.
2. **Opus · 0B.** En parallèle, inventorier les dépendances du
   [lancement](../src-tauri/src/architect_launch/start.rs) et de
   [l’hôte Argentic](../src-tauri/src/agsdl_host.rs). Dans le
   [workspace Cargo](../src-tauri/Cargo.toml), définir comment séparer le moteur commun et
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

### Lot 1 — Machine personnelle

- **1A · Opus.** Produire un paquet signé par architecture pour
  Ubuntu 24.04 LTS. Installer une unité systemd par espace avec une identité
  sans privilèges, une racine privée et un verrou exclusif. Séparer base,
  journaux, clés Connect et coffre. Vérifier le confinement avec les politiques
  système actives et refuser le démarrage d’un second processus sur le même espace.
- **1B · Opus.** Étendre les [contrats v2](../contracts/macro-pilot/v2/)
  sans casser les clients existants. Prévoir des exemples acceptés et refusés
  par capacité. Découpler le [producteur Connect](../src-tauri/src/connect/runtime.rs)
  de Tauri et vérifier comment livrer le codec avec le service. Conserver une
  seule commande d’installation. Associer l’instance au compte et à sa clé.
- **1C · Intégration.** Tester l’association et le renouvellement des secrets
  depuis Desktop sur les deux architectures. Redémarrer sans session graphique,
  utiliser deux fournisseurs et lire un service MCP HTTP. Vérifier que le relais
  ne reçoit aucun contenu privé en clair. Le test vise un serveur personnel.

Dès F3, valider avec le relais externe les capacités, les reçus et les droits
par instance. Préparer avec Macro AI l’autorisation de service du lot 5.
Des simulations permettent de développer les adaptateurs, mais la validation
de chaque lot distant exige un échange avec les services concernés.

### Lot 2 — Déploiement et exécution

- **2A · Opus.** Définir la publication d’une version indépendamment du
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

### Lot 3 — Rapport quotidien

- **3A · Opus.** Détacher la boucle du [planificateur](../src-tauri/src/architect_launch/schedule.rs)
  de l’application. Injecter une horloge et utiliser le fuseau IANA enregistré
  par Desktop. Contrôler le mandat avant de réserver une échéance. Enregistrer
  les motifs des départs manqués sans les rattraper.
- **3B · Astra.** Afficher la prochaine échéance, le dernier état confirmé
  et les révocations en attente. Tester à 8 h Paris sur un serveur UTC,
  y compris au changement d’heure. Couper Connect, tester juste avant et à
  24 heures de la dernière validation, puis révoquer avant reconnexion.
  Aucun renouvellement ne doit précéder le contrôle des révocations.

### Lot 4 — Exploitation et reprise

- **4A · Opus.** Tester les mises à jour et l’arrêt brutal de part et d’autre
  de la validation SQLite. Rapprocher les reçus avant de relancer le planificateur.
  Respecter les [limites de reprise](../src-tauri/src/architect_launch/recovery.rs)
  notamment en présence d’agents ou de secrets MCP. Signaler les interruptions
  sans répéter d’effet incertain. Rejouer les [tests de programmation](../src-tauri/src/architect_launch/schedule/tests.rs).
- **4B · Astra.** Tester la perte du flux d’événements, la resynchronisation,
  le changement de compte et les commandes visant une ancienne révision.
  Avec Opus, restaurer sur une seconde machine, réassocier ses accès et
  vérifier que la première ne peut plus exécuter le même horaire.

### Lot 5 — Bêta sur invitation

- **5A · Opus.** Distinguer autorisation de la machine, invitation nominative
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
