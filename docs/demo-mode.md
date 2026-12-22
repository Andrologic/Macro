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
rythme de l’actualisation d’Operate et respectent les pauses. Les planifications
s’enregistrent et se modifient dans la démo. Leur échéance reste illustrative.
Les réponses ne sollicitent aucun fournisseur et aucune commande ni intégration
externe n’est exécutée.

Dans Architect, tu peux créer un projet ou un brouillon, adapter une version,
modifier les ressources texte et enregistrer une nouvelle version. Recharger
la page restaure les données de départ.

## Démo historique

`bun run dev:demo:legacy` lance les anciens écrans sur `http://127.0.0.1:1439/`.
Les sections suivantes décrivent cette variante.

### Scénario et interactions

- Quatre projets métier fictifs : Luma Mobile, Atlas Studio, Helio Data et Meridian Commerce.
  Un cinquième, Nouveau projet, ne possède aucun blueprint local.
- Treize blueprints de projet AgSDL 0.2, avec graphes et conversations : release, assistant client,
  compte rendu vocal, revue avant livraison, import de catalogue, diagnostic
  d’incident, remboursement accompagné, livraison multi-plateforme, rédaction
  supervisée, équipe support permanente, cellule de crise, correctif piloté par les
  tests et reprise audio. Deux blueprints communs, Assistant et Chantier coordonné,
  complètent ces exemples.
- Chaque blueprint est un document AgSDL écrit comme en production, dans
  `src/demo/agsdl/<id>.agsdl.json` : configurations nommées avec leur modèle,
  services propres au projet, ressources et compétences seulement là où le cas
  les utilise. Le fichier `<id>.meta.json` voisin porte ce que Macro affiche
  autour du document : titre, projet, icône, conception et titres des blocs.
  Les identités des services sont fictives. Les documents passent les lecteurs
  officiels d’AgSDL 0.2 (Python et JavaScript).
- Graphes avec branches conditionnelles, contrôles parallèles et regroupement,
  points de validation humaine, traitement des erreurs et boucle de diagnostic.
- Compositions paramétrées réutilisées pour plusieurs agents, avec des sorties
  nommées et des graphes de détail. Les compositions ne sont pas imbriquées,
  conformément au contrat 0.2.
- Agents persistants, messages de steering, décisions nommées, limites de visites,
  configurations choisies à l’initialisation et ressources structurées.
- Import de catalogue : lignes JSON contraintes par `valueSchema`, correction sur
  `OUTPUT_CONSTRAINT` dans le même agent et chemin distinct pour les erreurs techniques.
- Diagnostic d’incident : configuration de l’enquête choisie selon la gravité.
- Cellule de crise : trois analystes en compétition, décision à trois issues, même
  composition utilisée pour trois spécialistes, double accord, effet externe,
  contrôles parallèles obligatoires et transmission de leurs résultats nommés.
- Correctif piloté par les tests : décision à quatre issues, boucle des tests en
  échec et boucle de relecture imbriquées vers le même développeur, limites de
  passages, appel de tests en erreur et accord avant une étape d’agent protégée.
- Lecture des graphes : le chemin principal reste dans une colonne, les
  alternatives se placent à côté, les retours et les connexions éloignées suivent
  des rails latéraux partagés par bloc cible.
- Blocs : les étapes d’agent et les approbations sont des cartes, les appels
  déterministes des barres à angles coupés, les sous-processus des cartes à
  ouvrir et les étapes de routage des pastilles. La deuxième ligne nomme qui
  exécute l’étape : l’agent, le service appelé, le valideur ou la composition.
  Les agents des démos portent un rôle, les étapes une action.
- Liaisons : trait gris pour l’enchaînement, rouge atténué pour les erreurs, qui
  partent d’une sortie marquée sur le bord du bloc. La légende s’ouvre depuis les
  contrôles du graphe ; le détail de chaque liaison reste au survol.
- Compétences partagées, contenus référencés et équipe sans graphe imposé.
- Soixante-seize tâches réparties entre dix-huit exécutions fictives, dont une
  édition archivée. Elles restent individuelles dans les quatre états de la file,
  avec des dépendances et des conversations propres à chaque situation. Fichiers virtuels propres à chaque projet.
