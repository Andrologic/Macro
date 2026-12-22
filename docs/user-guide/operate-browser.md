# Navigateur d’Operate

Dans **Operate**, sélectionnez une tâche classique, ouvrez le panneau droit, puis
**Navigateur**. Si vous avez sélectionné une instance d’agent, le panneau droit
affiche son exécution et un terminal ouvert dans son dossier de travail. Revenez à la tâche pour retrouver ses onglets.
Le bouton **+** ouvre un autre onglet. Vous pouvez saisir une adresse HTTPS ou
une adresse de développement comme `localhost:5173`. Un clic sur ce type de
lien dans le terminal d’Operate conserve le terminal et ouvre la page dans la
même tâche.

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
- Sur le bureau, un changement de tâche ou la fermeture du panneau garde la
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
dans Operate avec son historique et sa saisie. Changer de tâche ou ouvrir la
conversation d’un agent d’exécution rattache également la page, même si le
panneau est replié. Fermer l’onglet lui-même décharge la page.

La fenêtre utilise sa propre taille. Les formats d’écran et le zoom du panneau
sont rétablis au retour. Pour les captures, le diagnostic, l’enregistrement
ou le partage local avec l’agent, rattachez la page et relancez l’outil voulu.

## Conserver les données de certains sites

Chaque nouvel onglet commence en **Navigation temporaire**. Pour retrouver les
données d’un site après un redémarrage, ouvrez **Profils Macro**, donnez un nom
au profil, cliquez sur **Créer un profil**, puis sélectionnez-le. Saisissez
ensuite l’adresse. Le nom du profil reste visible sous la barre d’adresse. Les
onglets qui utilisent le même profil partagent les données des sites, y compris
dans des tâches différentes. Le site peut vous demander de vous reconnecter.

Depuis une page déjà chargée, ouvrez **Options du navigateur** puis **Profils
Macro**. Le choix d’un profil ouvre un onglet vide. Cela évite de transmettre
une adresse de connexion d’un profil à un autre.

Ces profils sont propres à Macro. Ils n’importent rien de Chrome. Pour travailler
avec l’agent ou capturer une page locale, utilisez un onglet temporaire. Pour
effacer les données d’un profil, fermez ses onglets dans toutes les tâches,
puis cliquez sur la corbeille dans **Profils Macro** et confirmez. Les profils
persistants nécessitent Windows, Linux ou macOS 14 ou ultérieur.

## Montrer un défaut dans une page locale

Sur le bureau, ouvrez une page de développement de cette machine, puis
choisissez **Capturer et annoter**. Cliquez sur un élément de l’image, choisissez-le
dans la liste ou faites glisser le pointeur pour délimiter une zone. Relisez
l’extrait et ajoutez une note. Le brouillon indique l’origine du site, la taille
de la page et les coordonnées de la sélection en pixels CSS.

L’image reste dans la fenêtre de relecture, sauf si vous cochez **Joindre la
capture complète de la partie visible**. Vérifiez toute l’image, y compris les
champs de formulaire. Le rectangle indique la zone à examiner et ne découpe
pas l’image. Vous pouvez ajouter le texte seul si le PNG dépasse 2 Mo.
Macro refuse la capture en présence d’un cadre intégré ou d’un champ de
connexion ou de paiement détecté. L’envoi du brouillon reste manuel.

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

## Vérifier une correction avec l’agent

L’aperçu temporaire reste privé par défaut. Sur une page locale de test sans
données privées, choisissez **Partager avec l’agent** puis vérifiez le site.

- **Lecture seule** permet à l’agent de demander le texte et les positions
  d’éléments visibles. Ces informations peuvent être envoyées au modèle et
  conservées dans la conversation. La lecture ne joint aucune image.
- **Lecture et interaction** permet également de demander un défilement, un
  clic sur un bouton hors formulaire, une ouverture de détail ou un lien du
  même site sans paramètres. Vérifiez la cible dans le chat avant chaque
  approbation. Un bouton peut modifier des données dans l’application testée.

