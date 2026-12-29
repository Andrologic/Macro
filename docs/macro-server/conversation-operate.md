# Conversation d’une tâche dans Operate

## Activer la recette

Lancer `VITE_MACRO_TASK_AGENT=1 bun run tauri:dev` avec un profil de recette.
L’option est réservée au développement et à la compilation de préproduction.
La saisie et le stockage nécessitent Desktop. Le bouton de détails donne accès
aux commandes habituelles. L’ouverture du fil ne lance ni travail ni inférence.

Chaque lancement local a son propre fil, identifié par la capture complète de
l’exécution. Sur le serveur, l’origine, le compte, l’instance, l’espace et le
déploiement identifient le fil commun aux versions successives. Une exécution
sans identifiant de déploiement reste isolée. Les permissions de lecture
cloisonnent aussi l’historique. La session active est contrôlée séparément.
La base locale garde le brouillon, les échanges visibles et les références aux
passages. Les données brutes des outils restent hors de cet historique.

Le modèle sélectionné reçoit la question et le contexte récent du fil lors de
l’envoi. Le catalogue MCP interne `macro_operate` lui donne accès à
`task_status`, `list_runs` et `read_report`. La lecture locale porte sur la
dernière sortie disponible. La lecture distante exclut les réponses humaines.
Le modèle peut recevoir du contenu de rapport. Utiliser un fournisseur
autorisé pour ces données. Les services MCP tiers restent indépendants.

### Comparer deux rapports

Pour une demande directe comme « Compare les deux derniers rapports »,
Macro conserve le fil à l’écran et envoie la question sans les anciens
échanges. L’agent doit consulter `list_runs`, puis lire chaque rapport avec
`read_report`. Les deux outils donnent l’heure locale du départ et le décalage
UTC à cette date, en plus de l’horodatage en millisecondes.

Macro attend la fin de la réponse et vérifie que les deux identifiants les
plus récents ont chacun fait l’objet d’une lecture réussie pendant cet échange.
Si les deux passages ne sont pas disponibles ou si une lecture manque, le
brouillon reste modifiable. Une lecture peut être partielle, ce que l’agent
doit préciser. Le contrôle porte sur les lectures, pas sur l’exactitude de
chaque phrase générée. Il couvre les demandes directes reconnues en français
et en anglais. Les autres questions conservent le contexte récent du fil.

### Flux personnel sans modèle métier

Pour publier une commande déterministe, configurer le dossier par exécution
et autoriser explicitement le texte exact du script. Le plan annonce la lecture
du dossier privé et une liste de modèles vide. Un agent accessible dans le
graphe, même à travers une composition, exige toujours un modèle disponible.
La discussion utilise le modèle du poste uniquement lors de l’envoi d’une question.

Vérifier avec `echo 50 orders` que le refus bloque le départ, puis que
l’approbation permet une exécution sans fournisseur déclaré. Après réouverture,
`run.read` et l’inventaire présentent la sortie de la dernière commande directe
approuvée du flux principal réussi, avec les mêmes filtres que les rapports.
Les réponses MCP et les diagnostics internes ne constituent pas un rapport.

Si une exécution réussie apparaît sans rapport, comparer le résumé du fil et
la vue détaillée avec la version de serveur réellement en service. Les versions
antérieures à `167535226` savent lire les rapports des agents mais ne présentent
pas la sortie de ces commandes. Après mise à jour, rouvrir le passage existant
sans relancer la commande. Pour vérifier une réponse du chat, contrôler la
lecture de chaque rapport indépendamment de l’historique de la conversation.

## Commandes à préserver pendant la transition

| Action | Effet et décision | Couverture de référence |
| --- | --- | --- |
| Ouvrir un passage ou un rapport | Lecture dans l’espace autorisé | `OperateServerPanel.test.tsx`, `OperateRunDetail.test.tsx`, `task.test.ts` |
| Lancer une version locale | Choix des entrées puis validation du lancement | `ArchitectLaunchDialog.test.tsx` |
| Suspendre, reprendre ou arrêter localement | Agir sur la capture courante, confirmer l’arrêt | `RunOperatorControls030.test.tsx` |
| Lancer une fois sur le serveur | Confirmer la version et les capacités, puis consulter le reçu | `operateLaunches.test.ts` |
| Arrêter un passage ou répondre | Confirmer l’arrêt ou répondre personnellement à la demande précise | `operateControls.test.ts`, `HumanRequests030.test.tsx` |
| Suspendre ou reprendre un déploiement | Changer les futurs départs | `operateLifecycle.test.ts` |
| Retirer le mandat | Confirmer le retrait des droits de départ | `operateMandates.test.ts` |
| Modifier un horaire | Montrer l’ancien et le nouveau passage avant confirmation | `operateSchedules.test.ts`, `operateLifecycle.test.ts`, `task.test.ts` |

## Recette de lecture

