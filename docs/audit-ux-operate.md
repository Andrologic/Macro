# Audit UX de Macro — retrouver la conversation de chaque agent

12 décembre 2026 · Révision `278c29d6` · Démo web en français

## Diagnostic

**Operate sépare les tâches qui ont un chat des exécutions qui ont des agents.**
À gauche, on choisit une tâche classique et on obtient le chat attendu. Après
un lancement, on inspecte l’exécution au centre, tandis que les côtés peuvent
rester sur la tâche précédente. Il manque le lien qui permet de choisir
l’agent du système lancé et de lire son fil dans ce même chat.

| Geste vérifié | Résultat dans la démo | Comportement attendu |
| --- | --- | --- |
| Cliquer successivement sur les 12 tâches visibles au départ | 12 ouvertures du chat central, aucune modale | Garder cette interaction pour chaque instance d’agent |
| Choisir « Voir le workflow » sur ces mêmes tâches | 12 fenêtres indiquent qu’aucune exécution AgSDL n’est liée | Proposer le graphe uniquement quand il existe, à côté du fil |
| Lancer une version puis choisir « Voir l’exécution » | Un panneau remplace le chat. Le lancement reste introuvable à gauche | Retrouver l’exécution et ses agents dans la liste |
| Choisir « coordinator · Nouvelle conversation » dans l’activité | File d’attente et détails techniques | Ouvrir le fil de cette instance, y compris en lecture seule |

**Première correction recommandée** — faire fonctionner un parcours complet
sur « Revue du portail client ». Lancer deux fois la V1, retrouver les deux
lancements par leur nom, suivre les deux agents parallèles de l’un, répondre
à une demande et revenir au même fil. Ce parcours permet de trancher les
questions d’identité, de navigation et de saisie avant de retoucher les styles.

### Référence et méthode

- La référence Git correspondant à « 1.8 » est `v0.1.8` (`9ee0b9b5`, 30 septembre).
  Le manifeste courant indique encore 0.1.8. Comparaison du code du tag
  dans Git, sans exécuter l’ancienne application. Dans **Implement**,
  `TaskQueue.tsx` activait la tâche et `ImplementCenter.tsx` rendait
  `ChatZone`. Le repère à conserver est la continuité entre ligne et fil.
- Le 8 décembre, `b45c37bc` rétablit le chat des tâches dans Operate,
  change la composition et retire notamment `OperateCenter`, `ChatLayout`
  et `WorkflowConversation030`. Le 11 décembre, `24de2cd6` déplace l’exécution
  de la modale vers le centre. La fenêtre « Voir le workflow » suit une autre voie.
- Le [cahier des charges](agentic-systems.md) fait foi, en particulier les
  sections 3.5 à 3.8. Il prévoit une ligne par fil, un lien distinct
  « système · exécution » vers le graphe et une confirmation après lancement
  sans changement automatique de vue. La [spécification fonctionnelle](functional-spec.md)
  décrit également la permanence du chat pendant l’inspection.
- Essais sous Chromium en thème sombre à 1 440 × 900 et 1 024 × 720 avec
  `bun run dev:demo`. Rechargement entre les scénarios indépendants.
  `bun run dev:demo:legacy` sert de témoin pour le graphe simulé. Cette
  variante utilise le code courant. Les numéros d’écran renvoient à la
  galerie de l’audit. Les reproductions ci-dessous restent autonomes.
- **Partagé** désigne un chemin du frontend commun à la démo et au bureau.
  **Démo** désigne un constat sur le simulateur ou ses données. Les mesures
  visuelles proviennent du navigateur. Les appels natifs ont été lus dans
  le code. Tauri, le moteur réel, les machines distantes, les lecteurs
  d’écran et les autres thèmes restent à valider séparément.

## 1. Ce qui empêche d’utiliser Operate

P0 indique un parcours bloqué ou une cible ambiguë. P1 indique un détour,
une erreur évitable ou une action difficile à retrouver. P2 concerne les
repères et la lisibilité.

### P0 · Les exécutions et leurs agents n’ont aucune entrée dans la file — partagé

