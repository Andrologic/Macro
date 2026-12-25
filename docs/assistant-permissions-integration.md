# Permissions de l’assistant par conversation

Dans l’application de bureau, la carte de mise en route propose **Automatique** et
**Strict**. Dans **Paramètres → Général → Sécurité et approbations**, on peut
aussi choisir **YOLO**. Ce réglage donne le niveau par défaut de Chat et
d’Architect.

Dans la zone de saisie, le bouton de permissions indique le niveau courant.
Ouvrez-le pour voir si la conversation suit **Par défaut** ou conserve un choix
explicite. Un choix explicite reste propre à la conversation, même s’il coïncide
avec le réglage général au moment du choix. **Par défaut** rétablit le suivi des
réglages. Le passage à YOLO demande confirmation, y compris lors de ce retour.

| Action disponible | Strict | Automatique | YOLO |
| --- | --- | --- | --- |
| Lecture autorisée par le contexte | Libre | Libre | Libre |
| Modification courante, par exemple une mise à jour dans Architect | Accord | Libre | Libre |
| Web, outils MCP et scripts de skills | Bloqués | Revue par l’IA | Libre |
| Commande de terminal dans Chat | Accord à chaque commande | Accord à chaque commande | Accord à chaque commande |

« Libre » signifie que le niveau de permission n’ajoute aucune demande d’accord.
Chaque outil conserve ses propres contrôles. Le terminal est indépendant de
l’espace de travail et indisponible dans Architect. Les limites des outils de
fichiers demeurent en vigueur. Les agents d’un blueprint suivent leurs
permissions AgSDL et les limites de l’hôte. Le choix du fil ne modifie ni le
blueprint ni la politique de son exécution.

## Résolution et durée de vie

- Le premier choix explicite peut créer la conversation avant le premier envoi.
  Le brouillon est conservé. Le sélecteur est verrouillé pendant une réponse ou
  une approbation. Il indique le niveau du tour en cours. Si le défaut change,
  le niveau du prochain message apparaît à côté. Modifier le choix du fil
  efface ses accords mémorisés. Modifier le défaut efface ceux des seuls fils
  qui le suivent, même si on rétablit ensuite le niveau précédent.
- Le réglage SQLite `assistantPermission:<conversationId>` contient le niveau
  explicite. Le retour au défaut et la suppression de la conversation effacent
  ce réglage. Une valeur illisible bloque le chargement de la politique.
  Le bouton de permissions permet alors de réinitialiser ce fil en mode Strict.
  Une erreur de lecture temporaire permet de réessayer sans modifier le choix.
- Pour chaque nouveau tour, `loadScopedTurnConfiguration` transmet l’identité
  de la conversation à `config_get_snapshot`. Rust remplace le seul champ
  utilisateur `tools.riskLevel` en mémoire, puis applique les restrictions de
  projet. Chat et Architect fournissent aujourd’hui une liste de projets vide.
  Les autres consommateurs de la configuration restent inchangés.
- Un envoi différé utilise l’identité du fil destinataire. Une reprise du même
  tour conserve les capacités capturées. Lors d’une approbation, Macro revérifie
  le contexte et la politique. Les opérations privées MCP et l’enregistrement
  de secrets relisent le choix côté Rust avec l’identité admise pour le tour.
  Le client distant sans IPC natif ne propose pas ce sélecteur.

## Revue automatique

Pour chaque accès au Web, appel MCP ou exécution de script, Macro interroge
le modèle du tour dans une requête séparée, sans outils. Le fournisseur reçoit
la demande du tour, l’identité de l’outil et ses arguments. Cette requête peut
entraîner un coût supplémentaire. Le terminal et les demandes privées de secrets
conservent leurs contrôles humains. Les accords mémorisés ne remplacent pas la
revue automatique.

- `APPROVE` autorise cet appel uniquement. Macro revérifie les arguments,
  l’espace de travail, la politique et la disponibilité de l’outil.
- `DENY` bloque l’action. Une réponse non reconnue ou un échec du modèle
  la bloque également. Macro demande l’annulation de la revue après 30 secondes.
- `ESCALATE` ouvre la demande d’accord habituelle, sans mémorisation. Sans
  réponse, l’action ne s’exécute pas. Macro demande aussi un accord si la
  demande est vide, si les données dépassent 24 000 unités UTF-16 ou si une
  nouvelle consigne a été transmise au cours du tour.

La trace de l’outil conserve le verdict dans `automatic_review` ou `ERROR`
en cas d’échec. La revue par modèle peut se tromper. Le réglage initial
est **Automatique**. Macro interprète les anciennes valeurs `balanced` comme
`automatic`, y compris dans les conversations existantes, sans réécrire les
données enregistrées. Pour bloquer les accès externes, choisir **Strict**.

Argentic 0.3.0 fournit la revue des agents AgSDL selon `permissions.reviewer`.
Cette API est interne au moteur. Chat et Architect appliquent les trois verdicts
dans leur propre circuit d’approbation, sans modifier la politique des blueprints.
