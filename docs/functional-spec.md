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

Les tâches de code et les plans des premières versions ne figurent plus dans l’interface. Macro garde leurs données telles quelles. Les conversations de ces tâches restent lisibles depuis Chat, dans « Archives », sous « Anciennes conversations d’Operate ».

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

- la conception de blueprints avec l’aide de l’IA
- leur lancement et le suivi de leurs exécutions
- les décisions humaines demandées par les agents
- la coordination de plusieurs projets reliés dans un même espace de travail
- la conservation d'une trace des versions et des exécutions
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
La conception ne lance pas les agents du graphe.

Operate affiche les instances d’agents et les exécutions AgSDL. Une demande humaine ouvre l’exécution à laquelle elle appartient. Le panneau Architect conserve le démarrage et l’arrêt du profil natif qualifié (section 7.1).

### 5.2 Unités fonctionnelles principales

Macro s'appuie sur les unités suivantes :

- workspace
- groupe de projets
- projet
- conversation
- blueprint et ses composants
- exécution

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

### 6.4 Blueprint

Un blueprint est ce que l’utilisateur conçoit dans Architect et lance dans Operate. Il réunit une conversation de conception, un brouillon modifiable et des versions numérotées en lecture seule. Une exécution est un blueprint lancé.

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
composant dans un brouillon. Les outils et ressources modifiables restent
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
enregistrent le document dans le brouillon.
La revue montre les composants modifiés et permet de déplier leurs valeurs avant
et après. Un changement de modèle marque les appels de l’agent concerné ; une
simple remise en forme du document n’affiche pas de revue vide.
Le bouton d’agrandissement ouvre le visualisateur dans une modale sans modifier
la disposition des panneaux.
Les anciennes stratégies sont converties en déclarations AgSDL descriptives,
avec conservation de leurs données et affichage explicite de leurs dépendances.
L’ancienne interface de stratégie et ses outils de rédaction ne sont plus exposés.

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

La direction d'interface conserve navigation des blueprints à gauche, conversation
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

Sans sélection dans Operate, le centre propose « Lancer un blueprint ». Depuis Architect, « Lancer » ouvre la préparation sur la version choisie ou propose d’enregistrer le brouillon modifié. Dans Operate, la dernière version du système choisi est proposée. Un écran regroupe les champs requis et les vérifications. L’exécution rejoint le projet de son blueprint. Le récapitulatif dépliable permet de modifier la version, le nom proposé et le dossier. Les autorisations demandent un accord explicite si nécessaire. Le nom est enregistré avec l’exécution. La préparation reste dans l’éditeur et le passage à Operate se fait au démarrage effectif.

Chaque lancement manuel crée par défaut un sous-dossier dans « Documents/Macro ». Les paramètres généraux permettent de modifier le dossier parent. Depuis le récapitulatif, l’utilisateur peut choisir un autre dossier pour cette exécution. Après un lancement manuel, l’exécution s’ouvre automatiquement. Si l’utilisateur a changé de conversation ou de mode pendant le démarrage, une notification propose « Voir l’exécution ».

La colonne « Tâches » réunit les conversations de toutes les exécutions. Chaque instance d’agent a sa propre carte. Une question ou une approbation fait remonter cette carte dans la liste. Une demande sans instance et un résultat à lire restent directement accessibles. Pendant le suivi d’une exécution, les tâches en cours remontent dans la liste. Une demande assortie d’une échéance reste prioritaire.

Sélectionner une carte ouvre sa conversation au centre et laisse la liste en place. « Par exécution » permet d’isoler une exécution depuis les filtres ou le menu d’une carte. Une fois le panneau fermé, chaque filtre actif peut être retiré au-dessus de la liste sans fermer le fil ouvert. Dans le panneau, « Effacer les filtres » conserve la recherche. Le bouton « Graphe » du chat ou le menu de la carte affiche le graphe à la demande. Une étape qui a utilisé plusieurs instances permet de choisir le passage à relire.

Operate, Architect et Chat partagent le rendu des messages. Le fil présente les échanges et résultats fournis par le moteur. La saisie libre dépend de l’instance et de l’état de l’exécution. Les questions, les approbations et les demandes privées emploient leurs contrôles dédiés. Changer de fil conserve les brouillons ordinaires et la position de lecture pendant la session. Une saisie privée reste dans son formulaire.

La demande de décision apparaît comme un message dans le fil. Les choix et le commentaire occupent la zone de réponse habituelle en bas de la conversation. Aucune option n’est présélectionnée. L’utilisateur peut ajouter un commentaire et changer de choix avant de confirmer. Dans le commentaire, Entrée insère un saut de ligne. Seul le bouton de confirmation envoie la réponse. Une fois la réponse traitée, le fil distingue la décision enregistrée du statut de l’exécution. Quand une seule décision sans agent associé reste à prendre, une tâche terminée peut ouvrir cette demande directement.

