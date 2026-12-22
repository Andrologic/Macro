# Systèmes agentiques : cahier des charges

Les décisions produit du 22 novembre 2026 ont été révisées le 23 novembre
après la publication d’AgSDL 0.4.0 et 0.5.0 et la prise en charge des projets
et archives par Argentic. La révision de référence était alors `7523ec54` sur
`main`. Les mises à jour des 22 et 23 décembre 2026 précisent les
déploiements, les accès et les capacités de [Macro Server](macro-server.md).

Ce document fixe la cible de Macro après son recentrage sur les systèmes
agentiques AgSDL. Il prévaut sur la [spécification fonctionnelle](functional-spec.md)
et l'[architecture technique](technical-architecture.md) lorsqu'ils divergent.
Ces deux documents seront réécrits au fil des étapes de réalisation décrites
plus bas, car une grande partie de leur contenu concerne des fonctions retirées.

## 1. Recentrage du produit

Macro abandonne l'édition et le développement logiciel assistés par IA. Il sert
désormais à concevoir, lancer, déployer, suivre et partager des systèmes agentiques décrits
en [AgSDL](agsdl-030.md) et exécutés par le moteur Argentic.

Le public visé a un minimum de culture technique sans être développeur.
L'interface montre l'essentiel et laisse le détail accessible à la demande.
Pour comprendre ce qui se passe, l'utilisateur interroge les agents plutôt que
de lire des écrans chargés.

Macro garde trois modes :

| Mode | Rôle |
| --- | --- |
| Architect | Concevoir un système, enregistrer ses versions, préparer un lancement ponctuel ou déployer une version. |
| Operate | Lancer des versions, programmer des départs, administrer les déploiements, suivre et déboguer les exécutions, répondre aux agents. |
| Chat | Conversations indépendantes, inchangées par ce chantier. |

Le mode Implement disparaît : Operate le remplace.

## 2. Vocabulaire

| Terme | Sens |
| --- | --- |
| Projet | Dossier d'Architect qui range des blueprints et leurs versions. Il n'est lié ni à un dépôt de code ni à un dossier choisi par l'utilisateur. |
| Blueprint | Un système agentique en cours de conception : un brouillon modifiable et la liste de ses versions. |
| Brouillon | Un dossier de projet AgSDL contenant le manifeste `agsdl.json` et les fichiers des agents, du flow, des skills et des serveurs MCP. |
| Version | Un état figé et numéroté d'un blueprint (v1, v2…), avec une note facultative. Elle prend la forme d'une archive. |
| Archive | Le fichier `.agsdl` d’une version, au format ZIP avec un inventaire et une empreinte par fichier. Les réglages Macro l’accompagnent séparément lors d’un déploiement. |
| Réglages Macro | Ce que l'auteur règle pour Macro sans changer le document : threads masqués, indication du message de départ, mode de dossier, champs de lancement. Ils accompagnent chaque version dans un fichier propre à Macro. |
| Espace privé | Sur un serveur personnel ou sur invitation, une instance Macro Connect réservée à un compte, avec ses données et ses accès. |
| Déploiement | Installation durable d’une version dans un espace privé, avec ses accès et son historique. La première livraison prévoit un déploiement par système et par espace. |
| Exécution | Un lancement ponctuel ou issu d’un déploiement. Chaque exécution conserve sa version et sa configuration effective sur la machine qui la réalise. |
| Thread | La conversation d'une instance d'agent dans une exécution. |
| Configuration de lancement | Les réglages propres à la machine d’exécution, dont le dossier, les modèles de remplacement, les références aux accès et l’accord sur les permissions. |
| Programmation | Une règle de lancement différé ou périodique. Sur le serveur, elle appartient à un déploiement. |
| Machine | Un ordinateur ou un serveur relié par Macro Connect, capable d'exécuter des systèmes. |

## 3. Décisions

### 3.1 Versions et stockage

- Macro stocke lui-même les blueprints et leurs versions dans ses données
  locales, sans Git. Une base locale indexe les blueprints, leurs versions et
  les exécutions et programmations qui les utilisent. Elle ne contient pas le
  système lui-même.
- Le brouillon est un dossier de projet AgSDL. C'est le seul format qui contient
  des skills complètes et les fichiers des serveurs MCP locaux.
