# Mode démo intégré

Le mode démo charge les composants, les stores et la navigation de Macro. Un
backend en mémoire remplace les appels Tauri avant le chargement de l'application.
Il permet de travailler l'interface avec des données fictives sans ouvrir un
profil utilisateur ou un dépôt réel.

## Lancement

```sh
bun run dev:demo
```

Ouvrir `http://127.0.0.1:1438/`. Recharger la page restaure le scénario initial,
y compris les préférences.
Le port est strict pour éviter d'ouvrir accidentellement une autre instance.

Le lancement actuel utilise le frontend réel dans le navigateur. Ce mode refuse
de démarrer dans une fenêtre native qui possède déjà un backend Tauri. Un
lancement natif devra isoler le profil avant le démarrage du backend.

## Exemples dans Architect et Operate

**Contrôle du catalogue** est sélectionné au
démarrage. Le Flow du brouillon montre un contrôle, un rapport et une validation
humaine. Le menu du panneau droit permet de comparer les deux versions
sauvegardées tout en gardant la même conversation. Ce système montre aussi les
agents, une compétence, un outil MCP fictif, deux ressources et un formulaire
de lancement. Le projet **Studio** contient **Brief de livraison**, qui attend
une consigne libre et prévoit un dossier par lancement, et **Revue du portail
client**, qui réunit deux contrôles parallèles avant une validation humaine.
**Compte rendu vocal** reprend un cas de la démo historique : une transcription
avec deux prénoms à confirmer avant la rédaction.
Dans **Service client**, **Accueil des demandes** est un circuit de service
client : l’accueil oriente le message du client vers Commandes ou Retours, le
référent prépare une réponse à partir du registre des commandes, puis une
validation humaine l’approuve ou l’écarte. **Projet vierge** illustre
l’état d’un projet sans système.

Architect et Operate partagent ces quatre projets. Chaque exécution d’exemple
appartient au projet qui contient son système, et un projet créé dans
Architect devient une destination de lancement. Les conversations de Chat ne
sont rattachées à aucun projet.

Dans Chat, une question sur une facture, par exemple « Où en est la facture
F-2026-11 ? », déclenche une demande de secret simulée. La carte privée demande
une clé pour un service de facturation fictif. La démonstration ignore la valeur
saisie dès sa réception, sans la conserver, puis répond avec un état de facture
prévu à l’avance. Une demande qui parle de mot de passe ou d’identifiant, par
exemple « Connecte la base clients avec mon mot de passe », déclenche à la place
un enregistrement simulé dans le coffre : la carte demande un identifiant et un
mot de passe pour le serveur fictif **Base clients**, puis la démonstration les
ignore sans rien enregistrer. Comme dans l’application, une seule demande attend
une réponse à la fois : une seconde demande est refusée tant que la première
reste ouverte.

Les ressources texte s’ajoutent au brouillon depuis le menu contextuel du
système. Les versions sauvegardées gardent leurs propres ressources. Les
conversations sont préremplies et l’aperçu du lancement ne déclenche aucune
exécution.

Dans la même session, ouvrir **Operate** pour examiner neuf
exécutions liées aux versions enregistrées. Les exemples montrent une relecture en parallèle,
un accord attendu, une question sur le public d’un brief, un rappel reporté,
une exécution en pause, un rapport terminé, un fichier d’import illisible et
une réponse à un client à valider (**Tasse cassée MC-1043**). Lancer
**Accueil des demandes** avec un message comme « Où en est ma commande
MC-1042 ? » ou « Ma tasse MC-1043 est arrivée cassée » : la demande suit la
branche Commandes ou Retours, puis attend ta validation. Les étapes pilotées
par un graphe peuvent être en lecture seule ou attendre une réponse précise.

La liste contient aussi un contrôle du catalogue prévu le lendemain.
Dans Operate, tu peux répondre aux demandes préchargées, reporter un rappel,
mettre une exécution en pause, la reprendre, la terminer ou supprimer un
résultat terminé. Le lanceur permet de préparer une version et de créer une
exécution simulée. Dans Operate, lance **Revue du portail client**, version 1,
pour suivre le cadrage, les deux contrôles simultanés et la synthèse. Le bilan
attend ta décision. Choisis « Approuver » ou « Refuser », ajoute un commentaire
si nécessaire puis confirme. Les deux réponses terminent la revue. Le fil
conserve le choix et le commentaire. **Compte rendu vocal**, version 1,
attend la confirmation des prénoms avant de rédiger. Les étapes avancent au
rythme de l’actualisation d’Operate et respectent les pauses.
Les réponses ne sollicitent aucun fournisseur et aucune commande ni intégration
externe n’est exécutée.