Quand une exécution est sélectionnée, le premier onglet, « Exécution », est permanent et montre le graphe et le suivi. Le bouton d’ajout ouvre à côté les fichiers de l’exécution, des terminaux et des pages web, chacun dans son onglet. « Fichiers » montre en lecture seule ce que les agents ont produit dans le dossier de travail. Un fichier s’ouvre dans son propre onglet, avec une mise en forme pour le Markdown. « Ouvrir le dossier » affiche le dossier dans le gestionnaire de fichiers, notamment pour les formats sans aperçu. Un terminal s’ouvre dans le dossier de travail de cette exécution, même terminée. Chaque exécution garde ses propres onglets. Supprimer l’exécution ferme ses terminaux et ses pages. Une exécution distante ou sans dossier local conservé n’a ni fichiers ni terminal. Si le dossier a disparu, Macro l’indique.

Dans l’application de bureau, « Navigateur » charge les pages HTTPS et les prévisualisations HTTP en boucle locale dans une vue web isolée. Chaque onglet possède son historique, son titre, une recherche dans la page et une commande de copie de l’adresse. Changer d’exécution ou masquer le panneau garde les pages en mémoire. L’utilisateur peut décharger une page après confirmation, puis recharger son adresse. Fermer un onglet, supprimer l’exécution ou recharger Macro libère la vue. Les demandes de nouvelle fenêtre nécessitent un choix explicite. Les téléchargements passent par le navigateur externe.

Cliquer sur un lien de serveur local dans le terminal d’Operate ouvre une prévisualisation dans la même exécution. L’utilisateur peut agrandir le navigateur, puis retrouver la largeur du panneau. Les formats téléphone, tablette et bureau permettent de vérifier les dimensions et l’orientation de la page. Ils conservent le moteur du navigateur courant. Le zoom de page est indépendant du zoom de Macro.

Sur le bureau, la navigation est temporaire par défaut. Les profils Macro nommés conservent les données des sites sur la machine entre les exécutions et les redémarrages. Le choix précède la première navigation et reste fixe pour l’onglet. La suppression des données nécessite la fermeture de ses onglets et une confirmation. Seuls les onglets temporaires permettent les captures. L’utilisateur peut annoter un extrait de page et le copier.

L’utilisateur peut ouvrir directement une adresse dans Chrome pour utiliser son gestionnaire de mots de passe et ses clés d’accès. La connexion reste dans Chrome. La démo web affiche les sites qui autorisent l’intégration, garde l’historique des adresses soumises et permet d’ouvrir une adresse dans un onglet du navigateur.

Le diagnostic local s’active à la demande sur un aperçu temporaire. Il compte les incidents de console et de chargement et permet de copier un rapport limité aux catégories et mesures numériques. Masquer ou quitter la page arrête le suivi.

L’utilisateur peut enregistrer jusqu’à 30 secondes de la vue locale temporaire, sans son. Il revoit la séquence avant de la supprimer ou de l’exporter en PNG animé. Le changement de document ou le masquage de la page annule la capture en cours.

Sur le bureau, une page chargée peut occuper une fenêtre indépendante pendant que l’utilisateur travaille dans la même exécution. Le panneau conserve les commandes. Fermer la fenêtre, changer d’exécution ou ouvrir la conversation d’une instance d’agent rattache la page sans la recharger. Les outils de capture du panneau restent désactivés pendant le détachement.

Les filtres regroupent le choix du projet, du système et de l’exécution, les boutons « En cours », « Terminées », « Reportées » et « Archives ». Fermer le panneau conserve les filtres choisis.

Le menu d’une tâche permet de la reporter à une échéance rapide, à une date et une heure choisies, pour une durée personnalisée ou sans échéance. Une durée personnalisée peut être enregistrée comme raccourci réutilisable. La tâche indique son heure de retour dans « Reportées », où l’on peut modifier ou annuler le report. Le report est enregistré localement et laisse la tâche travailler en arrière-plan. Pendant que Macro fonctionne, une nouvelle question, une approbation, un message de l’utilisateur ou un échec peut mettre fin au report avant l’échéance.

Quand la fenêtre est étroite, la liste et le graphe s’affichent à tour de rôle pour garder la conversation visible. Un ancien profil enregistré sous `Implement` rouvre Operate.

#### Brouillons, file d’attente et reprise

Macro persiste localement le brouillon non envoyé de chaque composer. Les sélections AgSDL utilisent les mêmes références que les skills et les fichiers : leur identité et leur révision sont sauvegardées avec le brouillon. Le texte, les images collées et les références de contexte sont isolés par conversation ou par contexte de tâche et reviennent après un redémarrage complet. Un envoi accepté efface le brouillon envoyé. Un échec le conserve. La restauration respecte les modifications faites pendant l’envoi et ne rattache pas les anciennes références à une nouvelle saisie. L’édition d’un message reprend ses références enregistrées ; annuler cette édition rend le brouillon précédent. L'archivage ou la suppression définitive d'une conversation efface son brouillon, et Macro ignore au chargement tout brouillon invalide, archivé ou rattaché à une conversation absente.

La sauvegarde des brouillons applique les mêmes limites que leur restauration. Si un brouillon dépasse une limite, Macro garde sa dernière copie enregistrée et laisse la version en cours dans le composeur. Les brouillons valides des autres conversations restent sauvegardables. Si le document déjà enregistré est illisible, Macro le préserve et signale l’erreur. Un chargement des conversations en échec ne suffit pas à supprimer leurs brouillons.