- Consultation et modification des instructions et du modèle d'un agent.
- Tâches avec états et conversations, navigation entre les modes.
- Composeur normal et réponses locales simulées, sans appel à un fournisseur.
- Paramètres, catalogue de modèles, skill et serveur MCP fictifs.
- Terminal simulé. Aucune commande n'est exécutée.
- Fichiers et modifications conservés uniquement en mémoire.

Les vues sont celles du produit actuel. Ce socle sert à retravailler ensuite
Architect, Operate et les parcours d'export dans l'application elle-même.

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
instructions et son modèle, enregistrer, envoyer un message, parcourir les tâches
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

La variante historique lancée avec `bun run dev:demo:legacy` conserve le
graphe simulé accessible depuis le menu des tâches.

## Blueprints communs à Macro

Dans Architect, la section « Bibliothèque Macro » apparaît au-dessus des projets.
Son titre et celui de « Tous les projets » permettent de replier chaque section
indépendamment. Le choix est conservé pendant la session de démonstration ; une
recherche révèle temporairement les
résultats des sections repliées.
Elle contient Assistant et Chantier coordonné, avec leur propre graphe et leur
conversation. Les menus de plan existants permettent de renommer ces blueprints,
de choisir leur icône et de les archiver. Le bouton + ouvre un nouveau plan dans
cette bibliothèque. Les plans vides ne sont pas proposés au lancement.

Dans cette démo, la bibliothèque utilise un workspace synthétique isolé
`/demo/macro` et le même stockage de plans que les projets. Elle est exclue des
projets proposés dans Operate. Le catalogue « Communs à Macro » est construit à
partir des documents édités dans Architect, sans copie indépendante des prompts.
Un nouveau lancement reprend la dernière version enregistrée ; les préparations
existantes conservent leur snapshot. Cette bibliothèque de démonstration ne crée
pas de stockage global ni de projet dans le runtime de production.

## Lancer un workflow dans Operate

Le bouton d’ajout de la file ouvre « Lancer un workflow » dans la démo.
Le premier écran demande de choisir un projet, avec une recherche. Le catalogue affiche ensuite les
blueprints de ce projet : Release mobile et Compte rendu vocal pour Luma Mobile,
Revue avant livraison pour Atlas Studio, Import de catalogue pour Helio Data et
Remboursement accompagné pour Meridian Commerce. Une section « Communs à Macro »
propose Assistant et Chantier coordonné dans tous les projets. Changer de projet efface la
sélection du blueprint et les champs saisis. Les workflows à lancer sont
eux aussi limités au projet choisi. Le backend simulé refuse une préparation
avec un blueprint d’un autre projet. Les champs de préparation viennent
des métadonnées de leurs blueprints, dont les choix effectués dans Architect.

Le blueprint est le modèle réutilisable ; le workflow est ce qu’on prépare
puis lance à partir de ce modèle. La saisie est conservée automatiquement,
même incomplète, dans un brouillon unique. Fermer le dialogue attend la dernière
sauvegarde ; la prochaine ouverture permet de retrouver ce brouillon dans
« Workflows à lancer », sous le même projet. Une erreur de sauvegarde reste
visible et empêche la fermeture tant que la saisie n’est pas conservée.
Le seul bouton d’action est « Lancer », désactivé tant qu’un champ demandé par
le blueprint manque. Aucun objectif ou réglage supplémentaire n’est imposé par
Macro. Les valeurs déjà définies dans le blueprint sont héritées sans afficher
de contrôle ; seuls les champs restant à renseigner sont visibles. Les listes
affichent les noms sans descriptions ni compteurs. Il attend la conservation des dernières valeurs avant de
lancer la simulation. Chaque workflow possède une copie du blueprint et ses
propres valeurs. Les instructions d’origine restent inchangées.