- Architect modifie le brouillon. « Enregistrer une version » produit une
  archive `.agsdl` figée et une copie des réglages Macro. Une version n'est plus
  modifiable.
- Macro numérote lui-même ses versions. L'archive ne contient pas d'historique
  Git ; l'export avec historique, prévu par le format, viendra plus tard.
- Chaque machine protège les copies utilisées par ses exécutions, programmations
  et déploiements. Une fois la publication confirmée, la cible conserve sa
  propre copie vérifiée. Retirer une version de la bibliothèque d’origine
  laisse les déploiements distants en service.
- Une exécution reste sur la version avec laquelle elle a été lancée. Un lancement
  ponctuel depuis la bibliothèque propose la dernière version et permet d’en choisir
  une autre. Un déploiement utilise sa version active.
- Adapter un blueprint crée une copie à partir d'une version précise, en
  conservant sa provenance.
- Un brouillon doit être enregistré en version avant son lancement. Depuis
  Architect, « Enregistrer la version et continuer » conserve le contenu du
  brouillon à cet instant. La note reste facultative. « Lancer » réutilise la
  version existante si elle correspond au brouillon.
- La structure exacte des projets reste à affiner. L'hypothèse de départ : un
  projet contient un ou plusieurs blueprints, chacun avec ses versions.

### 3.2 Ce qu'on retire

On retire tout ce qui relève du développement logiciel :

- la branche de métadonnées `@macro`, sa synchronisation et le dossier `.macro`
  des projets ;
- Git dans l'interface : barre de pied de page, commits générés, conflits,
  flux de fusion ;
- les worktrees et la préparation d'espaces de travail par tâche ;
- les tâches de code d'Implement : file de tâches, fichiers modifiés, revue,
  fusion, commandes de projet, points de restauration du code ;
- l'éditeur de code et les diagnostics LSP ;
- les plans de développement non AgSDL d'Architect ;
- le registre de projets en tant que dépôts de code ;
- le terminal intégré, retiré de l'interface ;
- le panneau d’exécution d’Architect, puisque le suivi reste dans Operate.

On garde le Chat, le moteur AgSDL et Argentic, les fournisseurs, les réglages,
MCP, les skills, les notifications, Macro Connect, la dictée, les mises à jour
et la sauvegarde locale. Macro Pilot est conservé sans évolution dans la
première version. La logique existante d'attention de la file de tâches est
réutilisée pour Operate.

Les blueprints AgSDL 0.3 existants sont importés une fois dans le nouveau
stockage. Architect crée les nouveaux documents en AgSDL 0.5.0. Les
versions existantes conservent leur édition.

Si AgSDL définit plus tard des mécanismes comparables aux worktrees, ils seront
traités dans ce cadre.

### 3.3 L'archive

Une version prend la forme d’une archive `.agsdl`. Les documents AgSDL 0.5.0
utilisent le format d’archive 2. Macro continue à lire les archives au
format 1. Le format 2 peut aussi transporter une indication de lancement
lorsqu’elle est déclarée dans le projet.

| Statut | Contenu |
| --- | --- |
| Dans l'archive | Manifeste et fichiers du projet ; contenus désignés par un chemin relatif ; skills complètes, avec tous leurs fichiers ; fichiers déclarés des serveurs MCP locaux ; noms des secrets attendus par chaque serveur. |
| À côté de l'archive, dans Macro | Réglages Macro de la version ; fiche d'identité (nom, numéro, note, date). |
| Déclaré, non inclus | Harnais et versions, modèles, programmes requis par les serveurs MCP, contenus désignés par une adresse absolue. |
| Exclus du transfert de version | Valeurs des secrets, comptes des fournisseurs, dossier de travail et données de l’utilisateur, historique des exécutions, préférences d’affichage locales. |