Un message accepté en file pendant un tour actif est sauvegardé localement avec son mode, son blueprint, ses références et son choix de modèle. La navigation suivante ne change pas cette intention. Macro conserve la soumission jusqu'à la sauvegarde du message et de ses images. Après une interruption ou un redémarrage, un panneau de récupération persistant permet de modifier le texte d'un message encore en attente, de le retirer ou de réessayer l'envoi, même lorsque les notifications sont désactivées. Un message déjà enregistré ne peut plus être modifié ni renvoyé. Les droits et les secrets sont relus avant l'exécution. Une conversation archivée garde sa file suspendue ; sa suppression définitive supprime aussi sa file.

La sauvegarde locale du profil inclut les instructions en file et les réponses assistant de secours. Leur restauration conserve le texte et les identités, sans déclencher d'envoi. Une archive ancienne qui omet ces données remplace aussi ce périmètre : les valeurs plus récentes sont retirées du profil actif après conservation dans la copie de récupération. La restauration ne fusionne pas les profils et ne réassocie pas les chemins des projets.

Macro démarre même si une restauration est interrompue. Si la récupération
échoue, l’écran de récupération s’affiche avant l’ouverture de la base de
données et de la configuration. Macro conserve le journal et l’archive du
profil précédent. L’écran permet de relancer la récupération, d’afficher
l’archive ou le dossier de récupération et de copier le diagnostic.

Le chat affiche au même emplacement flottant les informations et erreurs liées à la composition : erreur d'exécution Macro, incompatibilité entre une skill et le modèle choisi et conversation archivée. Ces notices restent au-dessus des contrôles sans modifier la hauteur du composer. Les réponses d'erreur de l'agent restent dans la transcription à laquelle elles appartiennent. Les questionnaires, les demandes d'approbation et la barre d'objectif gardent leurs interfaces dédiées, car l'utilisateur doit pouvoir agir directement dessus.

Le chat n'affiche pas le nombre ni les détails des tentatives de génération. Les interruptions de réponse et les erreurs gardent leurs notices dédiées. L'historique conserve l'identité de chaque requête fournisseur, y compris les renvois internes des transports HTTP et natif, son texte brut et la portion retenue dans la réponse. Les tentatives partielles ou abandonnées et les chevauchements retirés restent enregistrés séparément. Un coût non attribuable à une tentative reste inconnu, jamais nul. La continuation d'une réponse incomplète se fait dans la session courante ; un redémarrage ne relance pas automatiquement la génération. Les tokens d'une tentative encore en cours au moment d'un crash peuvent manquer dans l'historique.

### 7.3 Mode Chat

Le mode Chat est un mode de support indépendant.

Son objectif est de permettre à l'utilisateur de :
- poser des questions rapides d'ordre technique ou documentaire
- attacher des fichiers à une conversation
- utiliser certains outils web et MCP
- activer un terminal généraliste pour exécuter des commandes approuvées sur l'ordinateur
- conserver une continuité de travail dans l'application sans entrer dans tout le workflow Macro

Le mode Chat n'est pas rattaché par défaut à un contexte projet autonome.

Une instruction mise en file reste récupérable après sa sauvegarde tant que l’assistant n’a pas démarré. Réessayer reprend le message existant. Si le démarrage a pu avoir lieu, Macro demande de vérifier la réponse et les effets des outils avant de retirer l’entrée de récupération et de continuer manuellement. Une direction ne devient consommable qu’après sa sauvegarde, par le tour auquel elle était destinée. Si ce tour s’est terminé pendant la sauvegarde, Macro conserve le message et signale sa non-transmission.

Une direction pendant un tour actif est enregistrée dans la même file de récupération avant toute écriture DB et livraison au modèle. Elle conserve l'identité de son message utilisateur, ses images et le tour d'origine. La compaction et la dernière requête autorisée du budget ne la consomment pas. Une fin de tour, Stop ou un redémarrage laisse les directions restantes récupérables ; Réessayer reprend le même message sans doublon. Une remise possible au modèle exige une vérification manuelle des effets avant toute nouvelle exécution. Le retrait de l'entrée livrée exige une vraie fin de requête et l'enregistrement confirmé de l'assistant correspondant. Ce suivi local ne confirme pas l'application sémantique de l'instruction. Les passages de conversation acceptés restent identiques à la reprise, après vérification de l'accès à leur source. Supprimer un tour invalide aussi ses directions dont l'enregistrement est encore en cours. Si le retrait local refuse après la suppression, l'entrée restante ne peut plus être exécutée et demande un retrait manuel. Les placeholders vides abandonnés ne réapparaissent pas au rechargement.

Chaque conversation fonctionne indépendamment, avec le contexte que l’utilisateur lui fournit.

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

- exécutions et conversations des agents en mode Operate
- historique ou navigation de conversations en mode Chat
- navigation directe dans les projets et les blueprints en mode Architect

Chaque panneau gauche propose une recherche locale propre à son mode. Operate
recherche dans les conversations d’agents, Chat dans les titres, descriptions et messages des conversations, et Architect
dans les blueprints. Une icône compacte dans l'en-tête du panneau ouvre le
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

Les filtres des listes principales survivent aux changements de mode et aux redémarrages. Operate conserve le projet et le statut. Les archives de Chat et d’Architect gardent leur propre choix d’affichage.