Pour une tâche locale réduite à une commande comme `echo 50 orders`, vérifier
d’abord que le mode de lecture seule bloque le départ sans créer d’exécution.
Dans un profil de recette isolé, le lancement nécessite le réglage utilisateur
`tools.agsdlHostPermissions` approuvé à `"workspace"` et un projet accessible
en écriture. Une modification externe encore en attente ne suffit pas.
Revérifier les droits dans la fenêtre de lancement, puis lancer une seule fois.
Rétablir la lecture seule et vérifier que le fil peut toujours relire la sortie.

Sur macOS, conserver le même profil isolé et la même
[identité de signature](../macos-pilot-qa-signing.md) entre deux compilations.
Si le trousseau demande une autorisation, rouvrir les réglages pendant
l’attente et vérifier que la reprise reste visible sans déclencher une seconde
demande. Plusieurs lectures peuvent être nécessaires pour une même reprise.
Contrôler séparément la disponibilité des identifiants, la vérification de
la session par le relais et la lecture des rapports. Si le relais refuse
l’origine de développement, refaire le contrôle avec l’application empaquetée
et son origine native, en conservant la validation TLS.

Ouvrir une tâche locale sans agent métier puis un déploiement avec deux
passages datés. Demander le dernier résultat puis comparer les deux rapports
distants. Vérifier les chiffres dans les rapports d’origine. Fermer et rouvrir
Desktop avec un brouillon. Changer de tâche, puis de compte, et contrôler
l’isolation. Vérifier également le cas sans modèle, le refus de lecture, la
perte de connexion et une réponse tardive après retrait des droits.

## Propositions et décisions

Le catalogue ajoute uniquement les propositions disponibles sur la tâche
ouverte. Une proposition interrompt le tour de l’agent. La zone de réponse
montre l’action, la cible et, pour un départ distant, les capacités et modèles
du plan. Seule la personne devant Macro peut valider. Chaque décision est
utilisable une fois. Le changement de session, de cible, de version, de mandat
ou de plan invalide la proposition. La fermeture du fil abandonne la proposition
en attente. Le brouillon peut être repris sans déclencher un nouvel envoi.

Un lancement local depuis une archive ouvre la fenêtre de lancement de cette
version. L’utilisateur y vérifie les entrées avant le départ. Un arrêt vise un
passage précis. La suspension d’un déploiement et le retrait de son mandat
empêchent de futurs départs et laissent le passage courant se poursuivre.
Les outils de consultation des reçus utilisent les journaux existants et
n’envoient aucune nouvelle commande. Une commande confirmée ne garantit pas
la réussite du travail.

Les demandes du moteur utilisent les composants de réponse de Macro. Une
demande locale garde sa révision. Sur le serveur, l’identifiant du passage,
le fil, la demande et l’observation servent au contrôle de validité. Le serveur
peut rejeter une décision périmée. Si plusieurs demandes sont ouvertes,
choisir celle à traiter. Ces réponses ne passent pas par le modèle.

## Horaires dans le fil de la tâche

Interroger `task_status` pour connaître le prochain passage et son fuseau.
Distinguer une échéance suspendue, une lecture périmée et un départ confirmé.
Le modèle peut demander `propose_schedule`, `propose_reschedule` ou
`propose_clear_schedule` selon les droits et la capacité du serveur à vérifier
l’horaire affiché. L’identifiant de l’horaire reste dans Macro. Les outils de
suspension et de reprise s’appliquent au déploiement.

Pour « Chaque matin à 8 h », le poste calcule le premier départ dans son fuseau.
Pour « Décale à 9 h sauf le dimanche », la proposition montre la date, le fuseau
et les jours retenus. Le serveur compare la révision et l’horaire avant tout
remplacement. Une réponse perdue se vérifie par le reçu, sans second envoi.
Une ancienne instance ou plusieurs horaires simultanés permettent la lecture
du prochain passage, sans modification depuis le chat.

Un passage unique demande une date explicite et une heure future. La proposition
refuse une heure inexistante et retient la première occurrence d’une heure
doublée. Une récurrence saute les heures inexistantes. Le chat ne programme
que les passages uniques, quotidiens ou hebdomadaires dans le fuseau du poste.
Les fréquences horaires et mensuelles restent hors de ce parcours.

## Points de contrôle

- Dans le profil de recette, vérifier une commande autorisée et une commande
  en échec. Le fil reste disponible sans agent métier. Pour un appel en échec,
  le code du moteur est visible et la lecture est marquée partielle.
- Demander un seul lancement distant. Vérifier le refus, le double clic,
  une modification du plan pendant la confirmation et une réponse perdue.
  Après réouverture, seule la lecture du reçu initial est attendue.
- Contrôler une décision traitée ailleurs et la séparation entre le brouillon
  de conversation et le champ de réponse humaine. Les cas automatisés se
  trouvent dans `TaskConversation.test.tsx`, `task.test.ts`,
  `operateLaunches.test.ts` et `operateControls.test.ts`.
