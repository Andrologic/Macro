# Macro — Spécification fonctionnelle

## Périmètre

Cette référence décrit le code intégré à `main` jusqu’à la PR #63, après la version publiée 0.1.8. Le [journal des changements](../CHANGELOG.md) distingue les livraisons. Le [cahier des charges](agentic-systems.md) fait autorité pour la cible.

## Architect — concevoir et versionner

Un projet de la bibliothèque locale regroupe des systèmes (blueprints). Chaque système possède un brouillon modifiable et des versions numérotées. Adapter une version crée un nouveau système et conserve sa provenance.

Dans le panneau gauche d’Architect, chaque système est une ligne sélectionnable sous son projet. Sélectionner cette ligne ouvre le système et sa conversation. Le menu « Versions » dans l’en-tête du panneau droit permet de consulter le Flow du brouillon ou d’une version enregistrée. La conversation reste ouverte et les nouveaux messages s’adressent au brouillon modifiable. Une version enregistrée reste en lecture seule.

Le panneau droit permet de consulter le Flow, les composants, les ressources et l’aperçu du lancement. Cet aperçu indique ce qu’il faut préparer dans Operate et comment le dossier de travail sera choisi. Les modifications du système se demandent dans la conversation Architect. Les actions de gestion d’une version et de résolution d’un conflit de brouillon se trouvent dans le menu du système à gauche.

Le menu du système permet d’ajouter des fichiers texte UTF-8 dans le dossier `resources/` du brouillon. La vue « Ressources » affiche les documents de ce dossier et masque les fichiers qui déclarent des composants AgSDL. Une version sauvegardée contient seulement les ressources incluses dans son archive, selon les références du système.

La liste des fichiers et l’aperçu en lecture seule ont chacun leur zone de défilement. Les fichiers Markdown et les tableaux CSV ou TSV affichent un aperçu avec accès au texte brut.

## Operate — lancer et suivre

Le lanceur s’ouvre depuis Architect avec la version choisie ou depuis Operate pour choisir une version. Les projets de démonstration sont accessibles dans les deux modes. Vérifier les entrées déclarées, les ressources et le dossier de travail avant le démarrage. Deux lancements d’une même version ont chacun leur historique.

Operate permet de suivre les exécutions, de répondre aux demandes des agents et de retrouver les exécutions archivées. Chaque exécution part d’un lancement manuel.

Pour partager du contexte depuis Chrome, l’utilisateur associe explicitement un onglet à la tâche et vérifie les extraits avant leur envoi.

## Chat — gérer le contexte d’une conversation

Les conversations sont indépendantes des systèmes. Le sélecteur permet de choisir des fichiers dans un dossier. Les chemins relatifs distinguent les fichiers homonymes. Tant que l’envoi reste en attente ou échoue avant acceptation, les fichiers du brouillon restent hors du contexte de la conversation.

Chaque conversation possède ses propres réglages d’outils. La désactivation globale de Web Fetch empêche la lecture des liens. La recherche web intégrée et l’onglet Sources ont été retirés. Une demande de secret permet d’enregistrer la valeur dans le coffre.

Le [guide de démarrage](user-guide/getting-started.md) détaille le premier lancement. La [feuille de route](roadmap.md) précise les limites de cette description.

---

<details>
<summary>Annexe historique — consulter les anciennes descriptions et décisions</summary>

Les mentions « actuel », « cible » et les priorités ci-dessous se rapportent à leur époque. Pour le produit intégré, se reporter aux sections précédentes.

## 2. Positionnement du produit

### 2.1 Promesse produit

Macro est un environnement de développement qui organise le vibe-coding en transformant le développeur en architecte et pilote de l'exécution par l'IA plutôt qu'en producteur direct du code.

Utiliser Macro doit ressembler au travail d'un senior ou d'un lead technique qui briefe, coordonne et contrôle une équipe d'exécuteurs IA juniors.

### 2.2 Philosophie centrale

Macro repose sur les principes suivants :

- Le développeur est le pilote, pas le simple rédacteur du code.
- L'IA produit l'essentiel du code.
- La planification doit précéder l'exécution dès que le scope le justifie.
- Le travail doit rester auditable.
- La review est une activité de premier ordre.
- Le multi-projet est un cas natif, pas un cas limité.
- Le produit doit permettre une continuité d'exécution entre plusieurs machines et, à terme, entre desktop, mobile et environnement distant.

### 2.3 Objectif principal

Macro doit permettre à un développeur de définir le travail une fois, de le structurer clairement, de déléguer l'essentiel de l'implémentation à l'IA et de continuer à superviser l'exécution sans rester attaché à une seule machine.

---

## 3. Périmètre du produit

### 3.1 Dans le périmètre

Macro doit couvrir :

- la planification et la structuration du travail d'ingénierie
- la dérivation de tâches exécutables à partir d'un plan
- l'exécution de tâches avec assistance IA
- la review des changements avant validation finale
- la coordination de plusieurs projets reliés dans un même espace de travail
- la conservation d'une trace d'audit des plans et de l'exécution
- à terme, la poursuite de l'exécution depuis une autre machine ou depuis un flux de supervision mobile ou distant

### 3.2 Hors périmètre

Macro n'a pas vocation à être :

- un IDE générique centré sur l'écriture manuelle du code
- un remplacement des plateformes classiques de gestion de dépôt
- un simple chat généraliste sans workflow de développement
- une interface publique pour les outils internes de debug de l'application

Les trois modes visibles sont Architect, Operate et Chat.

---

## 4. Utilisateurs cibles

Macro s'adresse principalement à des développeurs qui :

- travaillent déjà avec des IA dans leur workflow
- ont besoin de plus de structure qu'un simple chat IA
- veulent superviser l'implémentation plutôt que tout coder eux-mêmes
- travaillent sur un ou plusieurs dépôts reliés
- peuvent avoir besoin de continuer la supervision loin de leur machine principale

Macro suppose que l'utilisateur agit comme un décideur technique, même lorsqu'il travaille seul.

---

## 5. Modèle fonctionnel général

### 5.0 Configuration éditable et sûre

Macro expose ses réglages durables sous forme de fichiers JSON stricts,
validables et modifiables depuis l’interface, un éditeur ou un agent. Les
réglages utilisateur et les surcharges projet sont séparés. L’interface indique
la provenance des valeurs effectives et permet de rétablir l’héritage sans
dupliquer les valeurs par défaut.

Une configuration invalide ne doit pas rendre l’application inutilisable. Le
dernier snapshot valide reste actif et le diagnostic identifie le fichier, la
propriété et la cause. Un agent ne peut pas augmenter seul ses permissions :
les changements sensibles attendent toujours une décision utilisateur locale.

Les secrets restent hors des fichiers exposés et des outils agents. Les racines
de découverte, les destinations d’installation et les permissions de skills
sont configurables, tandis que la confiance est invalidée dès que le contenu
d’une skill change.

Le contrat complet des fichiers, scopes et règles de sécurité est défini dans
`docs/configuration.md`.

### 5.1 Modèle mental principal

Dans le parcours Architect actuel, l'utilisateur décrit son intention dans une
conversation. L'IA inspecte le contexte, pose les questions nécessaires et aide
à construire un système AgSDL. L'utilisateur peut consulter le graphe, modifier
les propriétés prises en charge. L’en-tête du graphe propose « Enregistrer et
exporter », puis l’agrandissement à droite. Un seul modal regroupe la conservation
dans le projet, la création d’une copie blueprint et le téléchargement du document
AgSDL ou d’une copie Macro complète. La vue Exécutions donne accès au
moniteur 0.3 ; le contrat de consultation et d'actions est défini en section 7.1.
La création depuis un blueprint reste disponible pour un plan vide. Cette
conception ne lance pas les agents du graphe et ne crée pas de tâches Implement.

Operate affiche les instances d’agents et les exécutions AgSDL. Une demande humaine ouvre l’exécution à laquelle elle appartient. Le panneau Architect conserve le démarrage et l’arrêt du profil natif qualifié (section 7.1).

### 5.2 Unités fonctionnelles principales

Macro s'appuie sur les unités suivantes :

- workspace
- groupe de projets
- projet
- plan
- conversation
- système AgSDL et ses composants
- nœud de stratégie et branche prédictive des plans historiques
- tâche d'implémentation
- session de review

Ces unités sont définies dans la section suivante.

---

## 6. Concepts cœur

### 6.1 Workspace

Le workspace est l'environnement actif dans lequel Macro opère.

Il contient :
- un ou plusieurs groupes de projets
- un ou plusieurs projets
- l'état local de l'application
- les métadonnées nécessaires à l'audit de la planification et de l'exécution

### 6.2 Groupe de projets

Un groupe de projets est un conteneur logique permettant de travailler sur plusieurs projets reliés comme sur un seul système cohérent.

Exemples :
- une application mobile et un site web
- un frontend et un backend
- plusieurs clients plateformes pour un même produit

Le groupe est le contexte fonctionnel principal pour le travail coordonné.

### 6.3 Projet

Un projet est une codebase technique individuelle, généralement adossée à son propre dépôt.

Un projet appartient à un groupe de projets.

### 6.4 Plan

Un plan est l’unité de conception en mode Architect. Il contient une conversation
et le système AgSDL construit dans cette conversation. Les anciennes stratégies
et leurs données d’exécution restent disponibles pour la migration et le suivi
des tâches historiques.

Le système décrit des responsabilités, des instructions, des échanges et des
règles. Il peut être conçu progressivement, puis enregistré comme blueprint.
Un blueprint est une copie réutilisable contenant les éléments à adapter au
projet. L’adaptation crée une copie indépendante dans un autre plan ; elle
conserve la provenance du modèle. Pour cette étape, un système conserve une
seule conversation de conception, et les blueprints utilisent la persistance
des plans existants.

Plusieurs plans peuvent coexister pour un projet ou un groupe. Concevoir le
processus ne constitue pas son exécution. Les états historiques des plans
continuent d’être conservés ; un plan archivé reste consultable.

### 6.5 Nœud de stratégie

Les sections 6.5, 6.6 et 6.8 décrivent les plans historiques encore suivis par
Implement. Elles ne définissent pas l'exécution d'un document AgSDL.

Un nœud de stratégie est une unité de la stratégie historique d'un plan générée
par l'IA.

Un nœud peut représenter :
- une tranche fonctionnelle
- une étape technique
- un jalon de dépendance
- une unité d'exécution proche de la tâche

Les nœuds de stratégie définissent l'ordre, les dépendances et la structure d'exécution.

Un nœud peut aussi déclarer des contrats d'artefacts attendus. Ces contrats décrivent les informations critiques qu'une tâche devra produire pour ses descendantes, par exemple des résultats d'audit, une carte de migration, un contrat d'API ou un registre de risques.

### 6.6 Branche prédictive

Une branche prédictive est un artefact de planification qui représente la façon dont le travail doit être découpé dans Git pendant l'exécution.

Son but est de :
- organiser l'exécution
- maximiser le parallélisme lorsque cela reste sans risque
- conserver une branche de travail distincte par tâche exécutable
- réduire la dérive de l'IA et les changements trop volumineux

### 6.7 Tâche d'implémentation

Une tâche d'implémentation est une unité de travail exécutable. Elle peut être
autonome ou provenir de la stratégie d'un plan historique.

La tâche est l'unité suivie dans le mode Implement.

Une tâche Git terminée avec succès se conclut par un commit. Une tâche en
édition directe se conclut par l'acceptation des changements après review.

Les plans AgSDL nouvellement conçus ne produisent pas encore de tâches
Implement. Les tâches autonomes restent disponibles pour les travaux qui ne
justifient pas un plan complet.

### 6.8 Artefact de relais

Un artefact de relais est une information durable produite par une tâche issue d'un plan Architect.

Il sert à transmettre du contexte exploitable aux tâches qui dépendent directement ou indirectement de la tâche productrice.

Les artefacts de relais :
- sont rattachés à un plan et à une tâche productrice
- sont stockés dans les métadonnées `@macro`, pas dans le code source applicatif
- peuvent être déclarés à l'avance par la stratégie ou produits librement par l'agent Implement
- ne sont visibles que par la tâche productrice, ses descendantes et la tâche synthétique de finalisation du plan
- ne sont pas partagés entre tâches parallèles sans dépendance
- sont affichés dans le panneau des changements comme un sous-projet `Artifacts`, avec revue et validation metadata séparées du staging Git
- peuvent superséder un artefact hérité en créant une nouvelle version rattachée à la tâche courante, sans écraser la version parente
- restent limités en v1 à du contenu texte, Markdown ou JSON

---

## 7. Modes

Macro expose trois modes produits dans son périmètre public :

- Architect
- Operate
- Chat

Le mode `Debug` ne fait plus partie de l'application ni de la spécification fonctionnelle publique.

### 7.1 Mode Architect

Le mode Architect sert à concevoir des systèmes agentiques avec l’IA. La
conversation recueille l’intention, le contexte et les précisions ; le panneau
droit permet de comprendre le processus et d’inspecter ses composants.

L’utilisateur peut commencer de zéro, adapter un système existant ou utiliser
un blueprint. Il peut modifier localement les instructions et la configuration
prise en charge. Les changements de structure passent principalement par la
conversation. L’objectif, le contexte partagé, les règles et les informations
à compléter sont consultables dans la fiche de conception du système.
L’adaptation présente d’abord les valeurs attendues pour le projet ; la définition
de chaque champ se modifie par le chat. Après une copie, les informations manquantes
s’ouvrent dans cette fiche. La bibliothèque permet de prévisualiser le point de
départ et conserve les sources lisibles si une autre source échoue au chargement.

Les contrôles de document et les champs à compléter accompagnent la conception
progressive. Ils ne certifient pas l’exécution. Le profil 0.3 qualifié et ses refus sont décrits dans
[AgSDL 0.3](agsdl-030.md) et [Codex natif](agsdl-codex-native.md).