Operate propose « En cours », « Terminées », « Reportées » et « Archives ». Une question, une approbation ou un échec remonte en tête de liste. Les filtres ne modifient aucun état moteur.

Les requêtes de recherche et les filtres propres aux boîtes de dialogue ou au terminal restent limités à la session d’interaction en cours.

En mode Architect, le panneau gauche présente les projets de la bibliothèque puis leurs blueprints. Sélectionner un blueprint ouvre son brouillon et sa conversation.

Dans les trois modes, le clic droit du panneau gauche propose les actions de l’élément visé sans l’activer ni changer le contexte courant.

En mode Chat, archiver ou supprimer se fait conversation par conversation, depuis son menu.

Le navigateur complet des projets sépare lui aussi les projets actifs des
archives. Archiver un groupe archive chacun de ses projets sans retirer le
groupe ni les conversations liées. La restauration remet
chaque projet dans son statut antérieur à l'archivage. Un projet peut être
archivé ou restauré individuellement, y compris lorsqu'il appartient à un
groupe.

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

- visualisateur du blueprint
- graphe, fichiers, terminaux et pages d’une exécution
- contexte ou outils

### 8.7 Modales

Les modales servent aux opérations ponctuelles qui ne doivent pas surcharger la surface principale.

Exemples :

- réglage de l'application
- lancement d’un blueprint

---

## 9. Projets

Un projet est un classeur d'Architect. Il porte un nom et range des blueprints,
leurs versions et leurs exécutions. Il n'est lié ni à un dépôt de code ni à un
dossier choisi par l'utilisateur.

- Un projet se crée dans Architect.
- Une exécution suit le projet de son blueprint. Le lancement ne demande pas de projet.
- Operate affiche ce projet et permet de filtrer avec la même liste qu'Architect.
- Chat reste en dehors des projets.

Les anciens projets de code ne sont plus affichés ni modifiables. Leurs dossiers
et leur registre restent intacts sur le disque, et les conversations qui les
citent gardent cette référence.

## 14. Outils et approbations

### Approbations interrompues

Une demande d'approbation d'outil survit au redémarrage comme demande interrompue.
Le footer propose de reprendre dans un nouveau tour ou d'ignorer la demande.
La reprise recharge le contexte actuel et applique la politique d'outils courante.
Elle ne vaut pas approbation de l'ancienne commande et ne restaure aucun droit de
session. L'agent doit vérifier les effets déjà produits avant de répéter une action.
La demande initiale reste consultable dans l'historique. Si le nouveau tour échoue
avant tout envoi, la demande reste disponible. Le refus, l'arrêt, la suppression,
et l'archivage invalident l'attente.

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

### 14.7 Outils des agents et bornes de sortie

Les agents de Chat et d'Architect n'ont plus d'outils de fichiers ni de Git : ces outils travaillaient dans les dossiers des anciens projets de code. Un agent lit les fichiers joints à la conversation avec `read_file`, lit et modifie la configuration avec les outils `config_*`, et passe par le terminal, avec approbation, pour toute autre commande. Les anciennes conversations continuent d'afficher les appels déjà enregistrés.

Le pont Copilot doit relayer au frontend tous les outils de Macro, dont `web_fetch` : son approbation technique par le SDK ne remplace jamais la décision de sécurité de Macro. Une récupération de page approuvée doit refuser les hôtes locaux, privés, réservés et link-local, y compris derrière une résolution DNS ou une redirection. Elle doit rester indisponible lorsqu'aucun transport capable de garantir ce confinement n'est présent.

Les commandes lancées par les outils terminal doivent borner leur durée, leur mémoire de sortie et le temps consacré au drainage final de stdout/stderr. Une sortie tronquée conserve un début et une fin identifiables, avec le volume omis. L'annulation de la génération doit terminer le groupe de processus et ses descendants, y compris lorsqu'elle arrive pendant le démarrage, sans interrompre les sessions PTY des commandes de tâche.

Tout résultat textuel d'outil dépassant 50 Kio doit être remplacé dans le contexte par un aperçu borné conservant son début et sa fin. Le contenu complet ne peut être annoncé sous une adresse `tool-output://…` qu'après sa persistance durable comme pièce jointe de la conversation ; il peut alors être relu par pages avec `read_file`. Si cette persistance échoue, l'aperçu doit rester borné sans exposer d'adresse inutilisable. Les fichiers joints et ces sorties récupérables doivent exposer des pages numérotées et un curseur opaque ; le mode brut paginé doit permettre de récupérer sans perte les contenus constitués d'une seule ligne très longue.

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

### 17.5 Accès aux outils

Dans les paramètres, la rubrique « Serveurs MCP » permet de gérer les
serveurs et de consulter leurs outils. Le filtre « À vérifier » affiche les
serveurs activés hors ligne ou en erreur. « Vérifier » teste la connexion et
actualise le catalogue. Une demande d’authentification propose « Connecter ».
La liste affiche uniquement le nom de la commande locale ou l’hôte HTTP.

Le formulaire accepte les variables d’environnement et les en-têtes HTTP
ligne par ligne ou par collage dans un champ de nom vide. Les valeurs
masquées sont conservées si le champ reste vide. Pour OAuth, Macro propose
l’enregistrement automatique du client, la saisie d’un identifiant existant
ou la saisie d’une URL de métadonnées.

