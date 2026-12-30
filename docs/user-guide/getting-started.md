# Premiers pas avec Macro

Cet exercice crée un blueprint dans Architect. Il extrait jusqu’à trois actions d’une note de réunion. Vous enregistrerez une première version, puis vous la testerez dans Operate.

Au premier lancement, Macro ouvre directement **Operate**. Vous pouvez passer à **Architect** ou à **Chat** depuis la barre du haut. Dans les **Paramètres**, vous pouvez connecter une IA, choisir la langue et le thème, puis régler les notifications, les autorisations des agents et le dossier des exécutions.

![Premier lancement de Macro dans Operate, avec le bouton Lancer un blueprint et les trois espaces de travail](images/premier-lancement.png)

## 1. Vérifier la connexion à l’IA

Ouvrez les **Paramètres** avec l’icône d’engrenage, puis sélectionnez **Connexions IA**.
Si un fournisseur est déjà prêt et ses modèles sont disponibles, vous pouvez
le conserver.

![Dans Connexions IA, la liste des fournisseurs de modèles et le bouton + à droite de la recherche](images/connexions-ia.png)

Dans **Fournisseurs de modèles**, si votre fournisseur propose **Ajouter une clé API**,
cliquez sur ce bouton, renseignez la clé puis cliquez sur **Enregistrer**.

Pour ajouter un fournisseur absent de la liste, suivez ces étapes.

1. Cliquez sur le bouton **+** à côté du champ de recherche.
2. Choisissez le type correspondant à votre fournisseur.
3. Renseignez son nom, l’URL demandée et sa clé API si elle est nécessaire.
4. Cliquez sur **Enregistrer** pour revenir à la liste.
5. Cliquez sur **Modifier** à côté du fournisseur, puis sur **Tester la connexion**.

Certaines connexions proposées utilisent une authentification dans le navigateur.
Dans ce cas, suivez le bouton de connexion de la fiche du fournisseur.

Le résultat attendu est une connexion utilisable et au moins un modèle disponible.
Une connexion réussie avec zéro modèle ne suffit pas pour échanger avec l’agent de conception.
Consultez **Modèles** si le catalogue nécessite un réglage.

Saisissez les clés dans les réglages du fournisseur. Elles n'ont pas leur place
dans un message à l'agent ni dans un fichier du projet.

## 2. Créer le blueprint dans Architect

Dans **Architect**, ouvrez **Blueprints**. Cliquez sur **Nouveau projet** et donnez-lui un nom, par exemple « Réunions ». Dans ce projet, choisissez **Nouveau blueprint** et nommez-le « Actions de réunion ».

Dans la conversation du nouveau blueprint, décrivez le résultat souhaité avec une consigne comme celle-ci.

> Crée un système avec un seul agent. Il reçoit une note de réunion en texte libre dans le message de départ et en extrait jusqu’à trois actions. Si personne n’est nommé pour une action, il écrit « responsable à préciser ».

Le panneau droit affiche le graphe du blueprint sélectionné. Cliquez sur l’agent pour vérifier ses instructions. Demandez une correction dans la même conversation si nécessaire.

## 3. Enregistrer et retrouver la première version

Dans la conversation du blueprint, demandez « Enregistre une version avec la note “Trois actions avec responsable”. » L’assistant fige le brouillon et affiche une carte **Version 1**. Ouvrez la version depuis la carte ou depuis le panneau de gauche et vérifiez les instructions de l’agent.

Choisissez **Retour au brouillon** pour poursuivre la conception. Les modifications suivantes touchent le brouillon. Après avoir rouvert Macro, vous pouvez retrouver la première définition sous le blueprint, à gauche. Pour essayer une autre conception dans un système distinct, ouvrez la version souhaitée puis choisissez **Adapter**.

Pour partager une version, demandez « Prépare le téléchargement de la version 1 en archive .agsdl. » Cliquez sur **Télécharger** dans la conversation et choisissez la destination.

Si deux fenêtres modifient le même brouillon, Architect affiche le numéro de la révision que vous avez ouverte et celui de la dernière révision enregistrée. Reprendre le brouillon enregistré abandonne les modifications de votre fenêtre. Réappliquer vos modifications remplace le brouillon enregistré en entier, annexes comprises.

## 4. Tester la version dans Operate

Dans **Architect**, ouvrez **Version 1** sous « Actions de réunion » et cliquez sur **Lancer**.

Si le blueprint utilise Argentic et que Macro vous demande une configuration, sélectionnez le fichier JSON de vos fournisseurs Argentic sous **Importer le fichier de configuration Argentic**. Macro relance automatiquement les vérifications. Si aucun autre problème ne bloque le lancement, le bouton **Lancer dans Operate** ou **Continuer** devient actif.

Dans **Message de départ**, collez cette note fictive.

> Léa enverra le compte rendu. Sam réservera la salle. Il reste à préparer l’ordre du jour.

Cliquez sur **Lancer dans Operate** si ce bouton est affiché. Si le bouton indique **Continuer**, cliquez dessus, vérifiez les autorisations demandées et choisissez **Autoriser et lancer** si elles vous conviennent.

**Operate** ouvre l’exécution. Suivez la conversation jusqu’à la réponse de l’agent. Vérifiez qu’elle contient au plus trois actions. Pour cette note, vous devriez retrouver les trois suivantes.

- Envoyer le compte rendu — Léa
- Réserver la salle — Sam
- Préparer l’ordre du jour — responsable à préciser

[Sommaire du guide](README.md) · [Protocole de vérification pour les agents](../agents/getting-started.md)