Le lancement ajoute une carte indépendante et une conversation par étape de travail ou point d’accord dans
l’interface existante d’Operate. Les tâches restent affichées individuellement,
avec leurs statuts et leurs dépendances. La liste ne comporte pas de titres de
catégories : l’ordre est À lancer, En attente, En cours, puis Terminées, comme
les filtres du haut. Le bouton filtre propose « Archives », « Sans action requise »
et « Tâches bloquées ». Ces cases se combinent et restent mémorisées entre les
modes. Les tâches bloquées sont masquées par défaut, sans entrée parent ni
regroupement par workflow. Elles réapparaissent lorsqu’elles peuvent démarrer.
Les tâches sans interaction sont masquées par défaut. Les exécutions déjà présentes sont des captures de situations, sans fournisseur actif. Les nouveaux lancements suivent leur simulation écrite. Les questions,
approbations, erreurs et actions de lancement restent visibles. Les archives
peuvent s’ajouter à la liste avec une pastille dédiée. Les compteurs de statuts
suivent les filtres sans doublons. Les compteurs des projets indiquent le nombre de tâches actives.

Le clic droit d’une tâche, ou son menu à trois points, propose « Voir le workflow ». Le graphe s’ouvre en modal avec le bloc concerné sélectionné et les états des tâches visibles. Les associations des exemples sont explicites. Pour un workflow lancé, le graphe est capturé au lancement : modifier ensuite le blueprint dans Architect ne change pas cette capture. Chaque tâche appartient au vrai graphe de son blueprint, y compris les exemples de la Bibliothèque Macro exécutés dans un projet. Une ancienne édition conserve ses propres associations et ne renvoie pas aux tâches de l’édition actuelle. Les appels de composition sont liés aux blocs du graphe principal, sans inventer un état unique pour leur modèle partagé. Les étapes techniques déjà parcourues ont un indicateur dans le graphe et ne créent pas de tâche dans la liste.

Le blueprint Assistant démarre en attente. La consigne se donne directement dans
la tâche, après le lancement. Les autres blueprints utilisent leurs valeurs
héritées. Une simulation avance toutes les sept secondes sur un parcours écrit pour chaque exemple. Les contrôles parallèles démarrent ensemble, la synthèse attend leurs résultats et les questions restent en attente de réponse. Le rédacteur persistant reste actif jusqu’à la transmission de la consigne. Une relecture ou une approbation ne se termine pas automatiquement ; écrire un message ordinaire ne vaut pas accord. Ces parcours servent à tester la navigation, les compteurs et les conversations. Ils ne constituent pas un interpréteur AgSDL : les autres branches restent visibles dans le graphe, et aucune approbation ni aucun effet externe réel ne sont exécutés.
Les nouveaux résultats sont fictifs. Aucune connexion ou opération Git réelle
n’est effectuée. Le rechargement de la page réinitialise les préparations et
les exécutions comme le reste de la démo. Le dialogue de production n’est pas
remplacé.

## Organiser les blueprints dans les projets et la bibliothèque

Les projets du navigateur Architect utilisent une icône de couches par défaut.
Leur bouton + et leur menu contextuel proposent « Nouveau dossier ». La Bibliothèque
Macro propose la même organisation, avec ses propres dossiers et sous-dossiers. Les dossiers
visuels peuvent contenir des sous-dossiers, être renommés, repliés ou déplacés.
Le clic droit sur un dossier propose « Nouveau blueprint » et « Nouveau sous-dossier ».
Un nouveau blueprint ouvre un brouillon AgSDL distinct dans ce dossier, sans
réutiliser ni déplacer un brouillon vide déjà présent ailleurs. Retirer un dossier
remonte ses blueprints et ses sous-dossiers dans son parent, sans les supprimer.

Un blueprint ou un dossier se déplace sur un autre dossier par glisser-déposer, et revient à la racine
en le déposant sur la ligne du projet ou l’en-tête de la Bibliothèque Macro. Son menu
propose aussi « Déplacer vers… ». Un déplacement reste dans le même projet ou dans
la Bibliothèque Macro, sans transfert entre ces espaces. Un dossier ne peut pas être déplacé
dans lui-même ni dans l’un de ses descendants. Les anciens dossiers sans parent
restent à la racine. Les identités incluent la branche pour
ne pas confondre deux plans portant le même identifiant. La recherche révèle les
plans correspondants dans les dossiers repliés. Les épingles restent des raccourcis.