Trois capacités restent distinctes :
- la conception du document, décrite ci-dessous, disponible ;
- le suivi des exécutions 0.3 : l’ouverture lit seulement l’état natif, sans contrôle
  préalable, lancement ni acquittement implicite. La sélection suit uniquement
  la [règle normative de sélection initiale du run](agsdl-030.md#sélection-initiale-du-run).
  Une autre exécution peut ensuite être choisie. Tant qu’aucun contrôle n’a été
  demandé, la prise en charge s’affiche comme non vérifiée ;
- le démarrage depuis le produit, réservé à la tranche native qualifiée ;
  les capacités non qualifiées restent fermées.

Le suivi des runs conservés reste disponible après une modification du design ou
un changement de source. Une omission de provenance dans une édition ordinaire
conserve celle de la copie. Les tâches sont projetées depuis la source capturée
et le journal, indépendamment du blueprint courant. Un échec non traité ou un
état incertain dans une étape sans instance Agent garde une ligne existante du
run visible par défaut et ouvre son graphe. Le statut de l’Agent reste inchangé.
Un échec suivi par son `onError` ne maintient pas cette alerte historique. Les
lignes natives proposent la consultation du graphe, sans renommage ni activation
des anciennes tâches.

#### Visualisation AgSDL

Les nouvelles créations et les blueprints inclus utilisent [AgSDL 0.4.0](agsdl-030.md).
Une copie conserve l’édition prise en charge de son modèle. Les documents 0.1
gardent leur source, leurs annexes et leur guide. Ouvrir un document 0.2 affiche
clairement une édition non supportée ; aucune conversion ni exécution de repli
n’est effectuée. Les outils
chargent le guide de la source à la demande, avec le guide 0.4.0 pour une source
vide. Un catalogue de modèles Chat ne prouve pas la disponibilité d’un harness
natif ; sans raccord qualifié, le catalogue reste explicitement non évalué.

Les nouveaux agents des documents AgSDL 0.4 et 0.5 utilisent le harnais
Argentic par défaut. Le harnais déclaré dans chaque document détermine
l’exécution. Argentic vérifie les modèles et les capacités disponibles au
préflight. Dans le Chat de bureau, Argentic pilote les tours, les appels
d’outils et la compaction du contexte avec le fournisseur choisi dans Macro.
Les résumés restent internes. Macro conserve les approbations, les permissions
du projet et les reçus de chaque opération.

Le panneau droit Architect présente un canvas AgSDL non éditable. La conversation
conserve sa place centrale. L’agent peut modifier le document ; une modale permet
aussi de modifier le nom, les instructions et les propriétés prises en charge d’un
composant dans un plan en brouillon. Les outils et ressources modifiables restent
dans des sections repliées ; les contrats se modifient par le chat. Les références
partagées conservent leur propriétaire.
Le canvas propose une lecture de l’enchaînement ou des échanges déclarés. Des
groupes explicitement nommés peuvent être repliés, sans changer le processus.
Le canvas montre les participants, les relations déclarées, les conditions et
les étapes d’approbation. Les interfaces du système et les terminaux de fin ne
créent pas de nœuds. Le bouton de détails dans l’en-tête présente l’objectif du système et les valeurs
à compléter. Les diagnostics détaillés sont joints au chat pour analyse.
Les cartes affichent l’identité du composant. L’infobulle d’une étape affiche
son champ facultatif `description`. La modale d’un agent sépare son
prompt, ses entrées, ses sorties prévues et ses outils/connexions. Chaque échange
indique sa provenance ou ses destinataires déclarés ; les agents liés sont
prévisualisables au survol et au focus, puis consultables au clic. Un bouton de
retour permet de retrouver la fiche précédente sans quitter le graphe. Les paramètres
des moteurs et des connexions restent repliés, avec leur configuration AgSDL.
Les sorties du système se distinguent des tâches et aucun transfert n’est déduit
du seul ordre d’exécution. Le graphe conserve son espace et son zoom. Les changements manuels sont enregistrés avec un contrôle
de version ; une modification concurrente bloque l’écriture sans effacer la saisie.
Les connexions sont sélectionnables pour consulter leur nature et les transferts
explicitement déclarés, sans libellés permanents sur le canvas.
Depuis les détails d’un composant ou d’une relation, une action joint sa référence
au prochain message du chat sans modifier le texte saisi ni envoyer de message.
La sélection est visible et retirable. Si le document a changé, elle doit être
actualisée avant l’envoi. Les problèmes de validation sont rattachés aux composants
lorsqu’un emplacement fiable permet d’identifier un composant. Ils peuvent alors
être joints au chat pour préparer une correction.
Les boutons Annuler et Rétablir parcourent les modifications de la session et
enregistrent le document dans le plan en brouillon.
La revue montre les composants modifiés et permet de déplier leurs valeurs avant
et après. Un changement de modèle marque les appels de l’agent concerné ; une
simple remise en forme du document n’affiche pas de revue vide.
Le bouton d’agrandissement ouvre le visualisateur dans une modale sans modifier
la disposition des panneaux.
Les anciennes stratégies sont converties en déclarations AgSDL descriptives,
avec conservation de leurs données et affichage explicite de leurs dépendances.
L’ancienne interface de stratégie et ses outils de rédaction ne sont plus exposés.

Le moteur Implement conserve ses données historiques pour les tâches existantes.
Le parcours et les limites du visualisateur sont décrits dans
[Visualisateur AgSDL](agsdl-editor.md). Les [contrats du moteur](agsdl-engine-architecture.md)
définissent le propriétaire natif, le profil initial et les garanties. Le moteur
est intégré, mais le produit ne démarre pas encore de document tant que sa
qualification n’est pas faite.

#### Contrat produit des exécutions 0.3

Le [contrat UI/runtime 0.3](agsdl-030.md#contrat-produit-des-runs-03) définit les
actions raccordées et les DTO natifs encore manquants. Start et Stop sont
ouverts pour Codex 0.167.x sur macOS ARM64 et Linux ARM64. Sur ces deux
plateformes, Codex 0.171.0 est aussi qualifié pour le profil en lecture seule
avec une connexion au profil privé.
Les appels locaux, demandes humaines, messages en file et steer, délais,
routes parallèles, fan-outs et joins sont raccordés au superviseur natif.
Les compositions imbriquées, les erreurs locales ou du flow et les limites de
visites utilisent ce même parcours. Les capacités d'agent hors tranche restent
refusées avant lancement. Le profil fournisseur, sa plateforme, ses versions et les
propriétés demandées sont vérifiés par le natif. La validité
du document, le préflight natif et cette autorisation restent séparés. Un
catalogue Chat ou un scénario synthétique réussi ne les remplace pas.

La direction d'interface conserve navigation des plans à gauche, conversation
de conception au centre et canvas à droite. La vue dédiée « Exécutions »
présente l'historique compact et l'inspecteur de la source capturée. L'ouvrir
ne lance, ne préflight, n'acquitte et ne relance rien. Le canvas montre action
et responsable ; les joins restent de petites pastilles et les détails
techniques restent repliés.

Le verdict, le Stop demandé, l'attente de fin physique, l'arrêt confirmé,
l'incertitude et les demandes humaines sont des faits distincts. Une erreur
traitée, un call d'issue `failed` ou un quorum `missed` ne deviennent pas un
échec global déduit par l'UI. Chaque visite d'une étape reste inspectable par
son activation native, avec instances, groupes, chemins et diagnostics connus.

Start et livraison queue/steer réutilisent une intention durable et le même
reçu après navigation. Une réponse humaine distingue choix du flow avec
commentaire, permission d'action, plan et question attestée. Sa soumission ne
signifie ni décision ni consommation. Un conflit conserve le brouillon et
provoque une relecture ; un double envoi ne crée pas de second travail. Stop
doit rester disponible pendant ces attentes. Une perte d'acquittement ou de
host garde l'état incertain jusqu'à réconciliation native, sans replay
automatique. Les capacités encore sans DTO attesté restent indisponibles.

### 7.2 Mode Operate

Sans sélection dans Operate, le centre propose « Lancer un blueprint ». Depuis Architect, « Lancer » ouvre la préparation sur la version choisie ou propose d’enregistrer le brouillon modifié. Dans Operate, la dernière version du système choisi est proposée. Un écran regroupe le projet d’exécution éventuel, les champs requis et les vérifications. Le récapitulatif dépliable permet de modifier la version, le nom proposé et le dossier. Les autorisations demandent un accord explicite si nécessaire. Le nom et le projet choisi sont enregistrés avec l’exécution. Depuis Architect, le projet d’exécution est initialement vide. La préparation reste dans l’éditeur et le passage à Operate se fait au démarrage effectif.

Chaque lancement manuel crée par défaut un sous-dossier dans « Documents/Macro ». Les paramètres généraux permettent de modifier le dossier parent. Depuis le récapitulatif, l’utilisateur peut choisir un autre dossier pour cette exécution. Après un lancement manuel, l’exécution s’ouvre automatiquement. Si l’utilisateur a changé de conversation ou de mode pendant le démarrage, une notification propose « Voir l’exécution ».

La colonne « Tâches » réunit les conversations de toutes les exécutions et les tâches classiques. Chaque instance d’agent a sa propre carte. Une question ou une approbation fait remonter cette carte dans la liste. Une demande sans instance et un résultat à lire restent directement accessibles. Pendant le suivi d’une exécution, les tâches en cours remontent dans la liste. Une demande assortie d’une échéance reste prioritaire.

Sélectionner une carte ouvre sa conversation au centre et laisse la liste en place. « Par exécution » permet d’isoler une exécution depuis les filtres ou le menu d’une carte. Une fois le panneau fermé, chaque filtre actif peut être retiré au-dessus de la liste sans fermer le fil ouvert. Dans le panneau, « Effacer les filtres » conserve la recherche. Le bouton « Graphe » du chat ou le menu de la carte affiche le graphe à la demande. Une étape qui a utilisé plusieurs instances permet de choisir le passage à relire.

Operate, Architect et Chat partagent le rendu des messages. Le fil présente les échanges et résultats fournis par le moteur. La saisie libre dépend de l’instance et de l’état de l’exécution. Les questions, les approbations et les demandes privées emploient leurs contrôles dédiés. Changer de fil conserve les brouillons ordinaires et la position de lecture pendant la session. Une saisie privée reste dans son formulaire.

La demande de décision apparaît comme un message dans le fil. Les choix et le commentaire occupent la zone de réponse habituelle en bas de la conversation. Aucune option n’est présélectionnée. L’utilisateur peut ajouter un commentaire et changer de choix avant de confirmer. Dans le commentaire, Entrée insère un saut de ligne. Seul le bouton de confirmation envoie la réponse. Une fois la réponse traitée, le fil distingue la décision enregistrée du statut de l’exécution. Quand une seule décision sans agent associé reste à prendre, une tâche terminée peut ouvrir cette demande directement.

Quand une tâche classique est sélectionnée, le panneau droit redimensionnable ouvre les vues à la demande. Chaque tâche retrouve ses onglets pendant la session. « Fichiers » s’active si un dossier de travail est accessible et ouvre chaque fichier dans son propre onglet de lecture. « Modifications » nécessite aussi un dépôt ou un point de restauration exploitable. « Navigateur » peut ouvrir plusieurs pages dans des onglets distincts. « Terminal » s’active si la tâche peut utiliser le terminal et dispose d’un dossier de projet accessible en écriture. Chaque terminal est un onglet direct, au même niveau que les pages web. Avec plusieurs projets, le menu d’ajout propose un terminal par projet. Fermer l’onglet ferme le terminal ; changer d’onglet ou masquer le panneau le laisse tourner. Le chat reste visible au centre.

Quand une exécution est sélectionnée, le premier onglet, « Exécution », est permanent et montre le graphe et le suivi. Le bouton d’ajout ouvre à côté les fichiers de l’exécution, des terminaux et des pages web, chacun dans son onglet. « Fichiers » montre en lecture seule ce que les agents ont produit dans le dossier de travail. Un fichier s’ouvre dans son propre onglet, avec une mise en forme pour le Markdown. « Ouvrir le dossier » affiche le dossier dans le gestionnaire de fichiers, notamment pour les formats sans aperçu. Un terminal s’ouvre dans le dossier de travail de cette exécution, même terminée. Chaque exécution garde ses propres onglets. Supprimer l’exécution ferme ses terminaux et ses pages. L’envoi d’un extrait de page ou l’accès de l’agent à une page restent réservés aux tâches classiques. Une exécution distante ou sans dossier local conservé n’a ni fichiers ni terminal. Si le dossier a disparu, Macro l’indique.

Dans l’application de bureau, « Navigateur » charge les pages HTTPS et les prévisualisations HTTP en boucle locale dans une vue web isolée. Chaque onglet possède son historique, son titre, une recherche dans la page et une commande de copie de l’adresse. Changer de tâche ou masquer le panneau garde les pages en mémoire. L’utilisateur peut décharger une page après confirmation, puis recharger son adresse. Fermer un onglet, supprimer sa tâche ou recharger Macro libère la vue. Les demandes de nouvelle fenêtre nécessitent un choix explicite. Les téléchargements passent par le navigateur externe.

Cliquer sur un lien de serveur local dans le terminal d’Operate ouvre une prévisualisation dans la même tâche. L’utilisateur peut agrandir le navigateur, puis retrouver la largeur du panneau. Les formats téléphone, tablette et bureau permettent de vérifier les dimensions et l’orientation de la page. Ils conservent le moteur du navigateur courant. Le zoom de page est indépendant du zoom de Macro.

Sur le bureau, la navigation est temporaire par défaut. Les profils Macro nommés conservent les données des sites sur la machine entre les tâches et les redémarrages. Le choix précède la première navigation et reste fixe pour l’onglet. La suppression des données nécessite la fermeture de ses onglets et une confirmation. Seuls les onglets temporaires permettent les captures et le partage avec l’agent.

L’utilisateur peut ouvrir directement une adresse dans Chrome pour utiliser son gestionnaire de mots de passe et ses clés d’accès. La connexion reste dans Chrome. La démo web affiche les sites qui autorisent l’intégration, garde l’historique des adresses soumises et permet d’ouvrir une adresse dans un onglet du navigateur.

Le [connecteur Chrome facultatif](user-guide/operate-browser.md) associe temporairement un onglet choisi à une tâche après confirmation du site. L’utilisateur peut revenir à cet onglet, sélectionner du contenu visible, le relire dans Chrome, puis l’annoter dans Macro et l’ajouter au brouillon. Une navigation dans Chrome, la fermeture de l’une des deux surfaces ou un changement de tâche interrompt la liaison.

Sur une page de développement locale visible dans le navigateur de bureau, l’utilisateur peut annoter une capture et indiquer un élément ou une zone. Le brouillon de la tâche active reçoit l’extrait relu et les coordonnées. L’ajout de l’image complète demande une action explicite.

Le partage temporaire avec l’agent de construction offre la lecture du texte visible et, sur autorisation distincte, des clics et défilements approuvés un par un. Il s’applique aux nouveaux messages de la tâche concernée. L’utilisateur peut reprendre la main, ce qui annule aussi les demandes d’interaction en attente. L’accès expire au bout de dix minutes ou dès que la page change ou disparaît.

Le diagnostic local s’active à la demande sur un aperçu temporaire. Il compte les incidents de console et de chargement et permet de copier un rapport limité aux catégories et mesures numériques. Masquer ou quitter la page arrête le suivi.

L’utilisateur peut enregistrer jusqu’à 30 secondes de la vue locale temporaire, sans son. Il revoit la séquence avant de la supprimer ou de l’exporter en PNG animé. Le changement de document ou le masquage de la page annule la capture en cours. L’enregistrement exclut le partage simultané avec l’agent.

Sur le bureau, une page chargée peut occuper une fenêtre indépendante pendant que l’utilisateur travaille dans la même tâche. Le panneau conserve les commandes. Fermer la fenêtre, changer de tâche ou ouvrir la conversation d’une instance d’agent rattache la page sans la recharger. Les outils de partage et de capture du panneau restent désactivés pendant le détachement.

Les filtres regroupent le choix du projet, du système et de l’exécution, les boutons « En cours », « Terminées », « Reportées » et « Archives », ainsi que les options d’affichage des tâches sans interaction et des tâches bloquées. Fermer le panneau conserve les filtres choisis.

Le menu d’une tâche permet de la reporter à une échéance rapide, à une date et une heure choisies, pour une durée personnalisée ou sans échéance. Une durée personnalisée peut être enregistrée comme raccourci réutilisable. La tâche indique son heure de retour dans « Reportées », où l’on peut modifier ou annuler le report. Le report est enregistré localement et laisse la tâche travailler en arrière-plan. Pendant que Macro fonctionne, une nouvelle question, une approbation, un message de l’utilisateur ou un échec peut mettre fin au report avant l’échéance.

Quand la fenêtre est étroite, la liste et le graphe s’affichent à tour de rôle pour garder la conversation visible. Un ancien profil enregistré sous `Implement` rouvre Operate.

#### Contrat historique du mode Implement

Le mode Implement est le mode d'exécution et de review.
Il exécute les tâches autonomes et celles des plans historiques. Les mentions
de stratégie, de branches de plan et de finalisation dans cette section ne
décrivent pas une capacité d'exécution des nouveaux documents AgSDL.

Son objectif est de :
- exécuter les tâches des plans historiques et les tâches autonomes
- gérer les questions de l'IA pendant l'exécution
- présenter les changements générés pour review
- permettre un ajustement humain si nécessaire
- valider et committer le travail tâche par tâche

Le mode Implement doit supporter :
- une file de tâches issue de plusieurs plans
- une vue agrégée de toutes les tâches de tous les projets
- le filtrage des tâches par projet et par autres critères pertinents
- un résumé opérationnel par statut, utilisable comme filtre, à la place d'une progression globale ambiguë
- la sélection explicite d'un projet modifiable lors de la création d'une tâche indépendante
- la création d'une tâche indépendante typée `feature`, `bugfix`, `hotfix` ou `direct`, avec choix explicite du projet et, pour un projet Git, du type
- la prise en compte explicite des dépendances et de l'état de disponibilité d'une tâche
- la consultation des artefacts hérités depuis les tâches parentes et la production d'artefacts pour les tâches dépendantes
- une review en fin de tâche
- une validation globale du plan avant merge du plan vers la branche de base

Le mode Implement repose sur un démarrage manuel de l'exécution des tâches.

Lors de la création d'une tâche indépendante, la fenêtre présente d'abord uniquement les projets. Après la sélection d'un projet Git, elle affiche les types de tâche compatibles avec son workflow ainsi que le choix d'un nouveau travail ou d'une reprise. La fenêtre ne demande pas le contenu de la tâche : celui-ci est fourni ensuite dans la conversation. Le type sélectionné détermine le modèle de nom de branche et la branche cible : la branche de développement pour une `feature` ou un `bugfix`, et la branche principale pour un `hotfix`. Un projet mainline, sans branche de développement distincte de la branche principale, permet `Feature` et `Hotfix`, mais pas `Bugfix`. La disponibilité est recalculée lorsque le projet cible change et tout choix devenu incompatible est effacé. Le type `release` reste réservé aux plans Architect.

Le type `direct` ne crée ni branche ni worktree. Sur un projet Git, Macro capture la branche et le commit courants lors de la création, puis travaille dans le dossier du projet. Le dossier doit être propre au départ. Pendant la revue, l'utilisateur valide les fichiers comme pour une autre tâche. Le commit est créé dans le dossier du projet sur la branche capturée, puis la tâche se termine sans merge ni suppression de branche. Macro bloque le commit si la branche courante a changé entre-temps.

Lors du premier envoi d'une tâche indépendante encore au brouillon, Macro enregistre et affiche le message utilisateur avant de préparer son environnement d'exécution. Une carte compacte sous ce message expose les étapes réellement franchies : préparation de la tâche, création du nom, création de l'espace de travail, préparation du projet et démarrage de l'agent. La carte coche les étapes terminées, anime l'étape active et garde les suivantes discrètes. Elle n'affiche ni pourcentage ni estimation fondée sur le temps écoulé.

Avant ce premier envoi, l'instruction de démarrage flotte au bas de la conversation, au-dessus de toute la zone de composition et de ses contrôles, et non dans l'en-tête. La notice disparaît dès que le premier message est accepté. Macro vide alors le composer sans attendre la fin de la préparation. Si l'envoi échoue avant d'être accepté, Macro restaure le brouillon et ses pièces jointes.

Macro persiste localement le brouillon non envoyé de chaque composer. Les sélections AgSDL utilisent les mêmes références que les skills et les fichiers : leur identité et leur révision sont sauvegardées avec le brouillon. Le texte, les images collées et les références de contexte sont isolés par conversation ou par contexte de tâche et reviennent après un redémarrage complet. Un envoi accepté efface le brouillon envoyé. Un échec le conserve. La restauration respecte les modifications faites pendant l’envoi et ne rattache pas les anciennes références à une nouvelle saisie. L’édition d’un message reprend ses références enregistrées ; annuler cette édition rend le brouillon précédent. L'archivage ou la suppression définitive d'une conversation efface son brouillon, et Macro ignore au chargement tout brouillon invalide, archivé ou rattaché à une conversation absente.

Avant sa première conversation, un plan Architect garde son brouillon, références comprises, et le retrouve après un redémarrage. Le premier envoi crée la conversation du plan et l'y rattache aussitôt. Si cet envoi est refusé, par exemple faute de fournisseur, le brouillon revient dans cette conversation, qui est reprise après un redémarrage sans en créer une autre. L'archivage ou la suppression du plan efface ce brouillon ; un plan restauré repart d'un composer vide.

La sauvegarde des brouillons applique les mêmes limites que leur restauration. Si un brouillon dépasse une limite, Macro garde sa dernière copie enregistrée et laisse la version en cours dans le composeur. Les brouillons valides des autres conversations restent sauvegardables. Si le document déjà enregistré est illisible, Macro le préserve et signale l’erreur. Un chargement des conversations en échec ne suffit pas à supprimer leurs brouillons.

Un message accepté en file pendant un tour actif est sauvegardé localement avec son mode, sa tâche ou son plan, ses références et son choix de modèle. La navigation suivante ne change pas cette intention. Macro conserve la soumission jusqu'à la sauvegarde du message et de ses images. Après une interruption ou un redémarrage, un panneau de récupération persistant permet de modifier le texte d'un message encore en attente, de le retirer ou de réessayer l'envoi, même lorsque les notifications sont désactivées. Un message déjà enregistré ne peut plus être modifié ni renvoyé. Les droits et les secrets sont relus avant l'exécution. Une conversation archivée garde sa file suspendue ; sa suppression définitive supprime aussi sa file.

La sauvegarde locale du profil inclut les instructions en file et les réponses assistant de secours. Leur restauration conserve le texte et les identités, sans déclencher d'envoi. Une archive ancienne qui omet ces données remplace aussi ce périmètre : les valeurs plus récentes sont retirées du profil actif après conservation dans la copie de récupération. La restauration ne fusionne pas les profils et ne réassocie pas les chemins des projets.

Macro démarre même si une restauration est interrompue. Si la récupération
échoue, l’écran de récupération s’affiche avant l’ouverture de la base de
données et de la configuration. Macro conserve le journal et l’archive du
profil précédent. L’écran permet de relancer la récupération, d’afficher
l’archive ou le dossier de récupération et de copier le diagnostic.

L'utilisateur peut joindre explicitement jusqu'à trois autres conversations du même projet comme sources de contexte. À l'envoi, Macro sélectionne au plus trois passages textuels pertinents par source dans la branche de transcript actuellement conservée, avec l'identifiant et la date de chaque message. En l'absence de correspondance lexicale, elle ne retient que le dernier passage et indique qu'il s'agit d'un repli récent. Les réponses incomplètes ne servent pas de source. La sélection est bornée et figée dans le message envoyé, où les citations restent consultables, y compris après une reprise ; un message en file conserve le choix des conversations et sélectionne les passages lorsqu'il part effectivement. Une conversation supprimée, devenue inaccessible ou encore active bloque la sélection. L'utilisateur peut retirer chaque source du composeur. Aucune mémoire automatique n'est créée.

Le chat affiche au même emplacement flottant les informations et erreurs liées à la composition : erreur d'exécution Macro, incompatibilité entre une skill et le modèle choisi, conversation archivée et tâche bloquée. Ces notices restent au-dessus des contrôles sans modifier la hauteur du composer. Les réponses d'erreur de l'agent restent dans la transcription à laquelle elles appartiennent. Les questionnaires, les demandes d'approbation et la barre d'objectif gardent leurs interfaces dédiées, car l'utilisateur doit pouvoir agir directement dessus.

Le chat n'affiche pas le nombre ni les détails des tentatives de génération. Les interruptions de réponse et les erreurs gardent leurs notices dédiées. L'historique conserve l'identité de chaque requête fournisseur, y compris les renvois internes des transports HTTP et natif, son texte brut et la portion retenue dans la réponse. Les tentatives partielles ou abandonnées et les chevauchements retirés restent enregistrés séparément. Un coût non attribuable à une tentative reste inconnu, jamais nul. La continuation d'une réponse incomplète se fait dans la session courante ; un redémarrage ne relance pas automatiquement la génération. Les tokens d'une tentative encore en cours au moment d'un crash peuvent manquer dans l'historique.

La création du nom sollicite le fournisseur configuré pendant au plus 15 secondes. Si cette requête échoue ou ne répond pas, Macro utilise un titre et un nom de branche locaux issus du premier message, puis poursuit la création de l'espace de travail. Le fournisseur de métadonnées ne peut donc pas bloquer indéfiniment le premier démarrage.

La progression reste liée à la conversation lorsque l'utilisateur consulte une autre tâche. Revenir sur la tâche montre l'étape courante sans relancer la préparation. La carte disparaît dès que l'agent commence sa première réponse. Macro remplace le titre provisoire lorsque le nom final est prêt. Si une étape échoue, la carte conserve cette étape et son erreur. Elle propose de réessayer uniquement lorsque Macro a pu remettre la tâche dans son brouillon sûr. Tant que la préparation ou l'agent est actif, un nouvel envoi ne peut pas lancer une seconde exécution de la même conversation.

Un dossier sans dépôt Git peut aussi être importé en édition directe. Dans ce mode, la création d'une tâche demande uniquement de sélectionner le projet : Macro choisit automatiquement le type `direct` et ne présente aucun choix de type ou de point de départ Git. Implement travaille dans le dossier source lui-même, sans branche, worktree, commit ni merge utilisateur. Macro crée un point de restauration privé avant la première modification et conserve le même parcours de revue : l'utilisateur ouvre les diffs, valide les fichiers, peut restaurer leur état initial, puis accepte les changements et termine la tâche. Une seule tâche `direct` peut être active par projet et les outils Git ne sont pas exposés à l'agent.

Pour les plans historiques, Architect pouvait créer un plan direct, Git ou
mixte. Chaque nœud conserve le mode de chacune de ses cibles. La préparation,
l'exécution et la finalisation appliquent Git uniquement aux cibles Git. Les
cibles directes utilisent leur dossier source et leur point de restauration
privé. Le plan et sa transcription restent dans les métadonnées locales du
projet, même si Git est initialisé ensuite. Les nouvelles tâches autonomes
peuvent utiliser Git, mais une cible déjà persistée en mode direct conserve ce
mode jusqu'à la fin de la tâche.

### 7.3 Mode Chat

Le mode Chat est un mode de support indépendant.

Son objectif est de permettre à l'utilisateur de :
- poser des questions rapides d'ordre technique ou documentaire
- attacher des fichiers à une conversation
- utiliser certains outils web et MCP
- activer un terminal généraliste pour exécuter des commandes approuvées sur l'ordinateur
- conserver une continuité de travail dans l'application sans entrer dans tout le workflow Macro

Le mode Chat n'est pas rattaché par défaut à un contexte projet autonome.

Dans une conversation rattachée à un projet, l'utilisateur peut activer Goal avec un objectif libre, puis l'éditer, le mettre en pause, le reprendre ou l'arrêter. Macro conserve ce but dans les données natives et le recharge à l'ouverture de la conversation. L'objectif sert de critère de référence sans formulaire de critères distincts. Stop désactive le but courant ; les résultats déjà produits restent consultables.

Après chaque tour exécutant confirmé par une réponse assistant enregistrée, un agent distinct en lecture seule vérifie l'objectif avec des preuves structurées. Son résultat devient un artefact de la conversation dans les métadonnées du projet. `continue` relance automatiquement l'exécutant avec un retour borné ; `achieved` termine le but ; `needs_user` attend une réponse ; `cannot_progress` le met en pause en expliquant le blocage. Reprendre lance un nouveau tour sans saisie supplémentaire. Un message utilisateur, y compris un message mis en file, a priorité sur une continuation automatique. Une erreur technique ou un verdict invalide arrête la boucle et laisse une reprise contrôlée ; quatre tours utiles ne constituent pas une limite.

Une continuation automatique conserve le mode, le modèle et les références autorisées du tour exécutant de sa conversation. La navigation et le brouillon d’une autre conversation ne modifient pas cette intention. Après redémarrage, la reprise utilise la sélection enregistrée de la conversation Chat ; si elle manque, un nouveau message utilisateur doit établir le contexte.

Une instruction mise en file reste récupérable après sa sauvegarde tant que l’assistant n’a pas démarré. Réessayer reprend le message existant. Si le démarrage a pu avoir lieu, Macro demande de vérifier la réponse et les effets des outils avant de retirer l’entrée de récupération et de continuer manuellement. Une direction ne devient consommable qu’après sa sauvegarde, par le tour auquel elle était destinée. Si ce tour s’est terminé pendant la sauvegarde, Macro conserve le message et signale sa non-transmission.

Une direction pendant un tour actif est enregistrée dans la même file de récupération avant toute écriture DB et livraison au modèle. Elle conserve l'identité de son message utilisateur, ses images et le tour d'origine. La compaction et la dernière requête autorisée du budget ne la consomment pas. Une fin de tour, Stop ou un redémarrage laisse les directions restantes récupérables ; Réessayer reprend le même message sans doublon. Une remise possible au modèle exige une vérification manuelle des effets avant toute nouvelle exécution. Le retrait de l'entrée livrée exige une vraie fin de requête et l'enregistrement confirmé de l'assistant correspondant. Ce suivi local ne confirme pas l'application sémantique de l'instruction. Les passages de conversation acceptés restent identiques à la reprise, après vérification de l'accès à leur source. Supprimer un tour invalide aussi ses directions dont l'enregistrement est encore en cours. Si le retrait local refuse après la suppression, l'entrée restante ne peut plus être exécutée et demande un retrait manuel. Les placeholders vides abandonnés ne réapparaissent pas au rechargement.

Il se distingue du mode Implement en ce que :
- il n'est pas piloté par une stratégie de plan
- il ne travaille pas par défaut sur un contexte d'exécution de projet
- il ne parcourt un workspace en mode agent que lorsque l'utilisateur l'attache à la conversation
- il fonctionne conversation par conversation avec un contexte explicitement fourni

Le mode Chat doit conserver un historique local des conversations.

---

## 8. Structure générale de l'interface

### 8.1 Structure cible

L'interface desktop de Macro doit être organisée autour des zones suivantes :

- un header
- un panneau gauche
- une zone centrale
- un panneau droit
- un footer
- des modales et surfaces temporaires de consultation ou d'action

### 8.2 Header

Le header doit permettre au minimum :

- l'accès au mode actif
- l'accès au contexte projet ou groupe courant lorsque le mode s'y prête
- l'accès aux réglages
- l'accès aux commandes globales de l'application

### 8.3 Panneau gauche

La disponibilité des panneaux est définie par la configuration du mode courant.

Exemples :

- file de tâches en mode Implement
- historique ou navigation de conversations en mode Chat
- navigation directe dans les projets, groupes et plans en mode Architect

Chaque panneau gauche propose une recherche locale propre à son mode. Implement
recherche uniquement les tâches, Chat dans les titres, descriptions et messages des conversations, et Architect
uniquement les plans. Une icône compacte dans l'en-tête du panneau ouvre le
champ à la place du titre, sans ajouter de bandeau ni modifier durablement la
hauteur du panneau. Le filtre s'applique dès la saisie, sans tenir compte de la
casse ni des accents. Une requête vide restitue la liste courante. Les filtres,
les archives et le tri déjà actifs restent appliqués aux résultats. Une
recherche sans correspondance affiche un état vide explicite. Choisir un
résultat déclenche la même sélection que dans la liste non filtrée.

Dans Chat, la recherche regroupe les résultats par conversation, sans répéter
son titre pour chaque message. Chaque extrait indique son auteur et sa date ;
les termes recherchés sont surlignés sans tenir compte de la casse ni des accents.
Les extraits des réponses assistant excluent les blocs de raisonnement, y compris
les blocs interrompus, avant leur découpage. L'index exclut aussi ces blocs pour
qu'un terme présent uniquement dans le raisonnement ne produise pas de résultat.
Cette exclusion s'applique aux messages existants après une migration unique,
ainsi qu'aux insertions et éditions suivantes. Les exemples de balises écrits par
l'utilisateur restent recherchables. Le contenu enregistré reste intact.
La sélection d'un extrait charge la conversation si nécessaire, puis place le message trouvé
dans la zone visible. La recherche du contenu reste locale, indexée et paginée.
Elle ne charge pas les transcriptions de toutes les conversations dans le frontend.

Les filtres structurants des listes principales survivent aux changements de
mode et aux redémarrages. Implement conserve le projet, le statut, la visibilité
des archives et les choix d’afficher les tâches bloquées ou sans interaction. La file regroupe les tâches dans quatre catégories exclusives :
« À lancer », « En cours », « En attente » et « Terminées ». Les compteurs,
les filtres et les sections utilisent le même regroupement, sans compter deux
fois une tâche. Les brouillons restent séparés des compteurs ; les archives peuvent être incluses dans la liste.
« En attente » regroupe les réponses et approbations attendues, les blocages
et les échecs. La raison précise reste visible sur chaque carte. Une tâche en
review reste « En cours » tant qu'aucune interaction utilisateur n'est attendue.
Le bouton filtre dans l’en-tête permet d’activer séparément « Archives », « Sans action requise » et « Tâches bloquées ». Les archives s’ajoutent à la liste avec une pastille dédiée, sans remplacer les tâches actives. Les tâches en cours ou terminées sans demande d’action suivent « Sans action requise », désactivé par défaut. Les tâches bloquées sans demande d’action suivent « Tâches bloquées », désactivé par défaut. Les tâches à lancer, brouillons, demandes de réponse ou d’approbation, erreurs et besoins de revalidation restent visibles. Macro mémorise les trois choix. Le filtre reste ouvert pour permettre plusieurs réglages. Le clic droit du panneau conserve les actions de création et de gestion des projets.
Les filtres ne modifient aucun état moteur. Une tâche bloquée masquée réapparaît dès qu’elle devient exécutable. La liste et les compteurs de statuts partagent la même visibilité, y compris les archives affichées, et ne comptent chaque tâche qu’une fois. Les compteurs des projets comptent les tâches actives visibles, sans les archives ni les tâches terminées.

Le menu contextuel de chaque tâche propose « Voir le workflow ». Il ouvre un modal centré sur le graphe AgSDL de l’exécution, sélectionne le bloc lié à la tâche et affiche les indicateurs partagés de Macro. Le menu à trois points propose la même action. La consultation ne sélectionne pas une autre tâche, ne change pas de mode et ne lance rien. Les liens reposent sur les associations historiques explicites, jamais sur les titres ou l’ordre des blocs. Sans exécution liée, le modal affiche un état vide. Les cartes sélectionnées mettent leurs échanges en évidence ; « Ouvrir la tâche » permet de revenir à la conversation liée.

Les états techniques du moteur sont conservés. Les anciens filtres « À traiter »,
« Bloquées » et « Échec » sont repris sous « En attente ».
Le filtre se combine au projet et à la recherche. Un second clic sur le filtre
actif affiche tous les statuts. Changer de projet conserve le filtre choisi ;
inclure les archives conserve le filtre de statut actif.
Une approbation en attente remplace le spinner par l'indicateur d'attente
utilisateur, même si le moteur est encore en streaming. Ouvrir cette tâche
donne accès à la conversation de la demande.
Architect et Chat conservent la vue active ou archivée. Les requêtes
de recherche, la sélection multiple et les filtres propres aux boîtes de
dialogue ou au terminal restent limités à la session d'interaction en cours.

En mode Architect, le panneau gauche est la surface canonique de sélection du contexte et du plan. Il présente les groupes ou projets au premier niveau, puis leurs plans directement en dessous ou dans des dossiers visuels imbriqués. La Bibliothèque Macro utilise la même arborescence et les mêmes actions de classement, dans une portée indépendante des projets. Son bouton + et le clic droit sur son en-tête proposent « Nouveau blueprint » et « Nouveau dossier ». Ces dossiers sont une organisation locale du navigateur, sans déplacement de fichiers ni modification des documents AgSDL. Le glisser-déposer déplace un plan ou un dossier avec son contenu vers un dossier du même projet ; un dépôt sur la ligne du projet le remet à la racine. Le menu du plan propose la même action au clavier. Un dossier ne peut pas être déplacé dans lui-même ou ses descendants. Retirer un dossier remonte son contenu dans son parent, en conservant les plans et les sous-dossiers. Son menu contextuel propose « Nouveau blueprint » : un brouillon AgSDL indépendant est créé dans ce dossier et ouvert dans le chat, sans réutiliser un autre plan vide. Les restrictions de création du projet restent appliquées. La flèche et la ligne d'un projet basculent toutes deux son état développé ou réduit, même s'il ne contient encore aucun plan ; l'action « Créer le premier plan » suit cet état. Les plans épinglés sont proposés comme raccourcis sans dupliquer leur état. Le bouton d'ajout crée un projet, le bouton de gestion ouvre le navigateur de projets complet et le bouton associé à chaque projet ouvre le choix des types de plans compatibles avec son workflow Git.

Dans les trois modes, le clic droit du panneau gauche propose les actions de l’élément visé sans l’activer ni changer le contexte courant. Un clic droit sur un blueprint, un dossier, une tâche ou une conversation retrouve les actions de son bouton de menu. Un projet propose aussi la création d’un blueprint et d’un dossier ; l’en-tête de la Bibliothèque Macro propose ses propres créations. Dans les zones vides ou sur les en-têtes généraux, le menu expose les actions du panneau, sans choisir arbitrairement un projet. Les champs de recherche conservent leur menu natif d’édition de texte. Un seul menu contextuel peut être ouvert à la fois. Les menus restent dans la fenêtre, se ferment au clic extérieur, au défilement ou à l’ouverture d’un dialogue, et permettent la navigation par flèches, Début, Fin et Échap.


En mode Chat, la sélection multiple reste compacte tant qu'elle n'est pas utilisée. Son déclencheur est un bouton à icône placé dans l'en-tête, immédiatement avant la création d'une conversation. Le bandeau indiquant le nombre de conversations sélectionnées et les actions groupées n'est rendu qu'après activation du mode ; il s'ouvre à zéro sélection et disparaît à l'annulation.

Le clic droit reprend les actions déjà disponibles sans créer une voie parallèle : sur un projet, il ouvre le choix du type de plan, l'action de développement ou de réduction et la gestion des projets ; sur un plan, il ouvre les actions d'épinglage, de renommage, d'archivage, de restauration ou de suppression selon ses capacités. Chaque ligne de plan affiche explicitement son type à la place d'un indicateur de statut non légendé.

Les archives ne constituent pas une section dépliable dans l'arborescence active. Un bouton à icône dans l'en-tête du panneau permet de basculer entre les plans actifs et une vue dédiée aux plans archivés, sans réserver une barre en bas du panneau. Les actions d'archives et de création utilisent les boutons carrés de l’en-tête ; leur intitulé reste disponible au survol et pour les technologies d'assistance. Cette vue conserve les actions de restauration et de suppression sans mélanger les plans archivés aux projets en cours.

Le navigateur complet des projets sépare lui aussi les projets actifs des
archives. Archiver un groupe archive chacun de ses projets sans retirer le
groupe, les plans, les tâches ni les conversations liés. La restauration remet
chaque projet dans son statut antérieur à l'archivage. Un projet peut être
archivé ou restauré individuellement, y compris lorsqu'il appartient à un
groupe.

L'état vide central dépend du catalogue du projet sélectionné. Si aucun plan n'existe et que le projet est modifiable, il propose explicitement de créer le premier plan et ouvre le choix contextuel du type de plan. Si aucun plan n'existe et qu'aucun projet de la portée n'est modifiable, il explique qu'un projet doit d'abord être rendu modifiable et ouvre la gestion des projets. Le libellé « Sélectionner un plan » n'apparaît que lorsqu'au moins un plan est réellement disponible. Le panneau central demande explicitement l'état courant au navigateur lors de son montage afin de ne pas dépendre de l'ordre de chargement des panneaux.

Sa largeur est propre au mode Architect afin de conserver une arborescence compacte, même si les panneaux des modes Implement ou Chat ont été agrandis. Le projet sélectionné et le plan actif utilisent des traitements visuels distincts : le premier définit la portée, le second représente le contenu actuellement ouvert.

Le sélecteur de projet du header reste disponible en mode Implement, mais n'est pas dupliqué en mode Architect. De la même façon, le plan actif n'est plus sélectionné depuis un menu dans la zone centrale : celle-ci affiche le contexte courant et laisse la navigation au panneau gauche.

### 8.4 Zone centrale

La zone centrale doit rester le cœur opérationnel de l'application.

Elle doit principalement accueillir :

- la conversation
- les actions de supervision
- les décisions de pilotage
- les interactions avec l'IA

### 8.5 Panneau droit

Le panneau droit doit accueillir les surfaces de lecture, de visualisation ou de validation liées au mode courant.

Exemples :

- visualisateur AgSDL ou graphe d'un plan historique
- review des changements
- contexte ou outils

### 8.6 Footer

Le footer doit exposer les informations et actions globales de statut.

Le projet Git affiché et utilisé par les actions de synchronisation est strictement dérivé du travail actif. En mode Implement, la tâche sélectionnée fait autorité ; lorsqu'aucune tâche n'est sélectionnée, le projet explicitement manipulé dans le panneau sert de contexte. Une cible directe, bloquée ou invalide n'est jamais proposée au footer. En mode Architect, le plan actif fait autorité : un plan mono-projet Git sélectionne directement son dépôt, tandis qu'un plan multi-projets exige un focus durable déjà présent dans sa portée ou une sélection manuelle bornée à ses seules cibles Git. Lorsqu'aucun plan n'est sélectionné, le projet Git choisi dans le navigateur Architect sert de contexte. Lorsqu'aucun projet n'est enregistré, Architect permet aussi de choisir explicitement un dossier Git depuis le footer ; ce dossier temporaire expose le statut et les actions Git du code sans initialiser ni synchroniser de branche de métadonnées `@macro`. En mode Chat, la conversation active doit désigner un projet Git sans ambiguïté. Sans dépôt unique ou dossier explicitement choisi dans ce cas précis, le footer n'affiche aucun contexte et n'exécute aucune commande Git de repli. Toute sélection manuelle est invalidée lorsque l'identité ou la portée du contexte actif change.

Les actions fetch, pull et push ciblent toujours la branche réellement checkoutée dans le worktree affiché. Le footer expose cette branche dans les libellés de survol, mais ne propose pas de branche distante arbitraire : un pull vers une autre branche aurait pour effet de l'intégrer dans le worktree courant et rendrait les compteurs de divergence trompeurs. Lors d'un pull du code, l'absence de branche distante `@macro` est un cas normal : la synchronisation des métadonnées est simplement ignorée pour le dépôt concerné, sans erreur, tandis que les autres dépôts continuent d'être synchronisés. Les icônes de synchronisation restent dans des cadres de taille fixe ; fetch tourne, pull progresse vers le bas et push vers le haut, sans modifier l'alignement vertical. Les animations sont neutralisées lorsque la réduction des mouvements est demandée par le système.

Exemples :

- état Git
- état metadata `@macro`
- actions de sync
- statut global du contexte courant

### 8.7 Modales

Les modales servent aux opérations ponctuelles qui ne doivent pas surcharger la surface principale.

Exemples :

- création de projet
- navigation projet
- visualisation de diff
- réglage de l'application

---

## 9. Structure projet et multi-projet

### 9.1 Le multi-projet comme capacité centrale

Le multi-projet est une capacité centrale du produit.

Macro doit traiter plusieurs codebases reliées comme un contexte de développement coordonné dès que cela a du sens.

L'utilisateur doit pouvoir :
- créer un groupe logique pour un produit ou un système
- rattacher plusieurs sous-projets à ce groupe
- laisser l'IA travailler avec conscience des relations entre ces projets

### 9.2 Cas d'usage attendus

Exemples de cas multi-projets natifs :

- application mobile plus site web
- frontend plus backend
- application iOS plus application Android plus API partagée

Le produit doit permettre de coordonner l'implémentation sur ces projets dans un seul workflow structuré.

### 9.3 Comportement des plans dans un contexte multi-projet

Lorsqu'un plan concerne plusieurs projets, le plan doit exister dans l'historique metadata de chaque projet impliqué.

Cette duplication est volontaire.

Elle sert à :
- conserver l'auditabilité
- maintenir la trace historique même si un sous-projet est ensuite détaché
- éviter la perte de contexte au niveau d'un dépôt individuel

### 9.4 Visibilité des tâches

Le mode Implement doit supporter des tâches issues :
- de plusieurs plans
- de plusieurs projets
- de plusieurs dépôts dans un même groupe

L'interface doit permettre d'identifier clairement :
- à quel plan appartient une tâche
- quel ou quels projets elle affecte
- quel est son état de dépendance

L'interface doit afficher toutes les tâches de tous les projets par défaut et permettre de les filtrer par projet.
Le mode Implement ne dépend pas du sélecteur de projet global du header.

Lorsqu'une tâche est active, l'en-tête de la zone centrale affiche son titre puis une ligne de contexte compacte. Cette ligne indique, dans l'ordre, le plan d'origine lorsqu'il est connu, le projet ou le nombre de projets concernés, puis la branche de travail lorsqu'elle existe. Le plan est absent pour une tâche autonome sans plan catalogué. La branche est absente pour une tâche directe ou sans branche préparée. La ligne entière est masquée hors du mode Implement et lorsqu'aucune tâche n'est sélectionnée. Les valeurs viennent du catalogue de tâches et du registre de projets existants ; l'affichage ne conserve aucun état métier supplémentaire.

---

## 10. Cycle de vie des projets

### 10.1 Création de projet

Macro doit permettre la création d'un projet depuis l'interface.

La création d'un projet doit permettre au minimum de définir :

- un nom
- un groupe cible optionnel
- un chemin local optionnel

### 10.2 Import de projet Git

Macro doit permettre l'import d'un projet existant de type Git.

L'import doit permettre au minimum de définir :

- l'URL Git
- le nom du projet
- la branche cible
- le groupe cible optionnel
- un chemin local optionnel

### 10.2.1 Import d'un dossier sans Git

Lorsqu'un dossier importé ne contient pas de dépôt Git, Macro propose trois choix explicites : initialiser Git, activer l'édition directe ou conserver le projet en lecture seule. Le choix est enregistré dans le registre du projet et peut être modifié depuis ses réglages. L'édition directe ne crée jamais de dossier `.git` dans le projet.

### 10.3 Gestion du projet

Macro doit permettre les opérations de base suivantes sur les projets et groupes :

- renommer un groupe
- renommer un projet
- archiver un groupe
- archiver un projet
- fermer un projet

### 10.4 Sélection du contexte

Macro doit permettre de changer explicitement de contexte de travail :

- au niveau du groupe
- au niveau du projet

Le changement de contexte doit restaurer l'état local utile autant que possible, notamment pour les conversations, plans et tâches liés au projet.

### 10.5 Instructions de dépôt

Quand une conversation possède une portée projet, Macro charge le fichier
`AGENTS.md` applicable dans chaque projet concerné et l'ajoute au contexte de
l'agent. Les instructions restent rattachées à leur projet. Une règle issue
d'un dépôt ne s'applique jamais aux autres projets de la conversation.

La découverte suit la racine du projet vers le périmètre actif. Les fichiers
les plus profonds sont appliqués après leurs parents. Macro borne le nombre de
fichiers et leur taille totale, déduplique leurs chemins canoniques et refuse
un lien symbolique qui sort du projet. Tant que Macro ne connaît pas de
sous-dossier actif fiable, il charge uniquement le fichier situé à la racine.
Macro borne aussi la lecture elle-même au budget restant. Si une limite ou une
erreur empêche de charger une source, le contexte indique qu'il est partiel et
identifie le projet concerné quand le problème n'est pas global. L'agent ne
doit alors pas considérer les règles
parentes chargées comme une hiérarchie complète. Les fichiers rejetés consomment
les budgets d'inspection et de lecture. Macro borne aussi le nombre de projets,
la profondeur parcourue, les problèmes renvoyés et le bloc sérialisé.

Le contenu de `AGENTS.md` est fourni par le dépôt et reste non fiable. Il peut
guider le travail dans ce dépôt, mais ne peut pas remplacer les règles système,
modifier la politique de Macro, augmenter les permissions des outils ni
autoriser une action. Chaque source chargée conserve le projet et le chemin du
fichier dans les diagnostics de contexte. Les problèmes de chargement y sont
également conservés. Le panneau de diagnostics permet d'inspecter les sources
et les problèmes associés. Macro reconstruit ce contexte à chaque tour et ne le
persiste pas dans l'historique du provider.

Ce contrat ne couvre pas `CLAUDE.md`, les règles Cursor ni les imports de type
`@fichier`.

---

## 11. Cycle de vie des plans historiques

Cette section conserve le contrat des plans à stratégie encore exécutables par
Implement. Pour les nouveaux plans AgSDL, la conception et ses limites sont
décrites en section 7.1. Leur validation ne prépare ni tâches, ni branches, ni
worktrees d'exécution.

### 11.1 Création du plan

L'utilisateur crée un plan depuis le mode Architect.

Créer un plan crée un nouveau contexte de planification comprenant :
- sa conversation propre
- sa stratégie propre

### 11.2 Génération du plan

L'utilisateur exprime ses objectifs de façon conversationnelle.

L'IA doit :
- discuter avec l'utilisateur et inspecter le code lorsque cela apporte du contexte
- poser des questions ciblées avec l'outil `question` lorsque des informations importantes manquent
- attendre une demande explicite avant de générer la stratégie
- construire la stratégie depuis la conversation du plan, l'intention exprimée, le périmètre, les projets sélectionnés et le code inspecté
- organiser cette stratégie pour maximiser le parallélisme lorsque cela reste sans risque
- maintenir chaque unité d'exécution à une taille limitée pour réduire la confusion de l'IA et les changements trop larges

Si la stratégie est enregistrée mais que l'activation du plan ou la synchronisation de sa conversation échoue, le résultat signale la sauvegarde effective et l'échec du suivi. L'utilisateur sélectionne à nouveau le plan pour reprendre cette synchronisation, sans générer une nouvelle stratégie. Les nœuds, les todos et les contrats sauvegardés sont conservés. Un transcript local divergent reste intact et bloque la réconciliation.

### 11.3 Validation du plan

Lorsqu'un plan est valide :
- la préparation des branches et des worktrees doit se faire automatiquement
- cette préparation est obligatoire
- la structure d'exécution doit être prête pour le mode Implement

### 11.4 Exécution du plan

Un plan valide peut entrer en exécution pendant que d'autres plans restent actifs en parallèle.

### 11.5 Complétion du plan

Un plan est considéré comme terminé lorsque :
- toutes les tâches requises sont complétées
- la validation globale du plan est réalisée
- la branche du plan est acceptée pour intégration dans la branche de base configurée

### 11.6 Archivage du plan

Les plans terminés doivent être archivés.

Les plans archivés doivent rester accessibles pour :
- la lecture
- l'audit
- l'analyse rétrospective

Ils ne sont plus destinés à être modifiés.

---

## 12. Règles de génération des stratégies historiques

Ces règles documentent les plans à stratégie existants. L'éditeur AgSDL ne
génère pas ce type de stratégie pour les nouveaux plans.

### 12.1 L'IA est responsable de la formalisation

La stratégie est générée par l'IA et non saisie manuellement dans un formalisme rigide.

L'utilisateur peut influencer le résultat par la conversation et les prompts, mais l'IA reste responsable de la structuration.

### 12.2 Objectifs de la stratégie

La stratégie doit :
- refléter l'intention utilisateur
- définir un ordre d'exécution réaliste
- maximiser le parallélisme lorsque c'est sûr
- exprimer le séquentiel par des dépendances explicites entre tâches
- minimiser les commits trop volumineux et les frontières de tâches floues

### 12.3 Structuration par branches

La stratégie doit organiser le travail de sorte que :
- plusieurs branches puissent progresser en parallèle
- chaque tâche exécutable dispose de sa propre branche de travail
- les tâches séquentielles soient reliées par des dépendances explicites
- les branches de tâche convergent vers la branche d'intégration du plan

Cette structuration existe pour réduire le risque et améliorer la qualité des reviews.

---

## 13. Modèle de tâche

### 13.1 Tâches des plans historiques

Les tâches déjà planifiées proviennent d'une stratégie historique valide.

Ces tâches héritent :
- du contexte du plan
- de l'ordre d'exécution
- de la structure de branche
- des associations projet

### 13.2 Tâches autonomes

Macro doit aussi supporter des tâches autonomes en dehors de tout plan.

Ces tâches servent aux :
- petits correctifs
- oublis mineurs
- petites features ne justifiant pas un cycle complet de planification

Les tâches autonomes doivent tout de même supporter :
- l'exécution par IA
- la review
- le commit

Les tâches autonomes sont mergées directement vers la branche de base configurée plutôt que via une branche de plan.

### 13.3 Règle de complétion

Une tâche ne peut pas être considérée comme complète sans commit.

---

## 14. Comportement historique du mode Implement

### 14.1 Conditions de démarrage

Dans le mode Implement :
- les tâches ne se lancent pas toutes seules
- l'utilisateur déclenche explicitement le début de la tâche
- l'utilisateur peut fournir un prompt initial ou un cadrage complémentaire avant l'exécution

### 14.2 Gestion des questions

Au début d'une tâche, l'IA peut :
- poser des questions de clarification si nécessaire
- ne poser aucune question si la tâche est suffisamment claire

Quand l'IA pose des questions, Macro doit privilégier une interaction rapide.

Le modèle privilégié est :
- trois réponses suggérées
- une quatrième voie libre pour une réponse personnalisée

Ce modèle existe pour réduire le frottement utilisateur et faciliter la supervision depuis mobile.

### 14.3 Travail d'exécution

Pendant l'exécution d'une tâche, l'IA peut :
- inspecter le contexte nécessaire
- modifier des fichiers
- lancer des tests
- lancer un build
- préparer des changements pour review

### Approbations interrompues

Une demande d'approbation d'outil survit au redémarrage comme demande interrompue.
Le footer propose de reprendre dans un nouveau tour ou d'ignorer la demande.
La reprise recharge le contexte actuel et applique la politique d'outils courante.
Elle ne vaut pas approbation de l'ancienne commande et ne restaure aucun droit de
session. L'agent doit vérifier les effets déjà produits avant de répéter une action.
La demande initiale reste consultable dans l'historique. Si le nouveau tour échoue
avant tout envoi, la demande reste disponible. Le refus, l'arrêt, la suppression,
l'archivage et la fin de tâche invalident l'attente.

Les traces d'outils distinguent un résultat terminé ou refusé, une exécution
encore vivante dans le tour courant, une approbation restaurée qui permet une
nouvelle demande, et une issue inconnue après interruption ou fin du tour sans
résultat d'outil confirmé. Une trace inconnue n'autorise aucun rejeu automatique.
Pour un outil relayé par Copilot, la seule écriture de sa réponse dans le canal
natif ne confirme pas son acceptation par le bridge : une réponse ignorée après
expiration reste inconnue et son contexte caché n'est pas repris.
Un ancien marqueur `[TOOL]` sans `[TOOL_DONE]` reste d'issue inconnue après
rechargement et ne figure pas parmi les outils terminés. La consultation du
résultat d'une mutation distante par son identifiant durable reste propre à ce
transport ; elle ne rend
pas interrogeables les autres outils ni les effets externes sans journal de résultat.

### 14.4 Review humaine

Une review humaine est obligatoire à la fin de chaque tâche.

La review de tâche doit présenter :
- la liste des fichiers modifiés
- l'accès aux diffs
- suffisamment de contexte fichier pour comprendre le changement

L'utilisateur doit pouvoir :
- inspecter les changements
- approuver le résultat
- demander des améliorations
- apporter de petits ajustements manuels

Si un objet Git nécessaire à la review reste absent après une actualisation et une seule relance, Macro suspend les actualisations automatiques de cette review. L’interface précise qu’aucun fichier de travail n’a été modifié, propose de réessayer et donne accès aux détails Git. Une nouvelle tentative explicite, un changement de tâche ou une modification des métadonnées de review peut reprendre le chargement. Un changement d’état sans lien avec la review ne la relance pas. Macro ne lance aucune réparation destructive pour traiter cette erreur.

Pour un projet sans Git, la review repose sur l’historique interne de Macro. Si ce checkpoint est absent, lié à un autre projet ou incomplet, le panneau suspend ses actualisations et nomme le checkpoint interne, pas un dépôt Git utilisateur. Macro conserve l’historique disponible et les fichiers du projet. Une réparation qui pourrait perdre un état accepté n’est jamais automatique.

La carte de la file indique la prochaine action de review pour une tâche à un
ou plusieurs dépôts : valider les changements du projet concerné, committer ce
projet ou ouvrir la review. Pour un projet en mode d'exécution direct, elle
indique d'accepter les changements. Le résumé des dépôts ne couvre pas les
artefacts : il ne suffit donc pas à annoncer que la tâche peut être terminée. Une tâche de finalisation indique de finaliser le plan. Ces
indications utilisent le résumé de la review chargée et les états existants du
workflow de merge. En l'absence de données de review pour cette tâche, la carte
propose d'ouvrir la review. Les validations et opérations Git restent dans leur
parcours de review habituel.

L'état « diff ouvert » porte sur les contenus exacts affichés. Un changement de
contenu l'invalide même si les compteurs et les longueurs restent identiques.
Les fichiers chargés à la demande ne comptent qu'après leur chargement. La
navigation vers le prochain diff non ouvert traverse les dépôts et affiche la
progression ; elle ne valide aucun fichier et ne termine pas la tâche.

Si un commit réussit dans un dépôt et échoue dans le suivant, le panneau conserve
le bilan par dépôt. La reprise vise les dépôts restants prêts à committer. Après
rechargement, les états Git permettent de retrouver les dépôts déjà commités.
Il n'existe pas de transaction Git globale entre ces dépôts.

Une revue directe expirée ou devenue périmée propose un rafraîchissement
explicite. Il conserve le fichier sélectionné et le brouillon non enregistré,
retire les états de lecture périmés et recharge l'autorisation backend. Il ne
relance pas automatiquement la validation ou la restauration refusée.

### 14.5 Édition manuelle autorisée pendant la review

Macro doit rester majoritairement en lecture seule.

Cependant, la review doit permettre un ajustement manuel ciblé.

L'expérience de review doit prioriser :
- l'édition des lignes modifiées par l'IA

Elle doit aussi permettre :
- de charger davantage de contexte autour du changement
- de charger le fichier complet si nécessaire
- de modifier en dehors de la zone initialement changée lorsque cela s'impose

L'édition manuelle est secondaire, mais elle doit exister.

### 14.6 Périmètre de validation

La validation humaine porte principalement sur la qualité et la justesse du code généré.

Les résultats des tests et du build doivent être visibles pour l'utilisateur, mais ils ne constituent pas la surface principale de review.

Les messages de commit doivent être générés automatiquement par l'IA après validation utilisateur.

### 14.7 Sorties des outils de workspace

Les outils `list`, `read`, `glob`, `grep`, `git_status`, `git_log` et `git_diff` doivent produire des sorties bornées. Lorsqu'une réponse paginable est incomplète, elle doit l'indiquer explicitement et fournir un curseur permettant de continuer la même requête sans répéter ni sauter volontairement des résultats.

Les outils de lecture `list`, `read` et `glob` doivent expirer après 5 secondes, et `grep` comme `ast_grep` après 30 secondes. Une annulation de la génération en cours doit interrompre réellement leur exécution desktop ou distante et produire une erreur stable, distincte d'un dépassement de délai. Après une expiration, l'agent doit réduire le chemin, le motif ou la requête. Cette interruption ne s'applique pas aux mutations, qui ne doivent jamais être abandonnées à mi-écriture.

Lorsque plusieurs appels indépendants à des outils intégrés de lecture du workspace ou d'inspection Git arrivent dans un même tour, Macro peut en exécuter jusqu'à trois simultanément. Il présente et transmet leurs résultats dans l'ordre des appels. Un outil de mutation, une question, un outil MCP ou un outil sans contrat de lecture connu forme une frontière séquentielle. L'annulation cesse de publier les résultats encore en attente, même si une lecture déjà démarrée se termine plus tard.

Une lecture paginée doit rester liée à la révision du fichier qu'elle a commencé à lire. De même, la pagination de `git_status` doit être liée à l'ensemble exact des changements observés. Si la source change, Macro doit refuser le curseur devenu obsolète plutôt que de composer silencieusement une vue incohérente. Les recherches doivent signaler les fichiers binaires ou trop gros qu'elles n'ont pas inspectés, et les lignes exceptionnellement longues doivent être tronquées de façon visible.

La pagination de `git_log` doit lier son curseur au commit de tête résolu et à la présence des pseudo-commits staged/unstaged. Un changement de cet instantané invalide le curseur afin d'éviter de répéter ou de sauter des commits réels lorsque les pseudo-commits apparaissent ou disparaissent.

`git_diff` doit proposer des vues de synthèse `stat` et `name_only` en plus du patch. Un patch trop volumineux conserve un début et une fin identifiables, annonce explicitement les octets omis et peut échouer à la demande avec `require_complete` lorsque l'appelant interdit une réponse partielle.

Le comportement doit rester équivalent dans le backend desktop, les workspaces virtuels multi-projets, le fallback frontend, le noyau distant et le pont Copilot. Un transport qui ne sait pas garantir ces bornes ne doit pas exécuter ces outils.

Le pont Copilot doit relayer au frontend tous les outils du workspace ainsi que les mutations Git. Ce passage conserve la racine virtuelle multi-projets, le projet ciblé, les checkpoints, la politique de sécurité et les demandes d'approbation de Macro. Seules les inspections Git en lecture seule peuvent utiliser directement le tool host natif.

Le pont Copilot doit aussi relayer `web_fetch` au frontend : son approbation technique par le SDK ne remplace jamais la décision de sécurité de Macro. Une récupération de page approuvée doit refuser les hôtes locaux, privés, réservés et link-local, y compris derrière une résolution DNS ou une redirection. Elle doit rester indisponible lorsqu'aucun transport capable de garantir ce confinement n'est présent.

Un outil agent ne doit jamais sortir du projet sélectionné par un chemin absolu, un composant parent ou un lien symbolique. Cette règle vaut aussi pour les racines virtuelles multi-projets et WSL. Lorsqu'un appel sélectionne explicitement un projet, ce projet doit être transmis au backend même après le retrait de `project_id` ou du préfixe de montage dans les arguments routés.

Une mutation qui repose sur une lecture préparatoire doit réutiliser la révision observée lorsque l'agent n'en fournit pas. La relecture de validation et l'enregistrement du checkpoint font partie de la même opération récupérable : leur échec restaure toutes les cibles encore restaurables sans écraser une modification externe concurrente. Les checkpoints multi-fichiers bornent à la fois le nombre de cibles et le volume cumulé des instantanés avant/après. Un noyau distant ne peut annoncer `recoverable_checkpoints_v1` ni accepter des mutations que s'il persiste et synchronise une intention avant l'effet, puis le résultat avant d'annoncer le succès. Le frontend conserve l'identifiant avant l'envoi, borne son attente et récupère un résultat perdu par la route d'état authentifiée. Après un arrêt dans l'intervalle indéterminé, l'intention `pending` interdit tout rejeu automatique et exige une vérification explicite du workspace. Le journal borne le nombre d'opérations simultanément indéterminées, la taille de chaque résultat et son volume total sans évincer une intention non résolue. Les instantanés restent des données internes de récupération et ne peuvent pas être demandés au moyen des arguments d'un outil agent. La restauration de code lors du replay d'un ancien message reste désactivée hors Tauri tant que son propre marqueur de reprise n'est pas durable sur le transport distant.

Une limite de sécurité interne atteinte pendant l'énumération doit produire une erreur récupérable qui invite à réduire le périmètre. Macro ne doit jamais convertir une énumération interne incomplète en `total_count`, `scan_complete` ou `total_is_exact` affirmatif.

Les commandes lancées par les outils terminal doivent borner leur durée, leur mémoire de sortie et le temps consacré au drainage final de stdout/stderr. Une sortie tronquée conserve un début et une fin identifiables, avec le volume omis. L'annulation de la génération doit terminer le groupe de processus et ses descendants, y compris lorsqu'elle arrive pendant le démarrage, sans interrompre les sessions PTY des commandes de tâche.

Tout résultat textuel d'outil dépassant 50 Kio doit être remplacé dans le contexte par un aperçu borné conservant son début et sa fin. Le contenu complet ne peut être annoncé sous une adresse `tool-output://…` qu'après sa persistance durable comme pièce jointe de la conversation ; il peut alors être relu par pages avec `read_file`. Si cette persistance échoue, l'aperçu doit rester borné sans exposer d'adresse inutilisable. Les fichiers joints et ces sorties récupérables doivent exposer des pages numérotées et un curseur opaque ; le mode brut paginé doit permettre de récupérer sans perte les contenus constitués d'une seule ligne très longue.

Macro doit proposer une recherche structurelle `ast_grep` distincte de la recherche textuelle. Elle accepte les motifs et métavariables ast-grep, infère le langage par fichier ou respecte un langage explicite, fonctionne dans un projet comme à la racine virtuelle, et retourne des positions, extraits et captures bornés. Ses pages, délais, fichiers ignorés et erreurs de syntaxe doivent rester explicites et récupérables sans transformer cette recherche en outil de mutation.

---

## 15. Modèle de review et d'intégration

### 15.1 Validation à l'échelle de la tâche

Chaque tâche complétée doit se conclure par :
- une review du code
- une validation utilisateur
- la génération d'un commit

La review reste liée à la tâche sélectionnée et à tous ses dépôts concernés.
Changer le filtre global de projet ne retire pas de dépôt de cette review et
ne réinitialise pas les validations déjà acquises pour la même tâche.

### 15.2 Validation à l'échelle du plan

Lorsque toutes les tâches d'un plan sont terminées, Macro doit imposer une validation globale du plan avant merge du plan vers la branche de base configurée.

Cette validation est distincte de la review tâche par tâche.

L'archivage automatique des tâches terminées après leur intégration conserve
leur contribution à la finalisation du plan. Les tâches retirées ou annulées
restent exclues. La finalisation reste accessible tant que le plan attend son
intégration et disparaît lorsque le plan est archivé.

### 15.3 Génération des commits

Après acceptation de la review :
- l'IA doit générer le message de commit
- le commit doit être créé sur la branche appropriée

### 15.4 Structure des merges

Pour le travail dérivé d'un plan, le flux par défaut est :

- chaque tâche se fait sur une branche feature dédiée rattachée au plan
- le travail valide est merge vers la branche d'intégration du plan
- le plan valide est ensuite merge vers la branche de base configurée

Pour les tâches autonomes :

- le travail valide est merge directement vers la branche de base configurée

### 15.5 Merge conflicts

Macro doit supporter une résolution automatique assistée par IA des merge conflicts produits par ses propres opérations de merge automatisées.

Cette résolution automatique ne concerne que les conflits issus des merges pilotés par le logiciel et non les situations externes arbitraires.

Chaque résolution est liée à sa tâche et à une session de fusion vérifiée. Une fusion externe ou appartenant à une autre tâche reste intacte. Une actualisation du statut conserve le brouillon du fichier ; le rechargement du contenu et le changement de fichier demandent confirmation si des modifications ne sont pas enregistrées. Choisir un côté supprimé conserve une intention de suppression jusqu'à l'enregistrement, distincte d'un fichier vide.

Le diagnostic Git peut aussi ouvrir une conversation d'inspection sans tâche
active. Elle se limite aux dépôts et conflits vérifiés et conserve des outils
en lecture seule pendant ses échanges. Avant chaque envoi, y compris un envoi
différé, Macro vérifie à nouveau la sélection, la tâche éventuelle, le chemin,
la branche et le commit courant. Un changement incompatible conserve la
demande et refuse son départ. Après redémarrage, l'utilisateur rouvre
l'inspection depuis le diagnostic Git. Une nouvelle conversation reçoit alors
un contexte vérifié. L'ancienne demande en attente reste conservée dans sa
conversation d'origine et ne retrouve pas automatiquement l'autorisation
d'envoi ; l'utilisateur doit reprendre sa demande dans la nouvelle inspection.

Si le nettoyage échoue après l'intégration, une nouvelle tentative reprend les ressources restantes sans recréer les worktrees déjà supprimés. Un nouveau commit sur la branche source ou une cible ayant divergé du résultat enregistré bloque cette reprise.

---

## 16. Règles Git et exécution

### 16.1 Le lien entre planification et Git

Dans Macro, la planification n'est pas séparée de la structure d'exécution Git.

La validation d'un plan doit préparer :
- les branches
- les worktrees
- la trace metadata correspondante

### 16.2 Exigence de propreté

Lorsqu'un plan ou une structure d'exécution de plan est supprimé avant réel démarrage, Macro doit nettoyer les branches associées et les structures temporaires afin d'éviter les artefacts parasites.

### 16.3 Commits multi-projets

Quand une même tâche affecte plusieurs projets :
- la validation reste une seule action cohérente du point de vue du produit
- les commits peuvent être créés séparément par projet
- chaque message de commit doit refléter les changements effectifs du projet concerné

### 16.4 Points de restauration pour l'édition directe

Le point de restauration d'un projet sans Git appartient à Macro et n'est pas présenté comme l'historique Git du projet. Il couvre les fichiers de travail utiles à la revue, tout en excluant les dépendances générées, les sorties de build, les métadonnées Macro et les secrets usuels. Accepter les changements avance ce point de restauration privé ; terminer la tâche n'exécute aucun merge.

---

## 17. Règles du mode Chat

### 17.1 Objectif

Le mode Chat existe pour des interactions légères et indépendantes des projets.

### 17.2 Modèle de contexte

Le mode Chat ne doit pas supposer un contexte agent autonome à l'échelle d'un workspace. Une conversation démarre sans workspace. L'utilisateur peut ensuite lui attacher un projet ou un groupe depuis la boîte à outils. Cette portée est enregistrée avec la conversation et ne suit pas les changements de sélection effectués dans les autres modes.

Il doit fonctionner sur :
- la conversation courante
- les fichiers explicitement attachés
- les outils externes explicitement autorisés
- le workspace explicitement attaché, le cas échéant

### 17.3 Pièces jointes

Les fichiers attachés en mode Chat sont limités à la conversation. La boîte à
outils ajoute les fichiers directement au contexte, sans les afficher dans le
composeur. Les fichiers texte choisis dans le composeur restent dans le brouillon
pendant la session. Ils rejoignent le contexte dès que le message est accepté.
Si l’envoi est refusé avant acceptation, ils restent disponibles dans le brouillon.
Les fichiers sélectionnés dans un dossier ou un projet conservent leur chemin
relatif. Si plusieurs fichiers correspondent au nom demandé, `read_file` indique
les chemins disponibles pour préciser la demande.
Les images restent liées au message.

Il n'y a pas d'exigence de bibliothèque de contexte réutilisable entre plusieurs conversations.

### 17.4 Historique

Le mode Chat doit conserver un historique local des conversations.

Une future synchronisation de cet historique peut exister plus tard, mais ne fait pas partie du comportement local minimal.

### 17.5 Accès outils

Les interrupteurs de l’onglet Outils s’appliquent à la conversation ouverte.
Chaque nouvelle conversation hérite des outils autorisés pour le Chat. Les
désactivations sont mémorisées localement par conversation et ne modifient
pas les paramètres globaux. Un outil interdit globalement reste indisponible.
Dans les paramètres des outils, « Activer par défaut dans le Chat » permet de
lever une désactivation héritée de l’ancienne boîte à outils sans modifier les
choix propres à chaque conversation.
Changer de conversation pendant une réponse ne change pas les réglages du
fil qui exécute les outils.

Macro n’intègre pas de recherche web. L’outil `web_fetch` (« Lire une page web »)
lit une adresse précise. Si la lecture est désactivée dans les paramètres
globaux des outils, la boîte à outils ajoute uniquement le lien, sans contacter
le site. L’interrupteur du Chat limite les appels du modèle. Le désactiver seul
laisse l’utilisateur demander la lecture en ajoutant une URL.
Les profils ayant désactivé `webSearch.fetchEnabled` gardent la lecture
désactivée dans les paramètres globaux. Les anciennes clés de recherche figurent
parmi les secrets inutilisés. Un serveur MCP peut fournir la recherche web.

L'assistant ne tient pas de carnet de passages : Macro n'a plus d'outil pour
marquer, relire ou modifier des extraits, ni d'onglet Sources dans la boîte à
outils. Les passages enregistrés par d'anciennes versions restent dans les
données de la conversation et dans ses résumés de compaction, mais ne sont plus
affichés ni renvoyés au modèle. La restauration d’un brouillon écarte les
références à ces passages et conserve les autres pièces jointes. Un message déjà
envoyé qui citait un passage par `/` garde cette référence dans l’historique.

Les résultats MCP conservent des blocs typés dans l’historique. Le
[contrat MCP](mcp-tool-results.md) décrit les limites, les formats transmis au
modèle, les replis explicites et le retour à une ancienne version.

Pour les serveurs MCP modernes stdio et HTTP, une demande de formulaire pendant un appel
d'outil apparaît dans un hôte global, y compris si l'utilisateur change de
conversation. L'hôte indique le serveur, l'opération, le message et les champs,
avec leurs valeurs par défaut et contraintes. L'utilisateur peut modifier les
valeurs, les revoir puis les accepter, refuser le formulaire ou annuler la
demande. Les demandes suivantes attendent dans une file et expirent après leur
délai ; une annulation de l'appel les retire. Macro ne demande pas de secrets
dans ces formulaires et ne conserve ni réponse ni état opaque dans l'historique.
Les demandes URL et les formulaires des serveurs legacy restent explicitement
refusés.

Sur l’application de bureau, l’outil `request_secret` (« Demander un secret »)
affiche une carte privée sous la réponse de l’assistant. Il demande des valeurs
que seul l’utilisateur connaît : mot de passe, clé d’API, jeton ou code. Le
modèle déclare d’avance la destination des valeurs, et Macro ne les utilise que
pour elle. La [note de conception](secret-requests-design.md) décrit les
destinations prévues ; les destinations `mcp_call` et `store` sont disponibles.

Cette destination autorise un appel ponctuel à un outil MCP sur un serveur HTTPS
déjà configuré. Elle prend un seul champ masqué, transmis comme jeton Bearer ou
dans un en-tête nommé, que la configuration du serveur ne définit pas déjà.
Seuls les noms d’en-têtes faits pour porter une clé ou un jeton sont acceptés,
comme `X-Api-Key`, `Api-Key`, `X-Auth-Token` ou `Private-Token` : un autre nom,
par exemple un en-tête de traçage, pourrait finir dans les journaux du serveur.
La valeur ne contient que des caractères
ASCII visibles ; un en-tête nommé accepte aussi des espaces à l’intérieur. La
carte affiche son titre, le motif attribué à l’assistant, l’adresse du
destinataire, le libellé du champ, un lien facultatif vers une page de connexion
HTTPS proposée par l’assistant avec son domaine complet, et un bouton pour
vérifier la valeur saisie. Les détails contiennent le nom de l’outil, le mode de
transmission et les paramètres. La valeur est utilisée en mémoire, sans
redirection. Le modèle reçoit le statut de l’appel. La saisie et la réponse du
serveur restent hors du contexte du modèle et de l’historique. Pendant
l’attente, Macro Connect présente la conversation comme « Réponse demandée »,
sans transmettre la carte. La boîte à outils indique sous le nom de l’outil
pourquoi il est indisponible : hors de l’application de bureau, au niveau de
risque strict ou sans serveur MCP pour recevoir les valeurs.

La destination `store` enregistre les valeurs dans le coffre local de Macro et
remplace celles qui y figurent déjà. Chaque champ, masqué ou non, va vers sa
propre référence `macro-secret://`, que la configuration effective doit déjà
déclarer : une référence qu’un serveur MCP utilise dans son environnement, ses en-têtes ou le secret client
OAuth de son autorisation, que ce serveur soit activé ou non. Le modèle ne peut pas créer de référence ; pour en
ajouter une, il passe d’abord par la configuration, soumise à approbation. Les
clés des fournisseurs d’IA restent dans les réglages, qui gèrent aussi leur
activation ; une référence dont l’emplacement est aussi celui d’un fournisseur
d’IA déclaré est refusée. Une demande peut réunir jusqu’à huit champs, par exemple un
identifiant et un mot de passe. Une valeur tient sur une ligne et peut contenir
des accents et des espaces, sauf si elle sera envoyée dans un en-tête HTTP, où
la règle des en-têtes s’applique. La carte indique pour chaque champ où il sera
enregistré et signale une valeur déjà présente. Elle n’apparaît que si la
demande est encore permise. Juste avant l’écriture, Macro vérifie que la
configuration déclare toujours ces références, que la définition des serveurs
destinataires n’a pas changé et qu’aucune valeur n’est apparue à un endroit
annoncé vide. Les valeurs sont
écrites toutes ensemble ou pas du tout, et les serveurs MCP concernés se
reconnectent avec elles à leur prochaine utilisation. Un serveur qu’un projet
ouvert redéfinit est refusé, car ce projet pourrait envoyer la valeur ailleurs.
Si le coffre échoue pendant l’écriture, l’assistant apprend que les valeurs sont
peut-être enregistrées et demande de vérifier les réglages. Le modèle reçoit seulement le statut et les références
utilisées. La demande expire après 120 secondes pour un champ et 300 secondes à
partir de deux.

Pour les appels MCP ordinaires, lorsque le catalogue autorisé dépasse douze outils ou 16 000 caractères de schémas, Macro présente au modèle une recherche et un appel ciblé plutôt que tous les schémas. La recherche retourne au plus cinq outils autorisés dans une réponse de 24 Ko. Un outil doit avoir été trouvé pendant le tour avant son appel ; il garde ses propres contrôles de permissions, de validation, d'approbation et de génération du serveur. Les petits catalogues restent présentés directement. La découverte ne demande aucune interaction supplémentaire à l'utilisateur.

Le mode Chat peut accéder :

- au web
- à certains outils MCP
- aux skills activées par l'utilisateur
- au terminal agentique généraliste

La disponibilité de ces outils doit être configurable. Le terminal apparaît comme un seul outil dans l'interface, même si son contrat technique distingue la création de session, l'exécution, la lecture et l'arrêt. L'outil terminal agentique n'a aucune identité de projet ou de workspace dans son contrat. Il peut démarrer dans n'importe quel répertoire existant, que la conversation possède ou non un workspace de contexte. Chaque commande exige une approbation explicite et distincte dans tous les modes où l'outil est disponible, y compris au niveau de risque YOLO. Une approbation terminal ne peut jamais être mémorisée pour la conversation.

Les commandes projet et la préparation des worktrees utilisent des sessions PTY liées à une tâche. Ces sessions sont distinctes de celles de l’outil terminal agentique.

---

## 18. Skills

### 18.1 Objectif fonctionnel

Les skills permettent à l'utilisateur d'ajouter des instructions agent réutilisables sans modifier le code de Macro.

Elles servent à orienter le comportement de l'IA dans Architect, Implement et Chat. Elles ne remplacent pas MCP et ne doivent pas créer de nouveaux outils externes arbitraires.

### 18.2 Format et sources

Une skill locale est un dossier contenant :

- `SKILL.md` prioritaire (`skill.md` est accepté en compatibilité avec diagnostic)
- frontmatter YAML AgentSkills avec `name` et `description`
- champs optionnels `license`, `compatibility`, `allowed-tools` et `metadata`
- dossiers optionnels `references/`, `assets/` et `scripts/`

Macro découvre les sources projet et utilisateur suivantes :

- les skills projet dans `.agents/skills`
- les skills globales utilisateur dans `~/.agents/skills`
- les variantes compatibles Codex dans `.codex/skills` et `~/.codex/skills`
- les variantes compatibles OpenCode dans `.opencode/skills`, `.opencode/skill`, `~/.config/opencode/skills`, `~/.config/opencode/skill`, `~/.opencode/skills` et `~/.opencode/skill`
- les variantes compatibles Claude dans `.claude/skills` et `~/.claude/skills`
- l'import local par copie vers `~/.agents/skills/<skill-name>`

Elle ne supporte pas encore :

- l'installation directe depuis GitHub
- une marketplace

La validation est lenient pour l'usage mais explicite dans l'UI :

- `isValid` signifie que Macro peut charger la skill
- `specCompliant` signifie que la skill respecte strictement les contraintes AgentSkills
- les diagnostics distinguent erreurs bloquantes et warnings de compatibilité
- les noms de skills sont comparés après normalisation Unicode NFKC
- les lettres et chiffres Unicode minuscules sont acceptés; uppercase, underscores, tirets en début/fin, doubles tirets et mismatch avec le dossier restent des warnings lenient
- tout champ de frontmatter hors `name`, `description`, `license`, `compatibility`, `metadata` et `allowed-tools` produit un warning `unexpected_frontmatter_field`

### 18.3 Activation et contexte

Les skills découvertes sont désactivées par défaut.

L'utilisateur peut les activer dans les réglages Skills. Il peut aussi référencer une skill dans le composeur via sélection explicite ou mention `$skill-name`.

Macro doit charger les skills progressivement :

- catalogue compact au tour agent
- contenu complet de `SKILL.md` seulement sur activation
- ressources et scripts seulement via les outils dédiés

En cas de collision de nom, Macro choisit une skill effective de façon déterministe : projet avant global, puis `.agents`, `.codex`, `.opencode`, `.claude`, puis chemin lexical stable. Le catalogue agent et `$skill-name` ne voient que cette skill effective. Les skills shadowed restent visibles dans les réglages et sélectionnables explicitement par id/source.

Les manifests sont transport-neutres. Les chemins locaux (`rootPath`, `skillFilePath`) restent présents pour les skills locales mais sont optionnels; `location.kind`, `location.uri` et `contentHash` sont les identifiants préférés pour les skills remote ou bundled.

### 18.4 Sécurité

Une skill peut être activée sans être trusted.

Les scripts restent indisponibles tant que la skill n'est pas trusted et que l'option scripts n'est pas activée pour cette skill.

`allowed-tools` est une information déclarative de la skill. Elle ne contourne jamais les modes Macro, la politique d'approbation, le niveau de risque ou les réglages utilisateur.

Toute exécution de script doit passer par la politique d'approbation Macro des outils à risque, capturer la sortie, appliquer un timeout et éviter l'injection de secrets par défaut.

Les chemins hors dossier skill, traversals, fichiers cachés non autorisés et symlinks sortants doivent être refusés.

### 18.5 Cible future : remote et cloud

Cette section décrit un contrat technique potentiel pour une future ligne remote. Elle ne correspond à aucune capacité produit disponible en 0.1. Un runtime remote pourrait exposer les skills sans filesystem local lisible par le frontend avec les opérations :

- `POST /skills/list`
- `POST /skills/get`
- `POST /skills/read-resource`
- `POST /skills/run-script`

Les payloads publics côté frontend utilisent le camelCase. Les kernels distants doivent pouvoir répondre `unsupported`; 404, 405 et 501 sont présentés à l'utilisateur comme une capacité indisponible précise.

La capacité `skills` contrôle `skill_activate` et `skill_read_resource`. La capacité séparée `skillScripts` contrôle `skill_run_script`; elle est false par défaut en remote et doit être déclarée explicitement avant qu'un script cloud soit proposé au modèle.

---

## 19. Modèle d'automatisation et de notification

### 19.1 Appels d'attention

Lorsque l'IA a besoin de l'utilisateur, Macro doit rendre cette demande d'attention explicite.

Exemples :
- question de clarification
- review requise
- blocage d'exécution
- problème d'intégration

### 19.2 Continuité desktop et mobile

La cible produit inclut une supervision distante depuis une application mobile compagnon.

L'utilisateur doit pouvoir :
- suivre l'avancement des tâches
- recevoir les questions
- répondre aux décisions attendues
- reviewer et valider à distance

La création complète de plans depuis mobile n'est pas un besoin central initial.
La supervision distante du mode Implement est la priorité.
Dans la ligne 0.1, cette continuité reste une cible produit : le support stable concerne d'abord l'expérience desktop local-first.

Le raccordement optionnel Macro Pilot utilise une identité GitHub commune au desktop et au compagnon mobile. Le compte n'est pas requis pour le travail local. Le serveur assure l'identité et le relais des échanges ; Macro doit rester ouvert pour exécuter les tâches et fournir leur contenu. Cette supervision n'active pas le kernel headless expérimental décrit en section 20.

Après connexion à Macro Connect, le desktop crée automatiquement son instance avec le nom du périphérique. Les appareils du même compte y accèdent sans appairage. Une révocation explicite reste effective ; elle n’est jamais annulée par une actualisation.

Un téléphone associé dispose de l'accès standard à tous les projets de l'instance, sans configuration de droits par projet. Les conversations Implement restent rattachées à leur tâche réelle ; les conversations du mode Chat sont consultables dans un espace séparé. Les contenus en cours, incomplets ou non transmis doivent être signalés explicitement.

La review distante donne accès au catalogue du diff et à ses fragments pour les changements indexés, non indexés, locaux cumulés et les comparaisons de commits canoniques. L'utilisateur peut approuver ou demander des modifications sans devoir parcourir tous les fichiers. Un verdict porte sur une révision précise et ne réalise aucun stage, commit Git, merge ou push. Une source devenue différente exige une nouvelle review.

Les réglages desktop permettent de consulter le compte et ses sessions, de révoquer une session ou toutes les sessions, de se déconnecter et de confirmer la suppression du compte du relais. Ces opérations conservent les projets et conversations locaux. Recréer un compte ne restaure pas ses anciennes associations.

La section Macro Connect présente le compte et la liste des appareils actifs, dont cet ordinateur. Les détails et la déconnexion de chaque appareil sont accessibles dans son menu. La déconnexion globale et la suppression du compte sont regroupées dans « Gérer le compte » et nécessitent une confirmation. Le dépannage reste replié ; les actions à vérifier ne sont affichées que lorsqu’une intervention est nécessaire.

La disponibilité du contenu est négociée séparément de la gestion du compte et de la supervision existante. Le raccordement de contenu actuel n'est pas annoncé sous Windows ou WSL ; une fonction absente doit rester présentée comme indisponible. Le [contrat public de contenu et de compte](macro-pilot/content-contract-v2.md) précise les échanges. La présence de cette implémentation ne constitue pas une validation d'une installation de relais ou d'un appareil mobile particulier.

### 19.3 Périmètre des notifications

Le système de notification desktop fait partie du produit actuel. L'activation globale des notifications in-app est une préférence locale, sans compte applicatif. Chaque catégorie importante peut aussi être configurée par canal.

Les notifications doivent au minimum couvrir :
- besoin d'attention sur une tâche
- review requise
- exécution bloquée
- exécution terminée

Si le runtime ne supporte pas les notifications bureau, les modes bureau ne doivent pas être proposés et une configuration bureau déjà persistée doit retomber sur une notification in-app plutôt que perdre l'événement.

La catégorie « besoin d'attention sur une tâche » couvre trois transitions : l'apparition d'un questionnaire sans réponse, l'apparition d'une demande d'approbation d'outil et le passage d'une tâche existante vers `InReview`. La clé de la notification combine le type de demande avec l'identifiant du message, de l'appel d'outil ou de la tâche. Une mise à jour du même état ne crée donc pas de doublon. L'hydratation d'un état déjà en attente, la résolution de la demande et une demande déjà affichée dans le contexte actif d'une fenêtre au premier plan ne produisent pas de notification. Une fenêtre inactive ou minimisée reçoit les nouvelles demandes selon les préférences de canal, même si leur conversation ou tâche est sélectionnée.

Le centre de notifications conserve un descripteur de navigation typé, sans callback ni paramètres d'outil. Le bouton d'ouverture reste disponible après relance. Le clic relit la conversation et l'identité durable de la tâche ; une cible supprimée ne change pas la sélection. Les appels à l'action résolus sont retirés dès que leur état chargé permet de le déterminer.

Le plafond de rétention s'applique à l'historique. Les demandes de workflow encore susceptibles d'être actives restent conservées séparément jusqu'à ce que la réconciliation avec les conversations et les tâches chargées confirme leur résolution. Pour une review absente, cette confirmation exige un chargement réussi du même périmètre de catalogue. Une panne ou le chargement d'un autre périmètre conserve la demande. Une activité supérieure au plafond historique ne masque donc pas les actions en attente après une relance.

L'action d'une notification de questionnaire ou d'approbation ouvre sa conversation et sa tâche lorsqu'elle en possède une. L'action d'une review ouvre la tâche dans le mode Implement et restaure sa conversation connue. Le système ne possède pas encore de route stable vers un dépôt ou un fichier précis de la review : la navigation s'arrête donc volontairement au contexte sûr de la tâche.

---

## 20. Cible future : kernel distant et continuité d'exécution

### 20.1 Périmètre

Le kernel distant n'est pas une capacité du produit 0.1. Aucun mode remote ne doit être présenté comme disponible ou supporté dans l'application actuelle.

Une future ligne produit pourra permettre à l'exécution Macro de continuer indépendamment d'une seule session GUI locale. La fondation présente dans le dépôt reste expérimentale et interne jusque-là.

### 20.2 Résultats fonctionnels attendus

Un futur kernel produit devra rendre possibles :
- l'exécution distante des IA
- la continuité entre plusieurs machines desktop
- l'exécution continue sur une machine dédiée ou un serveur hébergé
- la supervision distante depuis un client Macro ou mobile

### 20.3 Scénarios utilisateurs cibles

Une future ligne remote pourra viser les scénarios suivants :

- l'utilisateur démarre sur un desktop puis reprend la supervision sur un laptop
- l'utilisateur quitte son poste et poursuit la supervision depuis mobile
- l'utilisateur exécute Macro sur un serveur dédié au lieu d'un poste local unique

---

## 21. Réglages et contrôle utilisateur

Dans le formulaire d'ajout manuel d'un modèle, le champ ID propose les modèles du catalogue du fournisseur courant. La recherche porte sur leur ID et leur nom. La sélection au clavier ou à la souris renseigne l'ID et propose le nom sans remplacer un nom personnalisé. La saisie libre reste possible. Seule la confirmation du formulaire enregistre le modèle ; la recherche ne déclenche aucun appel réseau.

Macro doit exposer un contrôle utilisateur sur au moins les dimensions suivantes :

- fournisseurs et modèles IA
- disponibilité des outils par mode
- activation, confiance et scripts des skills
- niveau d'automatisation de l'implémentation
- mode d’accès des projets et préparation de leur stockage dans Git
- préférences d'apparence et d'interaction
- raccourcis
- prompts et cadrage du comportement système

La dictée vocale est une action propre du composer, placée immédiatement à
gauche du bouton d'envoi. Un premier clic démarre l'enregistrement et remplace
temporairement la zone d'édition par une visualisation audio. L'utilisateur peut
ensuite arrêter la capture pour transcrire et insérer le texte à la position
d'édition courante, ou arrêter, transcrire et envoyer immédiatement avec l'action
d'envoi dédiée. Dès l'arrêt, la forme d'onde enregistrée reste visible avec une
variation d'amplitude progressive, sans changement de couleur, jusqu'à la
réception de la transcription. Si le nettoyage est activé, le texte brut apparaît
ensuite immédiatement dans le composer avec un balayage discret
sur le texte jusqu'à son remplacement par la version corrigée. L'envoi demandé
attend cette correction ou son fallback vers la transcription brute. Durant ce
nettoyage, le texte reste non modifiable, mais le composer demeure défilable.

Les réglages de dictée doivent permettre de choisir la langue, la durée maximale
d'enregistrement et un fournisseur activé. Les fournisseurs de reconnaissance
vocale sont distincts des fournisseurs de chat. Macro prend en charge les
protocoles OpenAI-compatible et Deepgram, y compris les endpoints locaux
configurables. L'interface doit indiquer clairement si l'audio reste local ou est
envoyé à un service distant. Un fournisseur déclaré local ou sans clé peut utiliser
HTTP pour joindre un service de confiance sur l'interface loopback de la machine ; tout
fournisseur distant authentifié doit utiliser HTTPS.

Un nettoyage intelligent facultatif peut faire relire le texte transcrit par le
modèle actif de la conversation. Il corrige les erreurs probables de
reconnaissance, les hésitations, les répétitions et la ponctuation, et peut
reformuler librement les phrases pour rendre le prompt clair et fluide. Il
s'appuie sur un contexte compact : mode actif, projet, plan, tâche, brouillon et
au maximum les deux derniers messages, tous limités à de courts extraits. Il ne
doit ni répondre au prompt, ni le traduire, inventer des informations ou modifier
son intention et ses contraintes. Cette option est désactivée par défaut. Les
blocs de raisonnement éventuels du fournisseur sont ignorés. Une réponse vide,
une erreur réseau ou un modèle indisponible ne doit jamais faire perdre la
dictée : Macro conserve alors la transcription brute et peut tout de même
l'insérer ou l'envoyer.

Le fournisseur vocal géré `andrologic-speech`, affiché sous le nom Andrologic,
est sélectionné par défaut lorsqu'aucun choix vocal n'a encore été persisté. Il
utilise le modèle public `macro-transcription` sur le gateway Andrologic et
réemploie le jeton d'installation sécurisé du fournisseur `macro-ai`. Aucune clé
utilisateur supplémentaire n'est demandée et aucun secret statique n'est inclus
dans le dépôt ou l'exécutable. Avant l'envoi, Macro convertit la capture en WAV
mono PCM 16 bits à 16 kHz. Le gateway ne conserve jamais l'audio brut ; le texte
transcrit et les métadonnées opérationnelles de la requête figurent dans ses
journaux. En cas de saturation ou d'indisponibilité temporaire, Macro présente
l'erreur renvoyée par le gateway sans envoyer automatiquement une seconde fois
le même enregistrement.

Andrologic est le fournisseur sélectionné par défaut lorsqu'il a pu être activé
et qu'aucune sélection de conversation existante ne doit être restaurée. Il
présente un seul modèle nommé `Macro AI`, inclus dans la bêta. L'interface doit
indiquer clairement que les conversations envoyées à ce fournisseur ainsi que
les métriques d'usage en tokens sont journalisées sur le serveur d'inférence.
L'utilisateur reste libre de sélectionner un autre fournisseur configuré. Le
menu de sélection compact le présente comme une IA incluse avec la bêta, tandis
que les réglages du fournisseur conservent l'information complète sur la
journalisation.

Le produit doit permettre à l'utilisateur de modeler le comportement de l'IA sans nécessiter de modification de code.

Tout raccourci clavier configurable dans les réglages doit correspondre à une
action runtime câblée et à une règle de disponibilité explicite. Si un raccourci
est visible dans les réglages, son effet attendu doit être vérifié par un test
automatisé couvrant le contexte nominal et les contextes où il doit rester inactif.

Matrice fonctionnelle des raccourcis configurables :

| Raccourci | Effet attendu | Contexte |
| --- | --- | --- |
| Ouvrir les réglages | Ouvre les réglages généraux | Global |
| Fermer les réglages | Ferme la modale de réglages | Réglages ouverts |
| Nouvelle conversation | Crée une conversation Chat | Mode Chat |
| Passer en Architect | Active le mode Architect | Hors réglages |
| Passer en Implement | Active le mode Implement | Hors réglages |
| Passer en Chat | Active le mode Chat | Hors réglages |
| Basculer panneau gauche | Ouvre ou ferme le panneau gauche | Global |
| Basculer panneau droit | Ouvre ou ferme le panneau droit | Global |
| Fournisseur suivant | Sélectionne le fournisseur IA suivant disponible | Global |
| Modèle suivant | Sélectionne le modèle IA suivant disponible | Global |
| Stopper le streaming | Arrête la réponse assistant en cours | Réponse en cours |
| Focus input Chat | Place le focus dans le compositeur Chat | Global |
| Prompt précédent | Navigue dans l'historique de prompts vers le précédent | Compositeur focus et mode historique par raccourci |
| Prompt suivant | Navigue dans l'historique de prompts vers le suivant | Compositeur focus et mode historique par raccourci |

L’arrêt réserve la conversation jusqu’à la fin locale confirmée de son exécution,
y compris les outils déjà lancés. Si Macro ne reçoit pas cette confirmation,
le tour affiche une erreur et un nouvel envoi reste bloqué. Une nouvelle demande
d’arrêt peut obtenir la confirmation manquante. Les effets déjà produits par un
terminal ou un outil externe peuvent subsister ; leur résultat reste incertain
lorsque Macro ne peut pas le confirmer.

---

Le composeur réunit fournisseur et modèle dans un seul sélecteur. Son bouton affiche
le fournisseur et le modèle courants. Le menu présente une liste compacte à plat,
avec le modèle à gauche, son fournisseur à droite et une coche sur le couple actif.
Il contient uniquement les modèles activés des fournisseurs disposant d'identifiants
utilisables. La recherche porte sur le fournisseur, le nom, l'identifiant et la
description du modèle, ainsi que sur les noms et familles du catalogue, sans
distinction de casse ni d'accents. La saisie ne change pas la sélection : l'utilisateur
valide un résultat au clavier ou à la souris, ce qui sélectionne le fournisseur et le
modèle ensemble. Le champ garde le focus pendant la navigation avec les flèches ;
Entrée valide le résultat actif et Échap ferme le sélecteur. La fermeture efface la
recherche pour la prochaine ouverture.

Le raisonnement garde un bouton séparé, sans icône, affichant le niveau courant.
Il ouvre une liste simple des seuls niveaux pris en charge par le modèle, avec une
coche sur le niveau actif. Ce bouton est masqué si aucun niveau fiable n'est connu.
Un seul de ces deux menus peut être ouvert à la fois.

## 22. Données, audit et trace historique

### 22.1 Auditabilité

Macro doit conserver suffisamment de métadonnées pour auditer :
- ce qui a été planifié
- comment cela a été structuré
- ce qui a été exécuté
- où un éventuel problème a pu apparaître

### 22.2 Nature historique des artefacts de planification

La conversation et le document AgSDL sont conservés avec le plan. Pour les
plans historiques, les nœuds de stratégie et les branches prédictives restent
durables pour l'audit, sans devenir des objets pilotés après clôture du plan.

Leur utilité principale après exécution est :
- l'audit
- la rétrospective
- la traçabilité

### 22.3 Persistance des métadonnées

Les métadonnées liées aux plans doivent être stockées dans la structure metadata de Macro afin que l'historique ne soit pas perdu.

---

## 23. Exclusions publiques

Les éléments suivants sont exclus de la surface fonctionnelle publique tant qu'ils ne sont pas promus explicitement :

- les workflows internes de debug
- les outils d'inspection réservés au développement de Macro
- les détails internes d'implémentation runtime ou backend

Ces éléments peuvent exister dans l'application, mais ils ne font pas partie du contrat produit utilisateur.

---

## 24. Règles produit non négociables

Les règles suivantes sont fondatrices :

- Le développeur est le pilote ; l'IA est l'exécutant.
- Le mode Architect est le cœur structurant du produit.
- Le mode Implement est piloté par les tâches et orienté review-first.
- Le mode Chat est léger et indépendant.
- Le multi-projet est une capacité de premier plan.
- Un nouveau plan Architect contient sa conversation et son document AgSDL.
- Plusieurs plans peuvent coexister en parallèle.
- Les plans archivés restent lisibles mais non modifiables.
- L'IA construit le document AgSDL avec l'utilisateur ; sa conception ne lance
  pas le graphe. L'utilisateur peut vérifier puis lancer explicitement une
  exécution depuis le panneau droit, avec un message d'entrée.
- Le profil initial exécute les agents via le moteur Macro ou le profil natif
  Codex explicitement sélectionné, leurs transmissions,
  les préparations, les conditions et les outils locaux pris en charge. Les
  compositions, Terminal, les MCP et les autres fournisseurs à processus externe
  restent hors de ce profil ; le chat reçoit les diagnostics détaillés.
  Les outils natifs Codex suivent le sandbox Codex capturé. Les approbations
  d’outils Macro s’appliquent aux outils Macro.
- Les exécutions conservent leur capture et leur historique après rechargement.
  Stop attend une preuve native de terminaison locale. Après un crash, un
  résultat perdu reste signalé et aucun effet n'est rejoué automatiquement.
  L'arrêt ne signifie pas que les fichiers déjà modifiés ont été restaurés.
- La préparation automatique des branches et worktrees concerne les plans
  historiques exécutables, pas les nouveaux plans AgSDL.
- Toute tâche Git complétée se termine par un commit. Une tâche en édition directe se termine par l'acceptation de son checkpoint, sans commit dans le projet utilisateur.
- Une review humaine est obligatoire à la fin de chaque tâche.
- Pour un plan historique, une tâche de finalisation synthétique converge
  depuis les feuilles de la stratégie et pilote l'intégration finale.
- L’édition manuelle du code est prévue comme mécanisme secondaire d’ajustement en revue.
- Les skills guident l'agent sans contourner la politique d'outils.
- Le support du kernel distant fait partie de la cible produit.

---

## 25. Règles de maintenance du document

Ce document doit être mis à jour lorsque :
- un workflow utilisateur change
- une règle produit change
- une nouvelle capacité publique devient une partie du contrat fonctionnel

Ce document ne doit pas être modifié pour :
- des détails d'implémentation bas niveau
- des refactors internes sans impact produit
- des expérimentations temporaires qui ne font pas partie de la cible produit

</details>