**Reproduire** (écrans 04, 08, 14). Ouvrir Operate, lancer « Revue du portail
client » V1 et nommer l’exécution « Autre revue ». Ouvrir la confirmation,
puis taper ce nom exact dans la recherche à gauche. Le centre porte ce nom
et la recherche répond « Aucune tâche ne correspond à cette recherche ».
La flèche de retour ferme le panneau et rend l’ancienne tâche. Une fois la
notification consommée, la file ne permet pas de retrouver le lancement.

La [composition des modes](../src/composition/workspaceViews.ts) monte
[TaskQueue](../src/components/tasks/TaskQueue.tsx), enveloppée en démo par
[DemoTaskQueue](../src/demo/DemoTaskQueue.tsx). La file élimine
`task_source === 'agsdl'` avant la recherche (ligne 803), ainsi que dans
les calculs d’archives et de reports. Le composant
[OperateNavigator](../src/components/operate/OperateNavigator.tsx), qui
présente les exécutions, ne fait pas partie de cette composition.
La démo démarre pourtant avec **9 exécutions et une programmation**. Le
[guide de démo](demo-mode.md) annonce huit exécutions et une section
« Planifiées ». Les [textes d’accueil](../src/i18n/locales/fr.json)
décrivent eux aussi des chemins différents.

**Critère de correction.** Dans l’écran réellement chargé, retrouver les
demandes à traiter, les exécutions en cours et terminées, les reports et
les programmations. Déplier les agents, chercher un nom d’exécution ou
d’agent, retrouver un fil masqué qui demande une intervention. La notification
est un raccourci facultatif. Un lancement reste accessible après sa fermeture.

### P0 · Un projet au centre, un autre à droite — partagé

**Reproduire** (07 à 09). Sélectionner « Accord du responsable » de Meridian
Commerce. Lancer « Revue UX » pour Luma Mobile. Vérifier le projet dans le
récapitulatif. Cliquer sur « Voir l’exécution », puis seulement maintenant
sur « Fichiers » et ouvrir le README. Il indique **Meridian Commerce**.
La tâche Meridian reste sélectionnée à gauche. Une personne peut donc
prendre ces fichiers pour ceux de la revue. Aucune écriture dans un autre
projet n’a été tentée ou constatée.

Le [lanceur](../src/components/operate/ArchitectLaunchDialog.tsx) publie
une cible via `openWorkflowRun030`. [ImplementCenter](../src/components/implement/ImplementCenter.tsx)
masque le chat et affiche [OperateRunPanel](../src/components/operate/OperateRunPanel.tsx).
[OperateDetailsPanel](../src/components/implement/OperateDetailsPanel.tsx)
continue de suivre `selectedTaskId`. Les deux sélections peuvent diverger.

**Critère de correction.** À chaque navigation, la ligne active, le titre,
le fil, la demande, les actions et les fichiers désignent la même cible.
Si les fichiers de l’exécution sont indisponibles, afficher cet état et
désactiver les actions héritées. Vérifier aussi les onglets déjà ouverts,
les réponses réseau tardives et le retour à l’ancienne tâche.

### P0 · Choisir l’agent ne donne pas sa conversation — partagé

**Reproduire** (05, 09, 11). Comparer « Comprendre la demande » au lancement
de la revue. Sélectionner « Cadrer la revue », puis son occurrence. Déplier
« Activité, conversations et groupes » et sélectionner « coordinator ·
Nouvelle conversation ». L’écran décrit une activité, une file et des détails
techniques. Il ne présente ni l’échange de l’agent ni la raison pour laquelle
on ne peut pas lui écrire.

- [CapturedRunGraph030](../src/components/agsdl/CapturedRunGraph030.tsx)
  sélectionne une étape et sa dernière visite. La liste spéciale des instances
  masquées possède une action d’ouverture distincte. La sélection ordinaire
  dans [RuntimeProjectionView030](../src/components/agsdl/RuntimeProjectionView030.tsx)
  affiche la file et le détail de l’instance.
- Même en passant un identifiant d’instance à
  [ExecutionMonitor030](../src/components/agsdl/ExecutionMonitor030.tsx),
  on obtient [Messages030](../src/components/agsdl/Messages030.tsx) et les
  demandes humaines, avec leur propre saisie. Dans le
  [store d’Operate](../src/stores/useOperateInboxStore.ts),
  `inspectOperateThread` emprunte précisément ce chemin. Remonter le
  navigateur existant laisserait donc cette rupture au centre.

