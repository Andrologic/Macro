# Macro — Feuille de route

## Version publiée

La [version 0.1.8](https://github.com/Andrologic/Macro/releases/tag/v0.1.8) du 30 septembre 2026 appartient au cycle de développement logiciel assisté. Son [README](https://github.com/Andrologic/Macro/blob/v0.1.8/README.md) décrit le parcours de cette époque. Les versions antérieures figurent dans le [journal des changements](../CHANGELOG.md).

## Changements intégrés depuis 0.1.8

Repères dans l’[historique de main](https://github.com/Andrologic/Macro/compare/v0.1.8...e885d3fbe). Ces fusions ne constituent pas une publication.

| Fusions | Résultat observable |
| --- | --- |
| #43 et #44 | Bibliothèque Architect, versions et supervision dans Operate à la place du parcours Implement. |
| #51 à #53 | Entrées déclarées, contrat AgSDL 0.5.0 et exemples de démonstration. |
| #56, #57 et #61 | Cartes d’exécution dans Operate et intégration du harness Argentic par défaut. |
| #58 à #60 | Saisie privée, ajustements de conversation et association d’un onglet Chrome dans Operate. |
| #62 et #63 | Projets de démonstration partagés, retrait de la recherche intégrée et sélection du contexte et des outils par conversation. |

La [spécification fonctionnelle](functional-spec.md) décrit les parcours et l’[architecture technique](technical-architecture.md) identifie les composants qui les portent.

## Cible et qualification

Le [cahier des charges](agentic-systems.md) reste la référence pour les décisions produit. Son découpage initial précède les fusions ci-dessus. Pour qualifier une livraison, vérifier notamment le passage du brouillon à une version, le lancement avec entrées déclarées, la reprise des programmations et l’isolation du contexte entre conversations. Le [protocole de vérification](agents/getting-started.md) précise les preuves à recueillir.

Le [cahier des charges de Macro Server](macro-server.md) prévoit trois étapes,
sans date de livraison annoncée.

1. Installer Macro Server en une commande sur Linux et l’administrer depuis
   Macro Desktop. Les serveurs personnels restent privés et utilisent les
   fournisseurs d’IA du propriétaire. Seuls les serveurs autorisés par
   l’exploitant de Macro accueillent des invités avec Macro AI. Chacun
   connecte ses services dans son espace, déploie ses systèmes depuis
   Architect et suit ses propres tâches dans Operate, à la demande ou
   une fois par jour.
2. Ajouter les déclenchements par événement, la mémoire entre exécutions,
   les conversations durables et les décisions depuis un appareil mobile.
3. Proposer l’hébergement géré par Macro en libre-service et permettre
   de migrer un déploiement dans les deux sens.

Le transfert de fichiers vers une exécution distante et la place de marché de
systèmes restent des objectifs ultérieurs.

---

<details>
<summary>Annexe historique — consulter les anciennes descriptions et décisions</summary>

Les mentions « actuel », « cible » et les priorités ci-dessous se rapportent à leur époque. Pour le produit intégré, se reporter aux sections précédentes.

## 3. État actuel synthétique

Point d'état du 22 octobre 2026, fondé sur `develop` au commit `2f3dd1d3`.
La version déclarée par `package.json` et `src-tauri/Cargo.toml` est `0.1.8`.
La configuration Tauri reprend la version de `package.json`.
[Macro 0.1.8](https://github.com/Andrologic/Macro/releases/tag/v0.1.8) a été
publiée le 30 septembre 2026. Le tag `v0.1.8` désigne le commit `9ee0b9b5`.
Le code intégré depuis ce tag conserve la même version déclarée ; sa présence
dans la branche de développement ne signifie pas qu'une nouvelle release a
été publiée. Le [changelog](../CHANGELOG.md) décrit les versions livrées.

L'état ci-dessous décrit le code intégré à cette base. Les mentions de socle
stabilisé concernent les workflows desktop décrits ; elles ne valent pas
qualification des paquets ni du canal de mises à jour de ce code postérieur
à la release. Les réserves sont précisées en section 3.2.

L'application dispose déjà d'une base solide :

- shell desktop React + Tauri fonctionnel
- modes `Architect`, `Implement`, `Chat` déjà présents
- gestion de plans côté Architect déjà avancée
- pipeline Git et metadata déjà bien amorcé
- tâches, review et commit déjà présents côté Implement
- socle desktop `Architect -> Implement -> Review -> Commit -> validation finale de plan` maintenant stabilisé
- catalogue de tâches `Implement` maintenant capable d'agréger plusieurs plans exécutables et plusieurs branches cibles côté desktop
- filtres par plan et prise en charge des tâches hors plan maintenant présents dans la file de tâches
- résumés de plans `Implement` maintenant fiables pour les filtres et la validation quand plusieurs plans vivants coexistent
- review Implement multi-dépôts maintenant explicite dans la file et dans la review, avec progression dépôt par dépôt et complétion unifiée de la tâche
- lifecycle des plans maintenant robuste sur le socle desktop local-first
- sync `@macro` maintenant structurée avec états exploitables, actions explicites et erreurs remontées proprement
- merge conflicts pilotés par Macro maintenant détectés, bloqués en fail-closed et traités via un workflow assisté de résolution et reprise
- questionnaires à choix rapides et réponses libres présents dans les conversations
- notifications in-app et desktop configurables par catégorie, avec repli in-app lorsque le runtime desktop n'est pas disponible
- démarrage manuel des tâches autonomes avec progression visible et reprise sûre après échec
- recherche locale compacte dans les listes Architect, Implement et Chat
- brouillons de composer persistants par conversation ou tâche
- références communes AgSDL, skills et fichiers avec identité stable, brouillons et messages conservés à travers l’envoi, le replay et le redémarrage
- visualisation AgSDL des tâches liées par identifiant exact, sans création ni exécution de tâches par le document
- tâches directes Git et édition directe des projets sans Git, avec checkpoints internes pour la review
- contrats de domaine et adaptateurs de composition présents, avec extraction des workflows Chat, Tasks et Plans hors des stores
- registres internes de vues, raccourcis et réglages présents, avec chargement différé des panneaux
- contrats IPC générés et contrôles de frontières entre domaines présents
- fondation headless expérimentale présente dans le code, sans capacité produit exposée

En revanche, le produit cible n'est pas encore atteint sur plusieurs axes critiques :

- expérience Implement encore partiellement inachevée
- automatisation et orchestration encore à fiabiliser
- articulation desktop / remote / mobile encore incomplète
- expérience multi-plan et multi-projet encore à consolider de bout en bout

### 3.1 Repère historique du 5 septembre 2026, périmètre de la 0.1.4

La boucle d'attention desktop est livrée dans la version `0.1.4`.
Les notifications et la file « À traiter » ramènent aux demandes en attente.
Le périmètre est figé sur le code intégré au commit `22c16fea`. La branche
locale `release/0.1.4` conserve le jalon de stabilisation. Le tag immuable
`v0.1.4` pointe sur le commit `156c067a`. Ce périmètre constitue un repère
historique ; la version déclarée courante est désormais `0.1.8`. Les évolutions
intégrées depuis ce repère sont décrites dans l'état courant ci-dessus.

Écarts résolus dans le code :

- notifications des questionnaires, approbations et reviews lorsque leur contexte n'est pas au premier plan, avec destination conservée dans le centre après redémarrage
- filtre « À traiter » persistant, combiné au projet et à la recherche
- approbations interrompues restaurées comme demandes à reprendre dans un nouveau tour ou à ignorer, sans restaurer les droits de session
- attente utilisateur distincte des blocages de tâche et de dépendance
- prochaine action de review indiquée d'après les données chargées, avec retour vers la review lorsque la complétion reste à vérifier
- contexte de la tâche active, filtres persistants et accès aux projets depuis Implement
- états vides Architect adaptés aux plans disponibles et aux droits de modification
- dimensions des icônes de projet et traductions françaises corrigées

Le kernel distant public, la supervision mobile, les comptes, la synchronisation
connectée, un système de plugins, l'édition complète des fichiers en review et
une nouvelle politique de merge automatique restent hors périmètre de la
`0.1.4`.

### 3.2 Stabilisation et qualification au 22 octobre 2026

Le [bilan de sécurité](security-validation-2026-10-22.md) documente les
corrections intégrées à cette base et leur validation automatisée. Les
contrôles Linux et les huit tests natifs de récupération sur Windows et
macOS réussissent dans l'exécution CI qui y est référencée. Ce bilan porte
sur le code postérieur à la release 0.1.8.

Les essais d'installation, de mise à jour valide, de refus d'une signature
invalide et de rétrogradation avec décision native dans une application
installée restent non effectués. Les paquets signés de test appropriés
manquaient ; aucun poste Windows n'était disponible pour ces essais.
Les signatures sont vérifiées sur fixtures et la récupération native est
testée, mais ces contrôles ne remplacent pas les parcours sur application
installée. La publication de la 0.1.8 ne qualifie pas ces corrections
postérieures.



### 3.3 Stabilisation desktop intégrée sur develop

Le chantier de stabilisation desktop est intégré localement à `develop`
par le commit `0dad2a36`. Les corrections couvrent le transport et la reprise
des conversations, la finalisation des plans, la création et la restauration
des tâches, l'historique, la navigation entre projets, les dialogues, le MCP,
la revue, les actions Git et les textes français.

Les audits indépendants et les parcours ciblés sur un profil QA synthétique
ont été validés avant intégration. Le contrôle frontend a réussi sur le
candidat `e43477a4`, dont les sources frontend sont identiques au candidat
final `6b518c8d`. Ce dernier a aussi passé les contrôles natifs avec Rust 1.95,
les vérifications des contrats générés et la recette du binaire QA reconstruit.
L'arbre intégré est identique au candidat final qualifié.

Cette validation porte sur les critères convenus du chantier. Elle ne prouve
pas la disparition de tout dépassement de délai Git : le diagnostic conserve
maintenant les causes d'inspection et le statut déjà obtenu. Elle ne garantit
pas non plus un précontrôle de divergence avant chaque Pull lorsque les
compteurs affichés sont périmés.

### 3.4 AgSDL, Pilot et Connect à cette base

Au point historique du 22 octobre 2026, la base `2f3dd1d3` ne contenait
ni l'éditeur AgSDL ni les parcours Macro Pilot et Macro Connect.

Le code courant contient désormais le [visualisateur et l'éditeur AgSDL](agsdl-editor.md)
et le [moteur résident](agsdl-engine-architecture.md), avec les profils
[Codex natif](agsdl-codex-native.md) et [Claude contrôlé](agsdl-claude-controlled.md)
explicitement sélectionnés. Leur présence ne vaut ni nouvelle release publiée
ni qualification des paquets. Les limites et les contrôles propres à ces
parcours figurent dans le [bilan de qualification AgSDL](agsdl-qualification.md).
Macro Pilot et Macro Connect ne sont pas déclarés livrés.

La ligne publique 0.1 reste desktop local-first. Le kernel headless est un
[prototype expérimental](../HEADLESS.md) ; la supervision mobile, les comptes
applicatifs et les abonnements restent des objectifs futurs.

### 3.5 Incréments de développement suivants

La suite comprend la visibilité des messages en attente et leur retrait sûr, la lisibilité des tâches et dépendances, le contraste des descriptions et la qualification Windows. Ces travaux ne constituent pas une nouvelle version publiée.

---

## 4. Écarts principaux par domaine

### 4.1 Cadrage produit et documentation

État attendu :
- un socle documentaire court, propre et non redondant
- une spécification fonctionnelle de référence
- une architecture technique de référence
- une roadmap exploitable

État livré pour 0.1 :
- le socle documentaire actif est recentré sur `functional-spec.md`, `technical-architecture.md` et `roadmap.md`
- les anciens documents obsolètes et redondants ont été retirés
- les documents actifs constituent l'unique source de vérité

### 4.2 Mode Architect

État attendu :
- création et gestion fluide de plusieurs plans
- conversation et stratégie bien liées à chaque plan
- structuration prédictive fiable
- validation automatique propre vers branches et worktrees

État à consolider :
- cleanup complet des structures lorsque des plans sont supprimés ou abandonnés
- robustesse multi-plans parallèles
- lisibilité du mode Architect quand plusieurs plans coexistent

État consolidé en `0.1.4` :
- états vides adaptés aux plans disponibles et aux droits de modification

### 4.3 Mode Implement

État attendu :
- file de tâches claire, filtrable et fiable
- démarrage manuel des tâches clair et fiable
- questions IA rapides à traiter
- review de fin de tâche ergonomique
- commits et intégration bien verrouillés

État déjà consolidé :
- démarrage manuel des tâches, avec progression de leur préparation
- questionnaires à réponses suggérées ou libres
- dérivation et agrégation de tâches depuis plusieurs plans exécutables côté desktop
- catalogue/backend de listing des tâches maintenant découplé du seul plan actif et d'une seule branche cible
- filtrage de la file par plan
- résumés de plans maintenant cohérents pour les filtres et la validation quand plusieurs plans vivent en parallèle
- support des tâches hors plan dans la file et dans le cycle de complétion
- meilleur rattachement des tâches multi-projets au projet courant
- review multi-dépôts côté Implement maintenant lisible dans la file et dans la review
- navigation explicite dépôt par dépôt, commits distincts par dépôt et complétion de tâche unifiée
- verrouillage des états fantômes entre review, commit par dépôt et complétion finale
- file « À traiter », reprise des approbations interrompues et prochaine action de review en `0.1.4`
- contexte de tâche, filtres persistants et gestion des projets accessibles dans Implement

État à consolider :
- UX de la review et de l'édition ciblée
- articulation claire entre review de tâche, commit, validation finale de plan et merge
- comportement global du mode quand plusieurs plans et plusieurs projets sont actifs en même temps

### 4.4 Review et édition ciblée

État déjà présent :
- chargement du contenu et brouillon éditable dans la review pour les fichiers éligibles
- sauvegarde du brouillon avec contrôle de révision du fichier

État attendu :
- review principalement en lecture
- possibilité d'ajuster rapidement les modifications de l'IA
- chargement progressif de contexte puis du fichier complet si besoin

État à consolider :
- couverture des fichiers éligibles à l'édition
- expérience de correction manuelle dans les diffs
- ergonomie de validation du code après retouche

### 4.5 Git, plans et metadata

État attendu :
- workflow Git stable autour des plans, branches de feature, branche de base et `@macro`
- worktrees fiables
- metadata auditables et synchronisables
- conflicts metadata et merge conflicts techniques traités proprement

État déjà consolidé :
- finalisation, suppression logique et cleanup des plans maintenant préflightés et rejouables
- cleanup fiable des branches et worktrees de plan et de tâche
- sync `@macro` maintenant exposée comme `clean / pending / failed / conflict` avec diagnostics structurés
- actions explicites `commit / pull / push` pour `@macro` maintenant disponibles côté UI/store
- erreurs de divergence, remote manquant, upstream manquant, auth absente, réseau et conflit maintenant mieux remontées
- duplication cohérente de la metadata de plan sur chaque dépôt impliqué pour les plans multi-projets
- lecture, restauration, archivage, suppression et sync metadata des plans multi-projets maintenant découplées d'un `projectId` unique
- divergence entre copies metadata d'un même plan maintenant détectée en fail-closed avec réparation explicite
- merge conflicts de finalisation de plan et de sync `@macro` maintenant détectés avant mutation avec diagnostic par dépôt, aide IA et reprise explicite

État à consolider :
- la phase cœur Git/metadata n'a plus de blocage critique côté desktop local-first
- les prochains gains structurants sur ce domaine passent surtout par l'expérience multi-projet premium côté Implement et review

### 4.6 Multi-projet

État attendu :
- groupes de projets natifs
- exécution cohérente sur plusieurs dépôts
- vision partagée du contexte
- commits distincts par projet mais validation fonctionnelle unifiée

État déjà consolidé :
- review Implement multi-dépôts maintenant explicite dans les parcours quotidiens
- progression et prochaine action attendue maintenant visibles pour les tâches multi-projets actives
- commits par dépôt maintenant mieux exposés sans perdre la complétion unifiée de la tâche
- catalogue Implement maintenant global à l'échelle du contexte desktop local-first, avec coexistence cohérente de plusieurs plans vivants et des tâches hors plan

État à consolider :
- lisibilité UX du multi-projet
- gestion de bout en bout des tâches qui touchent plusieurs projets
- clarté globale des filtres, de la review et de la navigation

### 4.7 Mode Chat

État attendu :
- mode simple, léger, local
- historique conversationnel local
- pièces jointes par conversation
- outils web et MCP configurables

État à consolider :
- simplification assumée du mode
- séparation nette avec le mode Implement
- politique d'outils clairement exposée à l'utilisateur

### 4.8 Notifications et supervision distante

État attendu :
- notifications desktop
- notifications mobiles
- demandes d'attention claires
- réponses rapides depuis mobile

État déjà consolidé :
- notifications in-app et desktop disponibles
- préférences locales par catégorie et par canal
- repli vers l'in-app lorsque les notifications bureau ne sont pas supportées
- notifications reliées aux questionnaires, approbations et reviews, avec navigation persistante dans le centre
- reprise explicite des approbations interrompues après redémarrage

État à consolider :
- protocole d'échange entre exécution et client mobile
- définition de la supervision distante comme expérience produit complète

### 4.9 Kernel distant

État attendu :
- exécution continue sans GUI
- reprise entre desktop, laptop et mobile
- accès distant stable au workspace et aux outils
- base pour les offres serveur dédié ou hébergé

État à consolider :
- enrichissement de l'API headless
- sécurisation et session utilisateur
- orchestration d'exécution longue durée
- articulation produit entre machine locale, serveur personnel et infrastructure hébergée

### 4.10 Comptes et abonnement

État attendu :
- authentification utilisateur
- liaison avec mobile
- synchronisation de certaines préférences
- éventuels modes d'abonnement

État à consolider :
- fonctionnalité encore à introduire réellement dans le produit
- frontières entre cœur local-first et services comptes à formaliser

---

## 5. Chantiers prioritaires

### 5.1 Repère historique, boucle d'attention desktop intégrée en 0.1.4

Ce bilan concerne le périmètre publié le 5 septembre 2026. Les réserves de
qualification du code postérieur à la 0.1.8 figurent en section 3.2.
Les écarts de notification, de restauration des approbations et de filtrage
sont résolus dans le code de la 0.1.4. Les contrôles locaux et les parcours Tauri
vérifiés passent. Les paquets multiplateformes, leurs empreintes et les cinq
manifestes publics du canal stable sont validés. Une reprise complète avec un
fournisseur IA réel reste à exercer en complément des tests automatisés.
Les évolutions suivantes portent sur
l'ergonomie de review et la supervision distante.

### 5.2 Priorité 2 - Rendre le multi-projet réellement premium

Objectif :
- faire du multi-projet une vraie force du produit plutôt qu'une capacité partielle

Chantiers :
- clarifier la structure groupe / projet / plan / tâche
- améliorer la lisibilité de la progression et des commits par dépôt
- mieux articuler finalisation de plan, review et navigation quand plusieurs plans restent actifs en parallèle

### 5.3 Priorité 3 - Fiabiliser l'autonomie assistée

Objectif :
- rendre l'IA capable d'avancer longtemps sans dégrader la qualité de supervision

Chantiers :
- gestion claire des points de blocage
- exécution test/build observable et interprétable

### 5.4 Priorité 4 - Introduire la supervision distante

Objectif :
- permettre la poursuite du travail hors du poste principal

Chantiers :
- socle de supervision mobile ensuite
- protocoles de questions/réponses à distance
- review et validation à distance

### 5.5 Priorité 5 - Industrialiser le kernel distant

Objectif :
- transformer le kernel headless en brique produit stable

Chantiers :
- enrichir l'API headless
- fiabiliser l'exécution distante
- gérer l'authentification et la sécurisation
- préparer les scénarios serveur personnel et hébergé

### 5.6 Priorité 6 - Introduire le compte utilisateur et la monétisation

Objectif :
- ouvrir la voie au produit connecté sans casser le cœur local-first

Chantiers :
- authentification
- synchronisation sélective de préférences
- liaison mobile
- modèles d'abonnement

---

## 6. Séquence de livraison recommandée

### Phase 0 - Assainissement documentaire

Livrables :
- `functional-spec.md`
- `technical-architecture.md`
- `roadmap.md`
- retrait des anciens documents non référencés

Critère de sortie :
- la documentation de référence devient claire et non superposée

État :
- phase livrée pour 0.1
- l'ancienne spécification API mobile / remote a été retirée de l'archive pour éviter une lecture contractuelle

### Phase 1 - Cœur Architect / Implement stable

Livrables :
- plans parallèles bien tenus
- dérivation de tâches fiable, y compris sur plusieurs plans exécutables côté desktop
- review de tâche exploitable
- commits robustes
- validation finale de plan robuste

Critère de sortie :
- un utilisateur peut livrer un plan complet sur desktop sans bricolage majeur

État :
- socle documentaire de référence assaini et anciens doublons retirés
- socle desktop local-first considéré comme stabilisé
- les prochaines évolutions doivent préserver les contrats déjà posés du flow Implement

### Phase 2 - Git flow et metadata robustes

Livrables :
- nettoyage robuste des branches et worktrees
- sync `@macro` fiable avec diagnostics et actions explicites
- lifecycle complet des plans sur le socle desktop local-first
- résolution assistée des merge conflicts pilotés par Macro

Critère de sortie :
- l'infrastructure Git de Macro est suffisamment fiable pour du travail long cours

État :
- phase considérée comme livrée sur le socle desktop local-first
- finalisation, suppression logique, cleanup, preflights et sync `@macro` maintenant robustes
- cohérence metadata par projet maintenant livrée pour les plans multi-projets côté desktop local-first
- merge conflicts pilotés par Macro maintenant détectés, bloqués en fail-closed et traitables via un workflow assisté avec reprise explicite
- les prochaines évolutions prioritaires basculent sur l'expérience multi-projet premium

### Phase 3 - Expérience multi-projet premium

Livrables :
- UX multi-projet lisible
- tâches multi-projets bien gérées
- filtres par plan et par projet complets
- intégration cohérente des commits par dépôt

Critère de sortie :
- le multi-projet devient un vrai avantage produit visible

État :
- tranche `review multi-projet premium côté Implement` considérée comme livrée sur le socle desktop local-first
- tranche `catalogue global multi-plan / multi-projet côté Implement` considérée comme livrée sur le socle desktop local-first
- la file de tâches et la review exposent maintenant les dépôts impliqués, la progression dépôt par dépôt et la prochaine action attendue
- commits distincts par dépôt et complétion unifiée de la tâche maintenant tenus sans états fantômes dans le flow Implement stabilisé
- le catalogue charge maintenant tous les plans exécutables pertinents sans dépendre du seul plan actif ni d'une seule branche cible
- la synthèse de plans, la file de tâches et les filtres restent maintenant cohérents quand plusieurs plans vivants coexistent dans un même groupe, sans régression sur les tâches hors plan
- le prochain verrou majeur de la phase redevient la lisibilité UX du multi-projet et l'articulation review / finalisation quand plusieurs plans restent actifs

Tranche livrée dans la `0.1.4` :
- contexte de tâche active, filtres persistants et accès à la gestion des projets
- file « À traiter » et prochaine action de review pour un ou plusieurs dépôts

L'ergonomie globale de review et de finalisation multi-plan reste à consolider.

### Phase 4 - Automatisation et supervision

Livrables :
- notifications des questionnaires, approbations et reviews
- retour vers la bonne action depuis chaque demande d'attention
- restauration des demandes en attente après redémarrage
- prochaine action de review et progression multi-dépôts explicites

Critère de sortie :
- l'utilisateur peut laisser Macro avancer puis reprendre la main efficacement

État :
- le démarrage manuel, les questionnaires et le système de notifications desktop sont livrés
- les notifications, la navigation persistante, la reprise des approbations interrompues et la file « À traiter » sont livrées en `0.1.4`
- le bilan de la release `0.1.4` du 5 septembre 2026 indique la publication multiplateforme et la validation des cinq manifestes stables publics ; une reprise complète avec un fournisseur IA réel reste à exercer en complément des tests automatisés
- ce repère historique ne lève pas les réserves de qualification du code postérieur à la `0.1.8` décrites en section 3.2

### Phase 5 - Remote kernel et mobile supervision

Livrables :
- API headless élargie
- supervision distante fiable
- première intégration mobile utile pour Implement
- exécution continue entre plusieurs machines

Critère de sortie :
- Macro n'est plus lié à un unique poste allumé en permanence

### Phase 6 - Comptes, sync et offres connectées

Livrables :
- authentification
- liaison compte / mobile / serveur
- synchronisation sélective
- base des offres abonnement

Critère de sortie :
- le produit connecté existe sans fragiliser le cœur desktop local-first

---

## 7. Décisions produit encore à verrouiller

Les sujets suivants doivent rester visibles tant qu'ils ne sont pas totalement figés :

- niveau exact d'autonomie acceptable dans le mode Implement
- UX précise de la review et de l'édition manuelle
- politique exacte de merge automatique
- modélisation définitive des tâches hors plan
- profondeur fonctionnelle du mobile à la V1
- frontière entre exécution locale, serveur personnel et hébergement Macro
- niveau de synchronisation associé au compte utilisateur

---

## 8. Anti-objectifs de la roadmap

La roadmap ne doit pas devenir :

- une copie de la spécification fonctionnelle
- un inventaire de tickets trop fins
- un changelog
- un document purement technique de bas niveau

Elle doit rester un outil de pilotage.

---

## 9. Règles de maintenance du document

Cette roadmap doit être mise à jour lorsque :

- une phase est terminée
- une priorité change
- un nouveau chantier majeur apparaît
- une décision produit ferme un sujet ouvert

Chaque entrée importante de roadmap doit pouvoir être reliée à :

- une exigence de `docs/functional-spec.md`
- un impact sur `docs/technical-architecture.md`

Lorsqu'un chantier est livré, son état doit être mis à jour plutôt que laissé implicite.

</details>
