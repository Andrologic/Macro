# Permissions de l’assistant par conversation

Dans l’application de bureau, la carte de mise en route propose **Strict** et
**Équilibré**. Dans **Paramètres → Général → Sécurité et approbations**, on peut
aussi choisir **YOLO**. Ce réglage donne le niveau par défaut de Chat et
d’Architect.

Dans la zone de saisie, le bouton de permissions indique le niveau courant.
Ouvrez-le pour voir si la conversation suit **Par défaut** ou conserve un choix
explicite. Un choix explicite reste propre à la conversation, même s’il coïncide
avec le réglage général au moment du choix. **Par défaut** rétablit le suivi des
réglages. Le passage à YOLO demande confirmation, y compris lors de ce retour.

| Action disponible | Strict | Équilibré | YOLO |
| --- | --- | --- | --- |
| Lecture autorisée par le contexte | Libre | Libre | Libre |
| Modification courante, par exemple une mise à jour dans Architect | Accord | Libre | Libre |
| Web, outils MCP et scripts de skills | Bloqués | Accord | Libre |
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

## Dépendances pour la revue automatique

La révision Argentic épinglée dans [Cargo.toml](../src-tauri/Cargo.toml)
(`ed2ee6f0`) décrit la revue des règles `ask` du harnais AgSDL dans
`docs/argentic-harness.md`. Le champ `permissions.reviewer` désigne le
relecteur et `reviewerModel` sélectionne le modèle côté hôte. Les verdicts
sont `APPROVE`, `DENY` et `ESCALATE`. Cette révision exige encore une
personne pour les demandes du shell, du proxy réseau et de MCP. Le travail
en cours dans Argentic étend la revue à ces actions du harnais.

Chat et Architect évaluent leurs appels via `evaluateToolSecurity`. YOLO
dispense de certaines demandes d’accord sans faire examiner l’action par un
modèle. La revue automatique doit rester absente du sélecteur tant que Macro
ne dispose pas des éléments suivants.

1. Une révision qualifiée et une capacité explicite de revue des demandes
   de l’assistant, avec un modèle configuré côté hôte.
2. Un raccordement au traitement des demandes `ask`, distinct du niveau de
   risque. Les refus et les accords humains obligatoires restent prioritaires.
3. Une vérification de l’action et de la politique courante avant exécution,
   avec traçabilité du verdict, escalade vers une personne et refus en cas
   d’erreur, de délai dépassé ou d’escalade sans réponse.
