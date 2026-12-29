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
| Modifier un horaire | Conserver le parcours existant et sa confirmation | `operateServerInboxStore.test.ts`, `OperateServerPanel.test.tsx` |

## Recette de lecture

Ouvrir une tâche locale sans agent métier puis un déploiement avec deux
passages datés. Demander le dernier résultat puis comparer les deux rapports
distants. Vérifier les chiffres dans les rapports d’origine. Fermer et rouvrir
Desktop avec un brouillon. Changer de tâche, puis de compte, et contrôler
l’isolation. Vérifier également le cas sans modèle, le refus de lecture, la
perte de connexion et une réponse tardive après retrait des droits.