**Critère de correction.** Le clic principal, le clavier, un lien du graphe
et une notification ciblée ouvrent le même fil central. Un agent terminé
reste consultable. Le graphe peut être inspecté à droite sans masquer
l’échange, ni effacer le brouillon ou la position de lecture.

## 2. Les incidents propres à la démonstration

### P0 · Le temps avance au lancement suivant — écrans 11 et 12

1. Lancer la revue V1. Rester sur « Cadrer la revue » et utiliser
   « Actualiser les observations ». Après 13, 27 puis 37 secondes, le
   cadrage est toujours seul en cours.
2. Lancer une deuxième revue puis rouvrir l’ancienne via l’historique.
   Elle a désormais atteint « Tester au clavier » et « Relire les textes ».

Dans [operateExamples](../src/demo/operateExamples.ts), le délai de quatre
secondes rend l’étape éligible. Seule la lecture
`architect_launch_run_systems` fait avancer la simulation.
Le moniteur relit l’historique et l’exécution. La relecture périodique
du catalogue prévue dans [useOperateInboxStore](../src/stores/useOperateInboxStore.ts)
dépend du navigateur absent. Le lancement, lui, rafraîchit ce catalogue.

**À vérifier après correction.** Une seule revue atteint ses deux contrôles,
la synthèse et la validation sans second lancement. Le temps simulé respecte
la pause et l’attente humaine. Ouvrir une autre vue ne pilote pas le scénario.

### P0 · Une actualisation fait disparaître onze lignes — écrans 04, 19 à 22

1. Depuis une démo neuve, ouvrir « Vérifier l’accès au catalogue » puis
   refuser la demande fictive. La liste visible passe de 12 tâches à une.
2. Repartir d’une démo neuve et envoyer un texte dans « Accueil client ».
   Une erreur générique apparaît, la sélection disparaît et la liste se
   réduit également à la demande d’accès.

Une sonde sur le backend en mémoire a comparé les deux lectures avec la
composition des plans initialisée. Les nombres bruts et les lignes filtrées
à l’écran correspondent à des niveaux différents.

| Lecture | Avant le refus | Après le refus |
| --- | ---: | ---: |
| Entrées brutes de `workspace_list_tasks` | 77 | 77 |
| Entrées renvoyées par `listTasks` après reconstruction | 1 | 1 |
| Lignes affichées dans la file de départ puis actualisée | 12 | 1 |

Le refus déclenche la relecture. L’écart existe déjà avant le refus.
[Le simulateur](../src/demo/runtime.ts) mélange 76 tâches historiques
associées à des plans connus et une tâche pour l’accès privé.
[Le fournisseur](../src/services/providers/ipc.ts) repasse par
[loadImplementTaskCatalog](../src/services/loadImplementTaskCatalog.ts).
[Le catalogue](../src/services/implementTaskCatalog.ts) écarte les tâches de
secours dont le plan est connu. Les plans fictifs n’ont pas les nœuds qui
permettraient de les reconstruire. **Aucune suppression des données brutes
n’a été observée.**

**À vérifier après correction.** Utiliser les mêmes données et règles au
démarrage et lors des relectures. Séparer les anciens exemples des exécutions
de versions. Une réponse ou une erreur conserve tous les fils sans rapport,
la sélection et le brouillon. Ne pas assouplir la déduplication globale pour
compenser la forme des données de démonstration.

### P0 · Envoyer une réponse ne produit aucun retour — écrans 05, 18, 22 à 24

Dans « Comprendre la demande », choisir « Client existant », puis « Deux
jours ouvrés » et « Envoyer ». Le questionnaire reste sur 2/2, sans
confirmation ni erreur visible, y compris au deuxième essai.
[useChatStore](../src/stores/useChatStore.ts) ouvre une intention
`question`. La démo ne simule pas ce cas de `chat_admission_begin_intent`.
Le gestionnaire de [ChatZone](../src/components/chat/ChatZone.tsx)
intercepte l’échec sans retour local. Une soumission depuis le moniteur
d’exécution suit une autre commande et a pu être enregistrée.

Dans Chat, l’envoi depuis « Idées pour Luma » rencontre aussi une admission
non prise en charge (`chat_admission_begin`). Le brouillon reste disponible, avec « Copier le
diagnostic » comme seule action proposée. Dans Architect, la réponse
simulée arrive avec une alerte MCP `UNEXPECTED_ERROR` liée à
`mcp_runtime_connect`. Ces deux incidents sont respectivement P1 et P2.