Lors de l’ajout d’un serveur MCP dans Architect, l’auteur peut déclarer les noms
des secrets requis. Macro les enregistre dans le fichier de déclarations lié au
manifeste AgSDL. Pour un lancement local, la fenêtre d’Operate recueille les
valeurs manquantes. Pour un serveur HTTP, elle affiche l’adresse et l’en-tête choisi.
Les valeurs sont enregistrées dans le coffre de la machine pour ce système et
cette destination. Pour un déploiement, l’utilisateur [connecte ses services](macro-server.md#connecter-un-service-depuis-macro-desktop)
à son espace par une opération distincte du transfert de version.

- Argentic lit l'archive, vérifie son inventaire et ses empreintes, et garde une
  copie privée pour chaque exécution. Un agent relit donc les mêmes contenus
  même après un redémarrage.
- Les skills sont toujours copiées et figées. Modifier une skill impose une
  nouvelle version.
- Les programmes externes sont vérifiés au lancement, jamais installés.
- L’export en archive transporte l’indication du message de départ. À
  l’import, Macro la restitue dans la fenêtre de lancement. Les autres
  réglages de Macro reprennent leurs valeurs par défaut. Les lecteurs qui
  connaissent uniquement le format d’archive 1 refusent les archives 2.
  Macro continue de lire les archives produites avec le format expérimental. [AgSDL#32](https://github.com/Andrologic/AgSDL/issues/32)
- Avant la première exécution d'une archive importée, Macro montre ce qu'elle va
  lancer et avec quelles permissions.

### 3.4 Ce qui se complète au lancement

- **Dossier de travail.** L'auteur choisit le mode dans Architect. Par défaut,
  chaque exécution reçoit un dossier propre créé par Macro, consultable depuis
  Operate. L'auteur peut demander un dossier choisi au lancement. Macro prévient
  si une autre exécution l'utilise déjà. Ce réglage fait partie des réglages
  Macro.
- **Harnais et modèles.** Macro vérifie que les harnais sont installés et
  connectés. En local, si un modèle manque, l’utilisateur choisit un remplaçant
  pour cet agent. Ce choix vaut pour l’exécution. Sur le serveur, si le modèle
  imposé par la version est indisponible dans l’espace de l’utilisateur, le
  déploiement est bloqué.
- **Secrets.** Leurs noms viennent des déclarations du projet. Macro ne demande
  que ceux des serveurs MCP réellement utilisables par le flow, compte tenu des
  permissions des agents et des appels directs. Un serveur déclaré mais
  inutilisé ne demande rien. En local, les valeurs sont demandées au premier
  lancement et rangées dans le coffre local pour ce blueprint. Elles sont
  modifiables depuis Operate. Sur le serveur, chaque déploiement reçoit des
  droits explicites sur les connexions de l’espace de l’utilisateur.
- **Serveurs MCP locaux.** Macro vérifie les programmes qu’ils requièrent.
  En local, les scripts sont lancés depuis la copie en lecture seule
  d’Argentic, avec le dossier de l’exécution comme dossier de travail.
  Sur Macro Server, les [capacités des agents](macro-server.md#capacités-des-agents)
  déterminent si les scripts sont autorisés.
- **Permissions.** Au premier lancement local d’une version, Macro affiche
  un résumé de ce que le système pourra faire. L’accord est redemandé si
  une nouvelle version élargit les permissions. Sur le serveur, un changement
  de fournisseur destinataire exige aussi un nouvel accord.

Ces réglages forment la configuration de lancement du blueprint. Elle est
réutilisée par défaut. Chaque exécution conserve une copie de ce qu'elle a
utilisé, et les programmations s'appuient sur elle.

### 3.5 La fenêtre de lancement

Dans Architect, « Lancer » ouvre la préparation sur la version choisie.
L’éditeur reste visible pendant la préparation. Annuler laisse le système
ouvert. Le projet d’exécution est facultatif et se choisit indépendamment
du projet de la bibliothèque.
Dans Operate, « Lancer un système » propose la dernière version du système
sélectionné. La préparation regroupe sur un écran le projet d’exécution éventuel,
le message ou les champs requis et les problèmes à régler. Le récapitulatif
dépliable donne accès à la version, au nom de l’exécution, au dossier et aux
autres réglages disponibles. Les permissions demandent un accord explicite
lorsqu’il est nécessaire.

Après un lancement manuel, l’exécution s’ouvre automatiquement. Si l’utilisateur
a changé de conversation ou de mode pendant le démarrage, une notification
propose « Voir l’exécution » et préserve le contexte choisi.

#### Essayer les cinq systèmes dans la démo web

Lancez `bun run dev:demo`. Les systèmes sont des documents AGSDL 0.5.0
que vous pouvez examiner et adapter dans Architect. La démo simule localement
les réponses des agents et les étapes de ces cinq exemples. Elle ne sollicite
aucun fournisseur, ne demande aucun jeton et ne crée aucun fichier sur disque.

- **Contrôle du catalogue** — Lancez le brouillon pour contrôler le CSV. Comparez le résultat sur une ligne et sur le fichier entier. Seule l’approbation ouvre le fil qui conserve le rapport.
- **Revue du portail client** — Dans Operate, répondez aux deux questions du portail 2.5. La synthèse attend les deux contrôles avant de proposer la validation.
- **Brief de livraison** — Indiquez la livraison, le public puis les changements sur des lignes séparées. Avec le seul titre, le rédacteur demande le public.
- **Compte rendu vocal** — Collez une transcription. Un prénom marqué `[Ana ?]` déclenche une question avant la rédaction. Sans ambiguïté, la rédaction commence directement.
- **Accueil des demandes** — Dans Commandes, demandez « Où en est MC-1042 ? ». Dans Retours, essayez « Ma tasse MC-1043 est cassée ». Les deux agents consultent le même registre et conservent chacun leur fil.

#### Créer un plan du jour depuis le chat de démo

Dans **Projet vierge**, choisissez **Nouveau système** et nommez-le « Plan du jour ».
Dans le chat d’Architect, essayez cette consigne sur le brouillon vide.

> Crée deux agents. Je donne mes tâches au lancement. Le premier repère les urgences marquées ! et le second prépare le plan du jour. Je veux le valider dans Operate.

Le simulateur local reconnaît ce scénario précis. Il ajoute au brouillon
les agents de tri et de planification, puis la validation si elle est demandée.
Lancez la première version et saisissez une tâche par ligne. Les lignes qui
commencent par `!` passent en tête. La décision reste dans le fil d’Operate.

### 3.6 La colonne de gauche d’Operate

Les tâches de tous les systèmes et de toutes les machines partagent une
liste. Chaque instance d’agent apparaît une seule fois. La carte porte le
titre de la tâche ou, à défaut, le nom de l’agent. Une tâche ouvre son fil
au centre. Sans sélection, le centre propose « Lancer un système ».

- Les décisions urgentes passent avant les erreurs et les résultats à lire.
  Une question perd sa priorité dès qu’on y répond.
- Pendant le suivi, cliquez sur une tâche en cours pour ouvrir son fil.
  La liste reste ouverte sur les autres exécutions.
- Lisez la demande dans le fil. En bas de la conversation, choisissez une
  réponse et ajoutez un commentaire si nécessaire. Changer de choix conserve le commentaire.
  Dans le commentaire, la touche Entrée insère un saut de ligne. Seul le
  bouton de confirmation envoie la réponse.
  Quand une seule décision de l’exécution est en attente, son raccourci sous
  la réponse d’une tâche terminée ouvre la demande sans la confirmer.
- La recherche porte sur les tâches, les agents, les projets, les systèmes
  et les exécutions. Les filtres permettent de retrouver les tâches reportées
  ou masquées.
- « Par exécution » limite la liste à une seule exécution. Le choix reste
  indépendant de la conversation ouverte. La carte de cette exécution donne
  accès aux actions de gestion. Fermez le panneau pour retrouver les filtres
  actifs au-dessus des tâches. La croix retire un seul filtre et laisse la
  conversation ouverte. « Effacer les filtres » dans le panneau conserve
  le texte de la recherche.
- Le bouton « Graphe » du chat ou le menu de la carte affiche le graphe à
  la demande. Naviguer dans le graphe conserve les filtres de la liste.

### 3.7 Gestes sur les threads et les exécutions

Chaque geste a un nom distinct :

| Geste | Portée | Effet |
| --- | --- | --- |
| Interrompre | Un agent | L'agent s'arrête en plein travail. Le travail reste ouvert. La tâche reste prioritaire avec le motif « Interrompu ». On le relance par un message ou par « Reprendre ». |
| Mettre en pause | Une exécution, depuis le menu du graphe | Plus aucun travail ne démarre, les travaux en cours sont interrompus. « Reprendre » relance l'exécution là où elle s'était arrêtée. |
| Suspendre | Une programmation locale | Les échéances de cette règle ne déclenchent plus de lancement. La programmation est conservée. |
| Suspendre le déploiement | Un déploiement | Tous ses nouveaux départs sont bloqués. Les exécutions déjà admises continuent. |
| Reporter | Un thread | La tâche passe dans « Reportées » jusqu'au moment choisi. L'exécution n'est pas affectée. |
| Terminer | Une exécution | Arrêt définitif, avec confirmation, par le Stop du moteur. |
| Supprimer | Une exécution terminée | Efface ses threads, son dossier propre et la copie de la version gardée par Argentic si plus aucune exécution ne l'utilise. Un dossier choisi par l'utilisateur n'est jamais touché. |

- Interrompre et Mettre en pause sont des gestes de l'opérateur, propres à
  Macro. L'auteur ne les écrit pas, et AgSDL n'a pas à les définir
  ([AgSDL#20](https://github.com/Andrologic/AgSDL/issues/20) et
  [AgSDL#21](https://github.com/Andrologic/AgSDL/issues/21), fermées). Ils
  restent compatibles avec la spécification actuelle :
  - un agent interrompu attend une question présentée à une personne, donc son
    temps machine ne décompte plus ;
  - le message de reprise passe par les livraisons `steer` ou `queue` ;
  - pendant une pause, Macro retarde seulement le démarrage des travaux, les
    livraisons et le routage.
- Ces gestes demandent un travail dans Argentic : garder un travail ouvert après
  l'interruption du tour du harnais, et retenir les démarrages d'une exécution.
- Pendant une pause, le délai d'une approbation continue de courir, car attendre
  une personne est le travail même de l'approbation. Macro signale les
  approbations qui risquent d'expirer avant la reprise.
- Codex ne reprend pas un travail après un redémarrage. Si Macro se ferme
  pendant une interruption ou une pause, les travaux concernés échouent avec
  `INTERRUPTED`, selon les règles de reprise d'AgSDL. Macro prévient à la
  fermeture.
- Un thread reporté revient dans « À traiter » dès qu'il se passe quelque chose,
  et n'envoie pas de notification entre-temps. Macro prévient si un délai de
  réponse expire avant la fin du report.

### 3.8 Threads masqués

- L'auteur masque un agent, avec toutes ses instances, par une case de sa fiche
  dans Architect. Un agent est visible par défaut.
- Le réglage fait partie des réglages Macro de la version et désigne l'agent
  par son identifiant logique. La source AgSDL ne change pas.
- Un thread masqué qui a besoin de l'utilisateur remonte dans « À traiter » avec
  une icône, puis redisparaît. Ses notifications suivent la même règle.
- On y accède par le graphe de l'exécution, où les agents masqués portent une
  icône et listent leurs instances, ou par le filtre de la colonne.
- Afficher un thread masqué dans une seule exécution est remis à plus tard.

### 3.9 Lancements différés et périodiques

- En local, les lancements se programment depuis Operate une fois à une date ou
  périodiquement avec des formules simples (chaque jour, certains jours de la
  semaine, un jour du mois, toutes les N heures).
- La programmation enregistre le message de départ et utilise la configuration
  de lancement. Chaque échéance admise crée une exécution nommée par sa date.
- Par défaut, une programmation locale garde sa version. Operate signale une
  version plus récente et propose « Mettre à jour ». L’option « Toujours la
  dernière version » existe en local. Sur le serveur, la première livraison
  prévoit une mise à jour manuelle par déploiement.
- Sur une machine locale, une programmation ne part que si Macro est ouvert. Les
  échéances manquées donnent un seul lancement au démarrage suivant, sauf si la
  programmation demande de les ignorer.
- Si l’exécution précédente tourne encore, Macro signale l’échéance ignorée.
  Seules les programmations locales permettent d’autoriser le chevauchement
  dans la première livraison.
- Un lancement qui échoue faute de prérequis remonte dans « À traiter ». La
  création d'une programmation vérifie que la configuration est complète.
- Les attentes à l'intérieur d'un flow sont hors périmètre. Elles dépendent de
  [AgSDL#22](https://github.com/Andrologic/AgSDL/issues/22).

### 3.10 Serveur Macro

La [première version de Macro Server](macro-server.md#première-version)
s’installe sur Linux en une commande et fournit un lien d’association
à Macro Connect. Le service démarre automatiquement avec la machine.
L’administration courante se fait dans Macro Desktop.

- **Serveur personnel.** L’installation reste privée. Le propriétaire
  configure ses fournisseurs d’IA et son modèle par défaut. Il peut autoriser
  des scripts personnalisés et des accès précis au réseau local.
- **Serveur sur invitation.** Seuls les serveurs explicitement autorisés par
  l’exploitant de Macro peuvent accueillir des invités. L’administrateur
  invite ou retire des comptes depuis Macro Desktop. Chaque invité utilise
  **Macro AI** dans son espace privé, sans clé de fournisseur d’IA à fournir.
  Il n’a accès ni aux tâches des autres utilisateurs ni au réseau local du
  serveur. Les scripts personnalisés sont différés sur ces serveurs.

Dans les deux cas, chacun connecte et révoque ses services MCP distants
depuis Macro Desktop, sans confier ses identifiants à l’administrateur.
Les agents disposent d’un dossier de travail isolé par exécution.
L’automatisation d’un navigateur est différée.

Dans **Architect**, « Déployer » reprend l’espace du compte, le nom du
système et la version sélectionnée. L’utilisateur complète les entrées
obligatoires manquantes et confirme les permissions. « Mettre à jour »
conserve l’installation existante et son horaire.

Dans **Operate**, le système se lance à la demande. Pour un passage quotidien,
saisir l’heure suffit. Le serveur conserve le fuseau du poste au moment de la
programmation. Le travail continue même si le poste est éteint. À son retour,
l’utilisateur retrouve ses rapports, incidents et demandes dans la liste
habituelle.

Chaque système dispose d’une installation par espace et d’un seul horaire
facultatif. Les [limites de la bêta sur invitation](macro-server.md#limites-et-coûts)
s’appliquent par invité, sans réglage supplémentaire. Les calendriers avancés,
les installations multiples dans un même espace et les réglages de consommation
individuels sont différés.

### 3.11 Champs précis au lancement

Dans les réglages de lancement d’Architect, l’auteur peut déclarer jusqu’à 16
champs de type texte, nombre ou oui/non. Chaque champ a un libellé, une clé JSON
unique et peut être obligatoire. En local, Operate affiche le formulaire pour
la version choisie. Pour le serveur, Architect demande les entrées obligatoires
manquantes au déploiement. Le message de départ contient l’objet JSON dans
son champ `prompt`.
Les champs facultatifs laissés vides sont omis. En l’absence de schéma, les
réglages de message libre s’appliquent.

Macro fige la définition locale avec la version et la copie lorsqu’on
adapte celle-ci. Les exports AgSDL suivent les règles de la section 3.3.

Dans un document AgSDL 0.5.0, `flow.input` déclare la valeur à fournir au
lancement. Le manifeste `agsdl.json` utilise le marqueur de projet
`agsdl-project-2` et le contrat `agsdl-0.5.0`. Les versions utilisent
`agsdl-archive-2`. Macro continue à ouvrir les projets et archives créés
pour l’expérience [AgSDL #23](https://github.com/Andrologic/AgSDL/issues/23).

En local, Operate affiche un champ de saisie JSON pour ces versions. La même
validation s’applique au lancement direct, à la planification et au déploiement
sur le serveur. La valeur validée est transmise comme ressource `input` au
moteur, qui la conserve dans le plan du run. Le formulaire de champs propre
à Macro reste disponible pour les versions ordinaires.

## 4. Plan de réalisation

Chaque étape fait l'objet d'au moins une pull request. À chaque étape,
l'application compile, les tests passent et l'état modifié est vérifié
visuellement.

Les deux premières étapes sont réalisées. Le plan a été recalibré ensuite :
AgSDL 0.5.0 définit les dossiers de projet et les archives, et Argentic sait
les ouvrir. Le paquet maison prévu à l'origine disparaît.

| Étape | Contenu | Sections | État |
| --- | --- | --- | --- |
| 0. Retrait | Tout ce qui relève du code, sauf le stockage : tâches de code, fichiers modifiés, Git dans l'interface, éditeur, LSP, worktrees, terminal. Le mode Implement disparaît au profit d'Operate. | 3.2 | Réalisée |
| 1. Blueprints et versions | Stockage local, projets d'Architect, « Enregistrer une version », import unique des blueprints de `@macro`. Les versions sont encore des documents JSON. | 3.1, 3.2 | Réalisée |
| A. Intégration | Pull requests des étapes 0 et 1, après correction des tests qui échouent en parallèle et du budget de taille de `ChatZone`. | | |
| B. AgSDL 0.4.0 | Argentic à la révision `826170f`. L'éditeur et l'agent d'Architect produisent et valident des documents 0.4.0. Un brouillon 0.3.0 passe en 0.4.0 à l’enregistrement d’une version. Les versions déjà figées conservent leur édition. Vérification sous macOS de l'ouverture d'un dossier et d'une archive, puis d'une exécution Codex réelle. | 3.1 | |
| C. Projet et archive | Le brouillon devient un dossier de projet, la version une archive `.agsdl` accompagnée des réglages Macro. Conversion des versions existantes. Import et export de dossiers et d'archives. Retrait de `@macro`, de `.macro` et du panneau d'exécution d'Architect. | 3.1 à 3.3 | |
| D. Lancement | Lancement d'une version depuis son archive. Configuration de lancement, fenêtre compacte, raccourci depuis Architect, secrets filtrés, serveurs MCP locaux lancés depuis la copie d'Argentic, accord sur les permissions. | 3.4, 3.5 | |
| E. Operate | Colonne de gauche, ligne « système · exécution », lien vers le graphe, filtre, threads masqués, Reporter, Terminer, Supprimer avec le nettoyage des copies d'Argentic, Interrompre avec son travail dans Argentic. | 3.6 à 3.8 | |
| F. Programmations | Planificateur local, section « Programmés », Suspendre, rattrapage et chevauchement, alerte de nouvelle version. | 3.7, 3.9 | |
| G. Pause d'exécution | « Mettre en pause » depuis le menu du graphe, avec son travail dans Argentic. | 3.7 | |
| H. Champs de lancement | Prototype de formulaire déclaré par l'auteur. | 3.11 | |

Le serveur s’appuie sur le lancement, la supervision et les programmations
locales. Son [ordre de réalisation et ses critères de recette](macro-server.md#ordre-de-réalisation-et-critères-de-recette)
sont définis séparément.

## 5. Plus tard

- Serveur personnel et accès sur invitation, automatisation dans la durée,
  puis hébergement par Macro avec migration dans les deux sens.
- Attentes à l'intérieur d'un flow.
- Affichage d'un thread masqué dans une seule exécution.
- Envoi de fichiers vers une exécution distante.
- Place de marché de blueprints.

## 6. Questions ouvertes

### Dans AgSDL

Une question relève d'AgSDL si l'auteur doit pouvoir l'écrire dans le document,
ou si deux applications doivent se comporter de la même façon pour qu'un même
document garde le même sens. Les gestes de l'opérateur relèvent de Macro.

| Issue | Sujet | État |
| --- | --- | --- |
| [#22](https://github.com/Andrologic/AgSDL/issues/22) | Attendre à l'intérieur d'un flow | Ouverte |
| [#23](https://github.com/Andrologic/AgSDL/issues/23) | Déclarer les entrées d'une exécution | Ouverte |
| [#24](https://github.com/Andrologic/AgSDL/issues/24) | Déclarer les identifiants et programmes requis | Fermée : les déclarations du projet 0.5.0 suffisent |
| [#25](https://github.com/Andrologic/AgSDL/issues/25) | Paquet portable | Réalisée : archive `.agsdl` |
| [#26](https://github.com/Andrologic/AgSDL/issues/26) | Métadonnées d'application qui voyagent avec un document | Fermée : chaque application garde ses réglages dans son propre fichier |
| [#32](https://github.com/Andrologic/AgSDL/issues/32) | Réglages d'une application dans une archive | Ouverte |

### Côté produit

- Structure exacte des projets d'Architect.
- Ce qu'on garde de l'interface actuelle et les régressions introduites par
  l'intégration d'AgSDL, à examiner en direct dans l'application.