Les interrupteurs des outils intégrés dans la boîte à outils du Chat
s’appliquent à la conversation ouverte.
Chaque nouvelle conversation hérite des outils autorisés pour le Chat. Les
désactivations sont mémorisées localement par conversation et ne modifient
pas les paramètres globaux. Les restrictions enregistrées dans la configuration
globale ou héritées de l’ancienne boîte à outils du Chat restent en vigueur.
Changer de conversation pendant une réponse ne change pas les réglages du
fil qui exécute les outils.

Macro n’intègre pas de recherche web. L’outil `web_fetch` (« Lire une page web »)
lit une adresse précise. Si la lecture est désactivée dans la configuration
globale, la boîte à outils ajoute uniquement le lien, sans contacter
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

Sur ordinateur, la mise en route et les réglages généraux définissent le niveau
de permission par défaut de l’assistant. Dans la zone de saisie de Chat et
d’Architect, chaque conversation peut suivre ce défaut ou retenir son propre
niveau Strict, Automatique ou YOLO. Automatique est le réglage initial.
Un choix plus permissif reste soumis aux
restrictions de projet. Le passage à YOLO exige une confirmation. Les
[permissions de la conversation](assistant-permissions-integration.md)
ne modifient pas les droits des agents définis par le blueprint AgSDL.

La disponibilité de ces outils doit être configurable. Le terminal apparaît comme un seul outil dans l'interface, même si son contrat technique distingue la création de session, l'exécution, la lecture et l'arrêt. L'outil terminal agentique n'a aucune identité de projet ou de workspace dans son contrat. Il peut démarrer dans n'importe quel répertoire existant, que la conversation possède ou non un workspace de contexte. Chaque commande exige une approbation explicite et distincte dans tous les modes où l'outil est disponible, y compris au niveau de risque YOLO. Une approbation terminal ne peut jamais être mémorisée pour la conversation.

Les terminaux d’une exécution sont distincts de ceux de l’outil terminal agentique.

---

## 18. Skills

### 18.1 Objectif fonctionnel

Les skills permettent à l'utilisateur d'ajouter des instructions agent réutilisables sans modifier le code de Macro.

Elles servent à orienter le comportement de l'IA dans Architect et Chat. Elles ne remplacent pas MCP et ne doivent pas créer de nouveaux outils externes arbitraires.

### 18.2 Format et sources

Une skill locale est un dossier contenant :

- `SKILL.md` prioritaire (`skill.md` est accepté en compatibilité avec diagnostic)
- frontmatter YAML AgentSkills avec `name` et `description`
- champs optionnels `license`, `compatibility`, `allowed-tools` et `metadata`
- dossiers optionnels `references/`, `assets/` et `scripts/`

La bibliothèque de l’application de bureau analyse les sources utilisateur activées.

- Agents utilise `~/.agents/skills`.
- Codex utilise `~/.codex/skills`.
- OpenCode utilise `~/.config/opencode/skills`, `~/.config/opencode/skill`, `~/.opencode/skills` et `~/.opencode/skill`.
- Claude utilise `~/.claude/skills`.
- Les dossiers personnalisés acceptent un chemin absolu ou un chemin commençant par `~/`, `${home}/` ou `${configDir}/`. Les identifiants des sources intégrées sont réservés.

Dans Paramètres > Skills, « Dossiers » distingue les sources parcourues des dossiers d’installation. L’import copie la skill dans le dossier utilisateur choisi par défaut (initialement `~/.agents/skills`). La création permet de choisir la destination. L’utilisateur peut ajouter une destination aux sources ou réactiver la source correspondante. Retirer un dossier de la configuration conserve ses fichiers.

Les paramètres de projet enregistrés sont conservés. L’application ne transmet actuellement aucun projet à la découverte ou à l’installation et masque les destinations de projet. Quand une source ou une skill est illisible, la bibliothèque signale le problème et conserve les autres résultats disponibles.

Macro ne propose pas encore de catalogue en ligne ni d’installation directe depuis GitHub.

La validation est lenient pour l'usage mais explicite dans l'UI :

- `isValid` signifie que Macro peut charger la skill
- `specCompliant` signifie que la skill respecte strictement les contraintes AgentSkills
- les diagnostics distinguent erreurs bloquantes et warnings de compatibilité
- les noms de skills sont comparés après normalisation Unicode NFKC
- les lettres et chiffres Unicode minuscules sont acceptés; uppercase, underscores, tirets en début/fin, doubles tirets et mismatch avec le dossier restent des warnings lenient
- tout champ de frontmatter hors `name`, `description`, `license`, `compatibility`, `metadata` et `allowed-tools` produit un warning `unexpected_frontmatter_field`

### 18.3 Activation et contexte

Les skills découvertes sont désactivées par défaut. Après un import ou une création, Macro active la skill retrouvée au même emplacement réel et au contenu identique, en laissant les scripts désactivés. Si Macro ne peut pas identifier cette skill dans les sources actives, les autorisations restent inchangées et une notification propose de vérifier les dossiers. Si la copie réussit mais que l’actualisation ou l’activation échoue, Macro indique que la skill est installée.