Une vérification directe du simulateur montre aussi qu’il rejette
`execution_deliver030`, la [commande d’envoi à un agent](../src/services/ipc/agsdlExecution030.ts).
Il faudra la simuler pour démontrer la saisie libre dans les instances qui
l’autorisent. Cette limite a été vérifiée au niveau de la commande, sans
atteindre le champ de saisie d’un agent depuis la liste.

**À vérifier après correction.** Simuler les intentions utilisées ou annoncer
la limite avant la saisie. Après envoi, montrer un résultat ou une erreur
locale permettant de réessayer sans tout ressaisir. Une simulation
d’intégration indisponible ne doit pas faire croire à une panne du poste.

## 3. Navigation, présentation et accessibilité

### P1 · Deux graphes vides pour deux raisons différentes

- **Démo, écrans 05 et 06.** « Voir le workflow », présent dans le chat
  et le menu de tâche, ouvre [TaskExecutionGraphDialog](../src/components/tasks/TaskExecutionGraphDialog.tsx).
  [Le chargeur](../src/services/taskExecutionGraph.ts) ne lit les graphes
  fictifs que pour `VITE_MACRO_DEMO=1`. La démo par défaut vaut
  `architect` et les tâches classiques testées n’ont pas d’association
  native. Retirer cette action quand le lien est absent. En cas d’échec
  de lecture d’un lien connu, proposer une nouvelle tentative sur place.
- **Exécution, écrans 09 à 11.** La légende « Graphe capturé » apparaît
  au-dessus d’une zone vide. Le conteneur React Flow mesure **676 × 0 px**
  avec les deux volets, **864 × 0 px** sans volet droit et **260 × 0 px**
  à 1 024 × 720 avec les deux volets. Des nœuds existent dans l’arbre
  d’accessibilité. La chaîne de hauteurs à 100 % dans
  [agsdl.css](../src/components/agsdl/agsdl.css) et
  [graphPresentation.css](../src/components/agsdl/graphPresentation.css)
  ne donne pas de hauteur utilisable au canevas dans ce panneau. Prévoir
  une hauteur effective, vérifier le cadrage après redimensionnement et
  tester un clic réel sur un nœud. Garder une liste accessible équivalente.
- **Variante historique uniquement, écrans 27 et 28.** Sur le graphe de
  « Comprendre la demande », choisir Rédacteur. « Ouvrir la tâche » hérite
  de `pointer-events: none`, le fond intercepte le clic et Entrée fonctionne.
  Vérifier la zone interactive dans [WorkflowGraph](../src/components/agsdl/WorkflowGraph.tsx).
  Éviter les identifiants de scénario dans les libellés grand public.

### P1 · Le nom et le choix d’exécution se perdent — partagé, écrans 07 à 14

La validation indique le nom choisi. La notification conserve seulement le
système et sa version. [RunHistory030](../src/components/agsdl/RunHistory030.tsx)
numérote ensuite les entrées par position. « Exécution 1 » peut devenir
« Exécution 2 ». Le titre perd le nom en quittant l’exécution initiale et
« Historique des exécutions » apparaît deux fois. Choisir la deuxième entrée,
passer à Architect puis revenir rétablit la cible d’ouverture. Le moniteur
garde le choix intermédiaire dans son état local.

Afficher le nom, l’heure, la machine et la version de façon stable. Donner
un nom de remplacement aux lancements anonymes. Faire suivre la sélection
aux autres vues et à la confirmation d’arrêt. Préserver la validation du
lancement, la pause, la reprise et la confirmation de fin définitive (17).

### P1 · Les demandes perdent leur auteur — partagé et démo, écrans 15 à 21

Dans l’historique de la revue, ouvrir l’exécution préchargée qui comporte
deux questions (troisième entrée après un premier lancement dans l’essai).
Deux cartes « Question à traiter » montrent des champs et des boutons
identiques. [HumanRequests030](../src/components/agsdl/HumanRequests030.tsx)
replie le contenu à lire. Afficher l’agent, l’étape, la question et le
format utile avant la saisie. Donner à chaque bouton un nom accessible qui
identifie sa demande. Après réponse, conserver la décision dans le fil et
indiquer clairement si le moteur l’a seulement enregistrée ou déjà traitée.