Cette organisation est une préférence locale du navigateur, conservée lors des
changements de mode. Elle ne modifie ni les fichiers Git ni les documents AgSDL
et n’est pas synchronisée entre machines. Comme les autres données de la démo,
elle est réinitialisée au rechargement complet.


## Menus du panneau gauche

Le clic droit est disponible sur les projets, la Bibliothèque Macro, les dossiers,
les blueprints, les tâches d’Operate et les conversations de Chat. Il ne change
pas l’élément actif. Les actions sont les mêmes que dans le menu de l’élément.
Le fond du panneau et les en-têtes généraux proposent les actions du mode courant.
Les champs de recherche gardent le menu d’édition de texte du navigateur.
Les menus sont affichés hors des listes défilantes pour rester visibles, même en
bas de liste. Un seul s’ouvre à la fois ; Échap, le clic extérieur ou le défilement
le referment. Les flèches permettent de parcourir les actions disponibles.


## Cas qui éprouvent l’interface

Ces données passent par les composants et les préférences du produit. Aucun arbre
ou menu alternatif n’est réservé à la démo.

| Parcours | Exemple | Ce qu’il permet de vérifier |
| --- | --- | --- |
| Dossiers et clic droit | Produit → Livraison → Contrôles dans Luma | Trois niveaux, création dans le bon dossier, déplacement et suppression sans perte de contenu. |
| Bibliothèque commune | Développement → Patterns réutilisables, dossier À explorer vide | Même organisation que les projets, déplacement, création contextuelle et état vide. |
| Recherche et repli | Cellule de crise dans Incidents, replié au départ | La recherche révèle un blueprint dans un projet et un dossier repliés, puis conserve le choix de repli. |
| Identité et épingles | Assistant dans Atlas et dans la Bibliothèque Macro | Même nom, documents distincts, épingles et actions correctement rattachées. |
| Noms longs | Rédaction supervisée avec validation éditoriale et révision du même agent | Troncature dans le navigateur, les cartes et le catalogue, instructions complètes dans le détail. |
| Saisie différée | Release mobile dans Workflows à lancer | Version déjà renseignée, deux champs manquants, lancement interdit avant complément, reprise du même brouillon. |
| Projet vide | Nouveau projet dans le lancement | Absence de blueprint local et accès maintenu aux blueprints communs. |
| Questions | Clarifier les passages ambigus | Deux questions, choix proposés, réponse libre, navigation et conservation du récapitulatif après rechargement des messages. |
| Deux usages d’un blueprint | Remboursement accompagné, commandes 1042 et 1049 | Accord encore attendu dans l’un ; refus et proposition d’échange à relire dans l’autre. Les graphes ne mélangent pas leurs tâches. |
| Erreur d’un outil externe | Publication à double accord · Service indisponible | Deux accords terminés, publication échouée, tâche de reprise visible et aucune fausse confirmation de publication. |
| Filtres combinés | Archives, Sans action requise et Tâches bloquées | Accès aux étapes secondaires et à l’édition archivée, sans créer de catégories ni de doublons dans la liste. |

Les conversations utilisent aussi les questionnaires structurés du chat réel.
Le backend de démo conserve leur contexte caché et les références de contexte lors
de l’enregistrement des messages. Les captures déjà présentes restent des
situations à examiner ; les nouveaux lancements suivent les parcours simulés.

## Interactions des graphes

Le survol d’un bloc affiche sa description AgSDL, si elle est renseignée.
La description est aussi accessible au focus clavier. Le clic droit
propose les détails du bloc et, dans Architect, son ajout au chat. Dans le graphe
d’exécution, il propose l’ouverture de la tâche liée. Les détails d’une exécution
consultent la source capturée et ne modifient pas le blueprint. Le clic droit sur
le fond permet de recentrer le graphe. Échap ferme d’abord l’aperçu ou le menu,
puis le modal du graphe.
