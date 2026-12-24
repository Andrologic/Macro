# Permissions de l’assistant : intégration par conversation

Le niveau choisi dans les réglages et à la mise en route est la valeur par
défaut des nouvelles conversations. Le sélecteur du composer doit permettre de
choisir un niveau propre à chaque conversation Chat ou Architect. Ce choix ne
modifie pas les permissions déclarées pour les agents d’un blueprint AgSDL.

Les niveaux actuellement disponibles pour l’assistant sont `strict`,
`balanced` et `yolo`. YOLO ne correspond pas au futur mode automatique
d’Argentic. Chaque commande de terminal exige un accord distinct, quel que
soit le niveau ; le terminal est indépendant du workspace. Les outils de
fichiers restent soumis à leurs limites de workspace.

## Travail d’intégration restant

- Séparer la valeur par défaut des restrictions de projet dans le calcul de
  configuration effective. Aujourd’hui, le calcul combine le niveau global et
  les niveaux de projet en retenant le plus restrictif. Il faut préserver les
  restrictions et les autres politiques de projet même si la conversation
  choisit un niveau plus permissif que le défaut.
- Associer le choix à l’identité de la conversation, y compris au brouillon
  précédant sa création dans Architect. Définir son transfert et sa persistance,
  puis capturer la valeur au bon moment pour les envois, les files d’attente,
  les reprises et les changements de conversation.
- Appliquer la même politique lors de la préparation du tour et de la
  revalidation des outils et des approbations. Une modification de politique ou
  de contexte pendant une approbation doit rester détectée.
- Adapter les contrôles natifs des demandes de secrets et des appels MCP
  privés : ils consultent actuellement le niveau effectif global. Ils doivent
  pouvoir vérifier une autorité de conversation fiable, sans accepter une simple
  valeur fournie par le frontend comme preuve de permission.
- Afficher le niveau applicable et expliquer toute restriction de projet dans le
  composer, avec confirmation explicite pour YOLO. Tester Chat et Architect, les
  changements de contexte, les approbations en attente et les envois différés.
- Intégrer le mode automatique seulement après disponibilité d’un contrat
  Argentic qualifié et de son raccordement effectif dans Macro. Les propriétés
  de reviewer des harnais AgSDL ne constituent pas ce contrat pour l’assistant.