Dans Paramètres > Skills, « Bibliothèque » permet de rechercher une skill et de filtrer la liste des skills valides et activées. La liste et la fiche permettent de désactiver une skill même si elle est devenue invalide. Sa fiche donne accès à `SKILL.md`, au dossier local, aux diagnostics et aux autorisations de scripts. Dans le composeur, l’utilisateur peut sélectionner une skill ou la mentionner avec `$skill-name`.

Macro doit charger les skills progressivement :

- catalogue compact au tour agent
- contenu complet de `SKILL.md` seulement sur activation
- ressources et scripts seulement via les outils dédiés

Si plusieurs skills utilisateur portent le même nom, la version valide de priorité la plus élevée l’emporte. Les priorités intégrées vont de 100 à 400. En cas d’égalité, Macro départage les sources dans l’ordre Agents, Codex, OpenCode, Claude, puis les sources personnalisées, et enfin par chemin et identifiant. Le catalogue de l’agent et `$skill-name` utilisent la version prioritaire. Les autres versions restent visibles dans les réglages et peuvent être sélectionnées explicitement par source.

Les manifests sont transport-neutres. Les chemins locaux (`rootPath`, `skillFilePath`) restent présents pour les skills locales mais sont optionnels; `location.kind`, `location.uri` et `contentHash` sont les identifiants préférés pour les skills remote ou bundled.

### 18.4 Sécurité

L’activation d’une skill et l’autorisation de ses scripts sont indépendantes. Les scripts ne peuvent s’exécuter que si la skill est activée et si l’utilisateur a autorisé sa version actuelle. Lorsque son contenu change, l’utilisateur doit vérifier la nouvelle version et l’autoriser à nouveau.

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
- approbation d'outil
- blocage d'exécution

### 19.2 Continuité desktop et mobile

La cible produit inclut une supervision distante depuis une application mobile compagnon.

L'utilisateur doit pouvoir :
- suivre l'avancement des exécutions
- recevoir les questions
- répondre aux décisions attendues
- reviewer et valider à distance

Dans la ligne 0.1, cette continuité reste une cible produit : le support stable concerne d'abord l'expérience desktop local-first.

Le raccordement optionnel Macro Pilot utilise une identité GitHub commune au desktop et au compagnon mobile. Le compte n'est pas requis pour le travail local. Le serveur assure l'identité et le relais des échanges ; Macro doit rester ouvert pour travailler et fournir le contenu. Cette supervision n'active pas le kernel headless expérimental décrit en section 20.

Dans Macro Connect, « Autoriser l’accès à cet ordinateur » est activé par défaut et peut être désactivé avant la connexion à GitHub. Ce choix est propre au profil local et persiste après une déconnexion ou un redémarrage. Si l’accès est activé, Macro enregistre automatiquement cet ordinateur sous son nom système. Les appareils du même compte peuvent alors accéder à tous ses projets sans appairage tant que Macro est ouvert. Une révocation explicite reste effective après une actualisation ou une réactivation.

Désactiver l’accès arrête sur cet ordinateur la réception des nouvelles demandes, la diffusion des changements et l’écoute des transferts. Les opérations déjà engagées ne sont pas annulées. Le compte reste connecté et les autres appareils restent associés.

Chat réunit les conversations locales et celles des ordinateurs accessibles dans la même liste, même quand l’accès entrant est désactivé sur cet ordinateur. Chaque ligne indique la date et, selon l’origine du fil, le nombre de messages locaux ou le nom du poste distant. Une activité en cours apparaît à côté du titre. Le menu de gestion reste réservé aux conversations locales. Les épingles, le tri par date et les archives s’appliquent aux deux sources, y compris dans les résultats de recherche. La recherche distante porte sur le titre, la description et le nom de la machine pour les pages chargées. Le lecteur consulte jusqu’à deux ordinateurs à la fois et permet de passer aux suivants.

Architect regroupe les blueprints distants par ordinateur et par projet dans la bibliothèque. La sélection affiche la conversation de conception lorsqu’elle existe et, avec l’extension `architect-design-1`, le graphe du brouillon enregistré. Le graphe reprend les étapes, les intervenants et les liens du flux principal. Il se consulte et s’agrandit comme en local. L’agent peut modifier le brouillon depuis la conversation. La gestion directe de la bibliothèque, des versions et du lancement reste sur le poste d’origine.

Operate intègre les exécutions issues des versions archivées dans la file et affiche leur résumé (système, version, état, nombre de fils et dates disponibles). Les filtres propres à un projet, à un système ou à une exécution locale restent locaux.

Ces deux modes nécessitent la capacité `workspace-navigation-1` sur le relais et le poste distant. Sans elle, Chat reste disponible selon ses propres autorisations. Dans les trois modes, consulter un élément distant conserve la sélection locale et masque ses outils d’édition. Fermer la vue ou sélectionner un élément local rend la main au mode courant.

Un fil distant reprend l’en-tête, les bulles et la zone de saisie de Chat. Le nom de l’ordinateur apparaît sous le titre. Les messages restent en texte brut. Le bouton de copie disparaît dès que la consultation devient passive. Cette consultation laisse le brouillon local intact et ne marque aucune réponse comme lue. Chat et Architect permettent de répondre dans un fil existant non archivé lorsque le poste prend en charge `conversation.send`, que la session dispose des droits de consultation et de réponse et que les derniers messages sont affichés. L’envoi de messages est suspendu pendant une génération ou dans l’attente d’une réponse ou d’une approbation. Dans Architect, le brouillon doit être modifiable et lié à une conversation avec un modèle configuré. Sans l’extension, la conversation reste en lecture seule. Operate reste en lecture seule à distance.

