# Navigateur d’Operate

Dans **Operate**, sélectionnez une exécution, puis ouvrez le panneau droit. Le bouton **+** ouvre une page web, un terminal ou les fichiers de l’exécution,
chacun dans son onglet.
Pour une exécution, le premier onglet garde le graphe et le suivi.

Vous pouvez saisir une adresse HTTPS ou une adresse de développement comme
`localhost:5173`. Un clic sur ce type de lien dans un terminal d’Operate ouvre la
page dans un nouvel onglet du même panneau.

## Tester une page

- Utilisez les flèches pour parcourir l’historique. Dans la barre d’outils, Ctrl
  ou Cmd avec L sélectionne l’adresse, R actualise et F ouvre la recherche
  native. Les raccourcis d’une page qui a le focus dépendent de son moteur.
- **Format d’écran et zoom** règle les dimensions de prévisualisation et
  l’orientation. Cliquez sur le pourcentage pour revenir à 100 %. Ces formats
  simulent la taille disponible pour la mise en page. Le moteur, le tactile et
  la chaîne d’identification restent ceux de l’ordinateur.
- **Agrandir le navigateur** utilise l’espace de travail. **Rétablir le panneau**
  retrouve sa largeur précédente.
- Sur le bureau, un changement d’exécution ou la fermeture du panneau garde la
  page en mémoire. Un site masqué peut continuer à fonctionner en arrière-plan.
  **Décharger la page** libère cette vue et conserve son adresse. Sauvegardez
  d’abord votre saisie. Fermer l’onglet ou quitter Macro la supprime aussi.

## Détacher une page

Sur le bureau, attendez la fin du chargement, puis ouvrez **Options du
navigateur** et cliquez sur **Détacher l’onglet**. Vous pouvez déplacer la
fenêtre sur un autre écran et utiliser le terminal ou replier le panneau.
L’adresse et les commandes de navigation restent dans Operate. La barre de
titre de la fenêtre indique l’origine du site.

Dans l’onglet d’origine, **Afficher la fenêtre** la remet au premier plan.
**Rattacher au panneau** et la fermeture de la fenêtre ramènent la même page
dans Operate avec son historique et sa saisie. Changer d’exécution ou ouvrir la
conversation d’un agent d’exécution rattache également la page, même si le
panneau est replié. Fermer l’onglet lui-même décharge la page.

La fenêtre utilise sa propre taille. Les formats d’écran et le zoom du panneau
sont rétablis au retour. Pour les captures, le diagnostic ou
l’enregistrement, rattachez la page et relancez l’outil voulu.

## Conserver les données de certains sites

Chaque nouvel onglet commence en **Navigation temporaire**. Pour retrouver les
données d’un site après un redémarrage, ouvrez **Profils Macro**, donnez un nom
au profil, cliquez sur **Créer un profil**, puis sélectionnez-le. Saisissez
ensuite l’adresse. Le nom du profil reste visible sous la barre d’adresse. Les
onglets qui utilisent le même profil partagent les données des sites, y compris
dans des exécutions différentes. Le site peut vous demander de vous reconnecter.

Depuis une page déjà chargée, ouvrez **Options du navigateur** puis **Profils
Macro**. Le choix d’un profil ouvre un onglet vide. Cela évite de transmettre
une adresse de connexion d’un profil à un autre.

Ces profils sont propres à Macro. Ils n’importent rien de Chrome. Pour
capturer une page locale, utilisez un onglet temporaire. Pour
effacer les données d’un profil, fermez ses onglets dans toutes les exécutions,
puis cliquez sur la corbeille dans **Profils Macro** et confirmez. Les profils
persistants nécessitent Windows, Linux ou macOS 14 ou ultérieur.

## Montrer un défaut dans une page locale

Sur le bureau, ouvrez une page de développement de cette machine, puis
choisissez **Capturer et annoter**. Cliquez sur un élément de l’image, choisissez-le
dans la liste ou faites glisser le pointeur pour délimiter une zone. Relisez
l’extrait, ajoutez une note et choisissez **Copier l’extrait**. Le texte copié indique l’origine du site, la taille
de la page et les coordonnées de la sélection en pixels CSS.

L’image reste dans la fenêtre de relecture et n’est pas copiée. Le rectangle
indique la zone à examiner. Macro refuse la capture en présence d’un cadre
intégré ou d’un champ de connexion ou de paiement détecté.

## Diagnostiquer une page de développement

Cliquez sur **Diagnostic local** dans un onglet temporaire local, puis
reproduisez le problème. Le panneau compte les avertissements et erreurs de
console, les exceptions JavaScript, les promesses rejetées sans traitement
et les ressources en échec. Il affiche les seize événements les plus récents
depuis l’ouverture et, quand le moteur les fournit, les temps de chargement
du document et les positions dans le code.

**Copier le diagnostic** copie les mesures au format JSON. Le rapport exclut
les textes de console, les adresses, les noms de fichiers et les piles d’appels.
Le suivi s’arrête avec **Arrêter**, lors d’une navigation ou quand la page est
masquée. Il ne récupère pas les anciens messages.

## Enregistrer un problème visuel

Sur une page locale temporaire, cliquez sur **Enregistrer l’aperçu local**,
puis **Démarrer l’enregistrement**. Reproduisez le problème et cliquez sur
**Arrêter**. Vérifiez toute la séquence, y compris les saisies visibles.
**Abandonner** la supprime. **Enregistrer le PNG animé…** permet de choisir
un fichier. Ouvrez-le dans un navigateur pour lire l’animation.

Macro capture la partie visible de la page, sans son, à raison de quatre
images par seconde au maximum. L’enregistrement s’arrête au bout de 30 secondes,
si la taille de l’image change ou si la mémoire réservée est pleine. Une
navigation ou le masquage de l’onglet annule l’enregistrement en cours.
Si l’aperçu est trop grand, réduisez sa taille. Le bureau et Chrome restent
hors champ. L’animation reste en mémoire jusqu’à sa fermeture et n’est pas
envoyée à l’agent.

## Se connecter avec son gestionnaire de mots de passe

Saisissez l’adresse de départ du site et choisissez **Ouvrir dans Chrome**.
Vous pouvez le faire avant de charger le site dans Macro. Si Chrome ne démarre
pas, choisissez **Ouvrir dans le navigateur par défaut**. Les extensions, mots de passe,
clés d’accès et validations supplémentaires restent dans le navigateur choisi.
Macro ne reçoit aucune session de connexion. En cas de redirection ou de fenêtre
de connexion bloquée, repartez de la page d’accueil du site dans Chrome.

## Démo web

L’intégration dans une iframe dépend de l’autorisation du site. L’historique
concerne les adresses saisies dans Macro. La navigation native
et les commandes de Chrome nécessitent l’application de bureau.