Dans la démo, masquer le volet droit de « Vérifier l’accès au catalogue ».
La consigne assure encore que la demande y est ouverte. Après refus, cette
consigne reste le dernier message. Ajouter une action « Ouvrir la demande
privée » dans le fil, puis un événement de décision. Garder toute valeur
sensible hors de l’historique et des brouillons ordinaires.

### P1 et P2 · Repères visuels et clavier

| Priorité et écrans | Observation | Correction vérifiable |
| --- | --- | --- |
| P1 · 04, 25 | Deux « Qualifier le ticket » d’Atlas Studio ont les mêmes repères visibles et accessibles. Les sujets réels sont une pièce jointe et un export CSV. L’état repose surtout sur une icône. | Ajouter un sujet ou nom d’exécution distinctif, le motif d’attention et l’agent, lisibles aussi au clavier. |
| P1 · 04, 05 | Une ligne de tâche à rôle de bouton contient le bouton du menu. Les actions secondaires apparaissent au survol ou au focus. | Séparer les contrôles. Vérifier Tab, Entrée, Espace, Échap et le retour du focus, sans déclencher l’ouverture du fil par le menu. |
| P1 · 10, 25, 26 | À 1 024 px, 300 px à gauche et 420 px à droite laissent environ 304 px au centre. Titres tronqués, indication de saisie sur quatre lignes et ponctuation isolée. | Donner la priorité au fil et replier les détails à la demande. Vérifier le questionnaire, le zoom et la réouverture des panneaux. |
| P1 · 04, 15 | Contrastes calculés en thème sombre d’environ 4,13 pour 1 pour « En attente de votre réponse » et 4,28 pour 1 pour le mode actif, à 12 px. | Viser au moins 4,5 pour 1 sur ces petits textes et distinguer le mode actif autrement que par la couleur. Refaire les mesures dans les autres thèmes. |
| P2 · 01 à 03, 07 | Consulter la V1 puis passer au lanceur générique repropose la dernière version, conformément au cahier des charges. Le projet d’exécution présélectionné peut surprendre après Architect. | Proposer depuis la version consultée un raccourci explicite vers la préparation dans Operate et distinguer projet de conception et destination. Conserver le récapitulatif. |
| P2 · 04, 05 | « Sélectionnez une tâche pour lancer l’implémentation » apparaît au centre et dans la saisie inactive. Le modèle et les outils de développement occupent l’espace. Les dates fixes de la démo affichent partout « 330 j ». | Une seule invitation à choisir un agent ou lancer un système. Montrer les outils pertinents pour la cible. Dater les exemples relativement au démarrage. |
| P2 · 09, 11, 12, 21 | « Pas de verdict final », « Travail physique encore actif », « occurrence » et « pas encore consommée » prennent le pas sur l’action attendue. | Afficher d’abord « En cours », « En attente de votre accord » ou « Réponse enregistrée ». Réserver les termes du moteur aux détails. |

## 4. Un chat commun avec des droits propres à chaque agent

**Un fil par instance dans une exécution.** Une étape du graphe est un point
d’entrée vers le travail effectué. Si un même agent réutilise son instance à
deux étapes, les deux liens ouvrent le même fil à deux endroits différents.
Si deux branches créent deux instances, elles ont deux fils. Une étape sans
agent ou pas encore démarrée montre son état et ses liens utiles. Une étape
visitée plusieurs fois permet de choisir le passage voulu.

1. **Réunir la sélection.** Donner à la liste, à la recherche, aux notifications,
   au graphe et au volet droit une cible commune. Pour un agent, associer la
   machine, la [clé de la capture](../src/services/agsdl/runGraphProjection030.ts)
   et `instanceId`. Une demande ou une occurrence peut préciser la destination.
   Sans agent désigné, ouvrir l’exécution avec ses agents dépliés. En cas de
   parallélisme, laisser choisir le destinataire.
2. **Partager le rendu.** Réutiliser le fil, la présentation des messages,
   les cartes de décision, la saisie et la gestion du défilement de
   [ChatZone](../src/components/chat/ChatZone.tsx) dans Architect, Chat et
   Operate. Brancher chaque source de données par un adaptateur. Conserver les
   conversations classiques existantes et isoler les brouillons par cible.