Dans Architect, tu peux créer un projet ou un brouillon, adapter une version,
modifier les ressources texte et enregistrer une nouvelle version. Recharger
la page restaure les données de départ.

## Limites actuelles

Toutes les commandes de Macro ne sont pas encore simulées. Les opérations
inconnues échouent explicitement, sans transfert vers le backend réel. Architect
reste consacré à la conception. Son en-tête propose l’export à gauche de
l’agrandissement. Les blueprints sont créés dans les données fictives. Les exports
téléchargent réellement un fichier local. Les réponses du chat, les décisions
et les transitions d’étapes sont simulées. Les intégrations externes, la dictée,
la sauvegarde et la mise à jour de l’application ne sont pas reproduites.

Ne pas qualifier ce mode de démonstration exhaustive avant d'avoir simulé et
vérifié ces parcours. Les journaux `[demo:unsupported]` identifient les commandes
à compléter. Ajouter leurs contrats dans `src/demo/runtime.ts` et des documents
dans `src/demo/agsdl/`, sans ajouter de contournement dans les composants.

## Isolation et vérification

Le mode nécessite `DEV` et une valeur de `VITE_MACRO_DEMO` fournie par le script. La compilation de production élimine
son import. Les préférences et les stockages web sont en mémoire. Les requêtes
HTTP natives sont interceptées et les requêtes web externes sont refusées. Le
catalogue externe de modèles reçoit une réponse locale vide ; les modèles de
la démo sont fournis explicitement.

```sh
bun test src/demo/runtime.test.ts
bun run typecheck
```

Pour une vérification visuelle, changer de projet, ouvrir un agent, modifier ses
instructions et son modèle, enregistrer, envoyer un message, parcourir les exécutions
et les paramètres, puis recharger la page. Les données initiales doivent réapparaître.

## Architect et Operate

Dans Architect, le panneau droit commence directement par le visualiseur AgSDL,
sans bloc de préparation au-dessus. Les instructions des agents se modifient
à partir des blocs ou dans le chat. Les attentes de lancement des exemples restent
conservées dans les métadonnées du blueprint.

Dans Architect, choisir **Lancer**. Si le brouillon a changé, enregistrer une
version pour continuer. Pour partir d’une version précise, la choisir dans
**Versions** avant de cliquer sur **Lancer**. La préparation s’ouvre dans
Operate. Elle regroupe le projet éventuel, les champs requis et les vérifications.
Déplier **Modifier** pour changer le nom ou les autres réglages.

On peut aussi partir d’Operate. Sans sélection, **Lancer un blueprint** apparaît
au centre. Après le choix du système, la dernière version est proposée.

Dans **Tâches**, choisir une carte pour ouvrir son chat au centre. Les autres
conversations restent accessibles. Utiliser **Par exécution** dans les filtres
ou dans le menu d’une carte pour isoler une exécution. Retirer le filtre
avec la croix pour retrouver la liste complète en gardant le même fil ouvert.
Le bouton **Graphe** du chat ou le menu contextuel de la carte
affiche le graphe à la demande. Sur une fenêtre étroite, il prend la place de
la liste. Sélectionner un nœud déjà parcouru pour retrouver le fil correspondant.
Après le lancement, l’exécution s’ouvre automatiquement. Si l’utilisateur a
changé de conversation ou de mode pendant le démarrage, une notification
propose **Voir l’exécution**.

## Menus du panneau gauche

Le clic droit est disponible sur les projets, la Bibliothèque Macro, les dossiers,
les blueprints, les conversations d’Operate et celles de Chat. Il ne change
pas l’élément actif. Les actions sont les mêmes que dans le menu de l’élément.
Le fond du panneau et les en-têtes généraux proposent les actions du mode courant.
Les champs de recherche gardent le menu d’édition de texte du navigateur.
Les menus sont affichés hors des listes défilantes pour rester visibles, même en
bas de liste. Un seul s’ouvre à la fois ; Échap, le clic extérieur ou le défilement
le referment. Les flèches permettent de parcourir les actions disponibles.

## Interactions des graphes

Le survol d’un bloc affiche sa description AgSDL, si elle est renseignée.
La description est aussi accessible au focus clavier. Le clic droit
propose les détails du bloc. Les détails d’une exécution
consultent la source capturée et ne modifient pas le blueprint. Le clic droit sur
le fond permet de recentrer le graphe. Échap ferme d’abord l’aperçu ou le menu,
puis le modal du graphe.