Quand le poste distant propose l’action `answer` pour une question de l’agent, le questionnaire habituel de Chat remplace la zone de saisie. Les réponses partielles restent en mémoire pendant la session, même si on change de conversation. Macro envoie toutes les réponses ensemble après validation de la dernière étape. Si le questionnaire change sur le poste distant, Macro écarte les réponses de l’ancienne version. Les demandes de secrets restent sur le poste d’origine.

Pour une demande d’outil, Chat et Architect affichent le même panneau qu’en local si la session dispose des droits de consultation et d’approbation. Le refus peut inclure un motif. « Autoriser une fois » est disponible pour un appel MCP sans argument quand le serveur et l’outil sont identifiés exactement et que l’action n’est pas signalée comme destructive. Pour les autres demandes, le panneau indique sur quel ordinateur vérifier les détails et donner son accord. Les commandes, chemins et arguments restent sur ce poste. Les autorisations pour toute la conversation se donnent en local.

Si un autre ordinateur autorise la création et la réponse, le bouton « Nouvelle conversation » propose cet ordinateur et le poste local. Sinon, le bouton conserve son action locale. Choisir un poste distant ouvre un brouillon sans créer de conversation locale. Le compositeur présente les modèles annoncés par ce poste et propose un projet uniquement si le poste en publie. Le Chat de Macro démarre actuellement hors projet. Le niveau d’autonomie de l’agent reste celui du poste d’exécution.

Dans Chat, les raccourcis ciblent le fil affiché. « Nouvelle conversation » ouvre un brouillon sur le même ordinateur si celui-ci autorise la création. « Arrêter » agit sur la réponse en cours de ce fil. Si l’action est indisponible, le raccourci reste sans effet sur la conversation locale. Chaque ordinateur conserve son brouillon de nouvelle conversation en mémoire pendant la session, y compris lors d’un changement de mode.

La première tentative d’envoi crée le fil sur le poste choisi. Macro vérifie le modèle, recharge la conversation et n’envoie le message que si le fil est toujours vide et disponible. En cas de confirmation perdue, une nouvelle tentative reprend la même création tant que le brouillon est conservé. Si la création a réussi mais que la configuration ou l’envoi échoue, un fil vide peut rester sur le poste distant.

Le champ accepte du texte seul, jusqu’à 4 000 caractères. Entrée envoie le message et Maj + Entrée ajoute une ligne. Le poste distant conserve le projet, le fournisseur et le modèle du fil. Les brouillons distants sont conservés en mémoire par session, ordinateur et conversation. Une confirmation manquante conserve la demande initiale pour une nouvelle tentative explicite. L’acceptation confirme la prise en charge du message par le poste distant.

Pendant la génération, le fil affiche l’activité de l’agent. Le bloc « Réflexion » permet de déplier les passages que le poste distant autorise à partager. La réponse apparaît automatiquement après vérification par le poste distant. Si le poste autorise l’interruption, « Arrêter » cible uniquement la génération affichée. Le brouillon du message suivant est conservé.

Le menu d’une conversation locale éligible propose séparément de la transférer si les deux ordinateurs autorisent l’accès et si la destination accepte les réponses. Le modèle d’origine est conservé quand il est disponible. Après transfert, la copie locale reste en lecture seule.

Un téléphone associé dispose de l'accès standard à tous les projets de l'instance, sans configuration de droits par projet. Les conversations du mode Chat y sont consultables. Les anciennes tâches de code n’y figurent plus. Les contenus en cours, incomplets ou non transmis doivent être signalés explicitement.

Les réglages desktop permettent de consulter le compte et ses sessions, de révoquer une session ou toutes les sessions, de se déconnecter et de confirmer la suppression du compte du relais. Ces opérations conservent les projets et conversations locaux. Recréer un compte ne restaure pas ses anciennes associations.

La section Macro Connect distingue le compte GitHub, la disponibilité de cet ordinateur et les autres appareils associés. La dernière activité d’un autre appareil ne garantit pas sa disponibilité. Son menu permet de le déconnecter. « Gérer le compte » regroupe la déconnexion locale, la déconnexion de tous les appareils et la suppression du compte Macro Connect. Ces deux dernières actions nécessitent une confirmation. L’aide au dépannage est accessible depuis la ligne de cet ordinateur.

La disponibilité du contenu est négociée séparément de la gestion du compte et de la supervision existante. Le raccordement de contenu actuel n'est pas annoncé sous Windows ou WSL ; une fonction absente doit rester présentée comme indisponible. Le [contrat public de contenu et de compte](macro-pilot/content-contract-v2.md) précise les échanges. La présence de cette implémentation ne constitue pas une validation d'une installation de relais ou d'un appareil mobile particulier.

### 19.3 Périmètre des notifications

Le système de notification desktop fait partie du produit actuel. L'activation globale des notifications in-app est une préférence locale, sans compte applicatif. Chaque catégorie importante peut aussi être configurée par canal.