3. **Respecter le moteur.** Les [projections d’agents](../src/services/workflowAgentTasks.ts)
   portent `conversation_id: null`. Pour les archives, le `conversationId`
   d’accès peut désigner le système entier. Les [règles de propriété](../src/services/workflowTaskOwnership.ts)
   séparent ces agents du chat ordinaire. Supprimer le filtre de la file ou
   créer une conversation indépendante ne rétablirait pas leur historique.
   Les [commandes natives](../src-tauri/src/commands/agsdl_execution.rs)
   distinguent livraison de message, réponse humaine et contrôle d’exécution.

| Situation | Dans le fil partagé | Action permise |
| --- | --- | --- |
| Historique partiel, données périmées, agent terminé ou indisponible | Afficher les événements connus et la raison de la lecture seule | Relire ou actualiser. Aucun envoi vers une autre cible |
| Question ou approbation | Montrer le contenu et l’auteur, conserver le reçu de décision | Répondre par la commande structurée avec la cible, `requestId` et la révision attendue |
| Demande privée | Montrer son motif et son état | Ouvrir la saisie privée dédiée |
| Instance qui accepte un message libre | Afficher la saisie et les seules options de livraison disponibles | Vérifier les droits au moment de l’envoi et conserver le brouillon en cas d’échec |

Le [service de messages](../src/services/agsdl/messages030.ts) expose des
livraisons et, pour une instance, certains textes de travail. Cette trace
ne garantit pas une transcription intégrale. Afficher les événements avec
leur nature réelle et indiquer les manques. Vérifier les données du moteur
avant de promettre le verbatim des réponses. Réutiliser `messageTargets030`
et `sendRunMessage030` avec les contrôles de fraîcheur et de localité du
moniteur. Un agent d’un graphe piloté doit notamment être dans l’état
admissible `held` et avoir un sélecteur compatible. La présence d’un nœud
ne suffit pas à autoriser l’écriture.

## 5. Vérifications et ordre de correction

**Les 15 fichiers de tests ciblés passent.** Leur couverture explique
pourquoi les ruptures restent possibles. [ImplementWorkspace](../src/components/implement/ImplementWorkspace.test.tsx)
injecte le catalogue initial. [OperateWorkspace](../src/components/operate/OperateWorkspace.test.tsx)
monte le navigateur isolément. [TaskQueue](../src/components/tasks/TaskQueue.test.tsx)
teste aussi l’ouverture native en rendant directement la fenêtre avec un
graphe simulé. [operateExamples](../src/demo/operateExamples.test.ts)
déclenche la relecture qui fait avancer le scénario. Ces tests vérifient
des contrats utiles. Il manque la traversée de l’interface réellement montée.

```sh
bun run test ImplementWorkspace.test OperateWorkspace.test OperateColumn.test \
  TaskQueue.test taskExecutionGraph.test workflowAgentTasks030.test \
  operateExamples.test src/demo/runtime.test messages030.test \
  HumanRequests030.test ExecutionMonitor030.test ChatZone.test
```

### Ordre proposé pour les tests de parcours et les corrections

1. **Cible commune.** Charger les vrais panneaux d’Operate avec deux lancements
   de la même version. Fermer la notification, chercher le premier lancement,
   changer de mode et revenir. Vérifier qu’aucun détail du second projet
   n’est proposé et qu’une actualisation conserve les fils.
2. **Accès au chat.** Ouvrir un agent depuis la liste, le graphe et une
   notification. Passer de A à B puis revenir à A. Vérifier historique,
   position de lecture, brouillon et sélection. Couvrir un agent masqué,
   une instance réutilisée et deux branches parallèles.
3. **Intervention.** Tester lecture seule, écriture autorisée, demande périmée,
   réponse refusée, nouvel essai et accès privé. Une réponse ne doit modifier
   que la demande visée et ne doit être envoyée qu’une fois.
4. **Démo et présentation.** Laisser une revue progresser seule jusqu’à
   l’accord humain, la mettre en pause puis la reprendre. Vérifier dans un
   navigateur les deux dimensions, le graphe visible et cliquable, le clavier
   et les contrastes. Aligner ensuite le guide et les exemples sur le parcours.
5. **Bureau.** Rejouer le même scénario sous Tauri avec l’historique réel,
   une interruption et une reconnexion avant de conclure sur la disponibilité
   des messages et la persistance des sélections.