Envoyez ensuite un nouveau message dans la tâche, par exemple « Vérifie si
le bouton de validation est visible après ma correction ». Ce parcours utilise
le mode de construction et un modèle avec appels d’outils. Les restrictions
des outils et du projet continuent à s’appliquer.

Cliquez sur **Reprendre la main** ou utilisez directement la page pour arrêter
le partage. Une page masquée, une navigation, une actualisation, un changement
de tâche ou dix minutes écoulées mettent aussi fin à l’accès. Autorisez à
nouveau la page et envoyez un nouveau message pour poursuivre. Le partage
avec l’agent ne donne aucun droit sur l’onglet Chrome lié.

## Se connecter avec son gestionnaire de mots de passe

Saisissez l’adresse de départ du site et choisissez **Ouvrir dans Chrome**.
Vous pouvez le faire avant de charger le site dans Macro. Si Chrome ne démarre
pas, choisissez **Ouvrir dans le navigateur par défaut**. Les extensions, mots de passe,
clés d’accès et validations supplémentaires restent dans le navigateur choisi.
Macro ne reçoit aucune session de connexion. En cas de redirection ou de fenêtre
de connexion bloquée, repartez de la page d’accueil du site dans Chrome.

### Lier un onglet Chrome

Cette intégration facultative de bureau permet de transmettre un extrait après
relecture. Elle ne demande aucun droit permanent sur les sites. L’ouverture
d’une adresse dans Chrome fonctionne aussi sans extension.

1. Dans un onglet vide ou dans **Options du navigateur**, choisissez **Lier un
   onglet Chrome**, puis **Installer le connecteur**. Macro installe le composant
   de communication pour votre compte et affiche le dossier de l’extension.
2. Dans le profil Google Chrome souhaité, ouvrez `chrome://extensions`, activez
   le mode développeur et choisissez **Charger l’extension non empaquetée**.
   Sélectionnez le dossier indiqué par Macro. Si votre organisation interdit ce
   type d’installation, utilisez simplement l’ouverture externe.
3. Connectez-vous sur le site. Dans Macro, cliquez sur **Créer un code
   d’appairage**. Dans l’onglet Chrome voulu, cliquez sur l’extension
   **Macro · Operate** puis saisissez le code dans les deux minutes.
4. Vérifiez le site et la tâche destinataire affichés dans Macro, puis
   confirmez. Le nom de la tâche reste dans Macro. Seule l’origine du site
   (protocole, hôte et port) est communiquée pour cette vérification. La liaison
   ne transmet ni le chemin de la page, ni ses paramètres, ni son titre.
5. Dans l’extension, cliquez sur **Choisir un élément**, puis sur le contenu
   voulu. Échap annule. Les formulaires et les pages avec des champs de
   connexion ou de paiement détectés sont exclus. Rouvrez l’extension,
   vérifiez les 300 premiers caractères au maximum et choisissez **Partager
   avec Macro**. Abandonnez l’extrait s’il contient une information privée.
6. Dans Macro, relisez le texte, ajoutez éventuellement une note puis cliquez
   sur **Ajouter au brouillon**. L’envoi au modèle reste une action distincte.
   Les règles normales de conservation du chat s’appliquent au brouillon et au
   message. **Rompre le lien** ne retire pas un extrait déjà inséré.

**Revenir à l’onglet Chrome** remet l’onglet lié au premier plan. Une navigation
dans l’onglet Chrome, sa fermeture, le changement de tâche ou d’onglet dans
Macro, la fermeture du panneau ou une durée de 30 minutes mettent fin au lien.
Recréez un code pour changer de profil ou après une interruption.

Après un déplacement de Macro ou une mise à jour des fichiers de l’extension,
réinstallez le connecteur à l’emplacement actuel et rechargez l’extension dans
Chrome. Pour la retirer, supprimez l’extension des profils où elle a été ajoutée
et utilisez **Désinstaller le connecteur** dans les options de liaison de Macro.

## Démo web

L’intégration dans une iframe dépend de l’autorisation du site. L’historique
concerne les adresses saisies dans Macro. La navigation native, l’extension
et les commandes de Chrome nécessitent l’application de bureau.