Les notifications doivent au minimum couvrir :
- besoin d'attention sur une conversation ou une exécution
- exécution bloquée
- exécution terminée

Les questions et approbations, les réussites et les erreurs ou interruptions ont chacune deux canaux indépendants, dans Macro et sur le bureau. Les autres notifications restent locales. Les anciens profils conservent leur réglage de fin d’exécution pour les erreurs tant qu’aucun choix distinct n’a été enregistré.

Quand le bureau est indisponible, Macro masque les choix incompatibles. Si le bureau est le seul canal choisi et que Macro est au premier plan, que la permission est refusée ou que l’envoi échoue, l’alerte apparaît dans Macro. Un doublon ou une demande déjà résolue ne doit pas déclencher ce repli. Le test de bureau indique si la demande a été transmise au système, sans garantir son affichage.

Les demandes simultanées d’une exécution restent indépendantes de la priorité d’affichage dans Operate. Ouvrir une demande ferme sa bannière. Le centre la conserve jusqu’à confirmation de sa résolution par l’exécution chargée, y compris après un redémarrage ou une déconnexion temporaire.

La catégorie « besoin d'attention » couvre l'apparition d'un questionnaire sans réponse et celle d'une demande d'approbation d'outil dans une conversation, ainsi que les décisions attendues par une exécution. La clé de la notification combine le type de demande avec l'identifiant du message ou de l'appel d'outil, pour éviter les doublons.

Le centre de notifications conserve un descripteur de navigation typé, sans callback ni paramètres d'outil. Le bouton d'ouverture reste disponible après relance. Une conversation supprimée ne change pas la sélection. Les appels à l'action résolus sont retirés dès que l'état chargé le confirme.

Le plafond de rétention s'applique à l'historique. Les demandes encore susceptibles d'être actives restent conservées jusqu'à ce que les conversations chargées confirment leur résolution.

L'action d'une notification de questionnaire ou d'approbation ouvre sa conversation. Une notification enregistrée par une ancienne tâche de code reste lisible, sans action.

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

Dans « Connexions IA », l’onglet « Fournisseurs de modèles » regroupe les
connexions d’Argentic et les fournisseurs disponibles. Macro recherche Codex,
Claude Code et OpenCode sur l’ordinateur à l’ouverture de l’onglet
« Assistants externes » ou au clic sur « Actualiser ».
Il affiche le statut et, lorsqu’elle est disponible, l’adresse du compte.
OpenCode peut signaler plusieurs intégrations. Macro les liste sans supposer
laquelle est active. Cette consultation ne modifie ni les connexions ni le
harnais utilisé pour l’exécution.

Dans « Modèles », la liste montre par défaut les fournisseurs configurés.
Le filtre permet d’isoler un fournisseur, y compris avant sa connexion pour
ajouter un modèle manuellement. « Tout activer » et « Tout désactiver »
s’appliquent aux modèles du fournisseur qui correspondent à la recherche
et au filtre de gratuité. Le modèle dédié aux titres, résumés et messages de
commit se choisit parmi les modèles activés des fournisseurs configurés.

Dans le formulaire d'ajout manuel d'un modèle, le champ ID propose les modèles du catalogue du fournisseur courant. La recherche porte sur leur ID et leur nom. La sélection au clavier ou à la souris renseigne l'ID et propose le nom sans remplacer un nom personnalisé. La saisie libre reste possible. Seule la confirmation du formulaire enregistre le modèle ; la recherche ne déclenche aucun appel réseau.

Macro doit exposer un contrôle utilisateur sur au moins les dimensions suivantes :

- fournisseurs et modèles IA
- disponibilité des outils par mode
- activation, confiance et scripts des skills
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

Les réglages de dictée permettent de désactiver la dictée ou de choisir un
service de transcription, la langue parlée et la durée maximale d'enregistrement.
Les services de transcription sont distincts des fournisseurs de chat. Macro
accepte Deepgram et les services compatibles avec OpenAI. L'interface indique
où va l'audio selon l'adresse du service. Un service sans clé API peut être
distant. HTTP est réservé aux adresses de bouclage de cet ordinateur quand
l'accès sans clé est autorisé. Les services distants doivent utiliser HTTPS.

Le test de dictée enregistre jusqu'à 15 secondes à la demande de l'utilisateur.
Le service et la langue restent fixes pendant le test. Annuler pendant la
capture évite l'envoi de l'audio. La transcription du test s'affiche dans les
réglages et ne modifie aucun brouillon de conversation.

Un nettoyage intelligent facultatif peut faire relire le texte transcrit par le
modèle actif de la conversation. Il corrige les erreurs probables de
reconnaissance, les hésitations, les répétitions et la ponctuation, et peut
reformuler librement les phrases pour rendre le prompt clair et fluide. Il
s'appuie sur un contexte compact : mode actif, projet, brouillon et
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
| Passer en Operate | Active le mode Operate | Hors réglages |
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
- Operate lance les blueprints et suit leurs exécutions.
- Le mode Chat est léger et indépendant.
- Le multi-projet est une capacité de premier plan.
- Un blueprint contient sa conversation et son document AgSDL.
- Une version enregistrée reste lisible mais non modifiable.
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
