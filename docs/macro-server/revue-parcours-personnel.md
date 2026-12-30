# Serveur personnel — revue du parcours

**25 décembre 2026 · Desktop `faecb0d81` · usage personnel.**
Un propriétaire installe Macro Server, déploie « Contrôle du catalogue »,
répond à une question, relit le rapport et programme le prochain passage.
Cette revue propose des priorités pour le [cahier des charges](../macro-server.md).
Elle ne vaut ni validation de mise en production ni suivi des corrections.
Les [résultats de la recette du 26 décembre](recette-parcours-personnel.md)
reprennent les dix étapes après les corrections de Desktop.

**Recommandation.** Garder la recette accompagnée et différer l’ouverture
en libre-service. Sur le banc local, le serveur produit les rapports attendus.
Le propriétaire qui arrive seul doit encore trouver une distribution, deviner
où est passé son déploiement et décider d’un lancement sans rappel de ses effets.

## Ordre proposé

| Priorité | Résultat attendu | Où intervenir |
| --- | --- | --- |
| P0 · avant le premier essai autonome | Installer et associer depuis une machine vierge avec une commande officielle et un compte réel. | Distribution, installateur, Desktop et Connect déployé. |
| P0 · dès maintenant | Ouvrir le déploiement exact depuis Architect, même avec des filtres dans Operate. | Architect et Operate. Vérifier le nom transmis par l’instance. |
| P0 · dès maintenant | Comprendre les appels potentiellement payants et les actions externes avant le premier départ. | Operate et données du plan approuvé. |
| P1 · avant d’élargir l’essai | Configurer le modèle, lire le résultat en grand, résoudre une échéance manquée et récupérer un accès. | Desktop, contrat d’inventaire et gestion des appareils. |
| P2 · finition | Réduire les identifiants visibles, harmoniser le vocabulaire et améliorer les cibles au clavier et au pointeur. | Desktop. |

## Dix étapes à rejouer

### 1. Installer sur Ubuntu — P0

Le [guide](installation.md#installer) demande une adresse de distribution,
l’empreinte de signature, un relais et une durée de conservation. Le paquet
fonctionne avec une signature de recette. L’adresse et l’empreinte officielles
restent à publier. Fournir une commande prête à copier, préserver la vérification
de signature et annoncer la durée retenue. Garder les substitutions pour les
installations administrées.

**Recette.** Sur Ubuntu 24.04 ARM64 puis x86-64 vierges, une personne partant du
guide public atteint la confirmation de la machine sans compléter de paramètres.
Une mauvaise signature arrête l’installation. Le service associé revient après
redémarrage.

### 2. Se connecter et associer — P0

Avant connexion, Macro Connect présente GitHub et les appareils. Le
[terminal](../../src-tauri/crates/macro-server/src/cli/associate.rs) demande
d’ouvrir le lien. Dans Desktop, il faut passer par **Paramètres → Macro Connect
→ Associer un serveur** et le coller. Le champ masque le lien. Un relais différent
est refusé et le champ se vide. La confirmation affiche la machine et une longue
empreinte de l’offre, difficile à comparer dans le terminal.

**Recette.** Afficher le chemin dès le terminal, présenter la même empreinte
de l’offre des deux côtés et proposer une reprise après refus. Le lien expire
au bout de 15 minutes. Pour en obtenir un autre, exécuter
`sudo macro-server-setup start`. Conserver
la confirmation explicite, le refus d’un relais différent et la confidentialité
du lien. Vérifier ensuite l’association avec deux réseaux et un compte réel.

### 3. Choisir le modèle et les outils — P1

La fiche affiche les capacités du protocole avant le prochain geste utile. Les
[réglages du serveur](providers-setup.md#interface) demandent un protocole, une
destination, des identifiants de modèles et une clé. Le premier modèle peut
devenir le choix par défaut. « Actif » confirme la configuration. Un appel
réussi au modèle nécessite une preuve distincte. La
[connexion MCP](desktop-mcp.md) refuse l’enregistrement sans confirmation
de lecture seule dans le scénario testé.

**Recette.** Après association, guider vers « Configurer le modèle du serveur ».
Proposer des valeurs adaptées au fournisseur, distinguer la clé enregistrée du
dernier essai réussi et prévenir avant tout essai facturable. Un système sans
outil s’arrête là. Si un outil manque, ouvrir uniquement sa configuration.

### 4. Enregistrer et déployer dans Architect — P1

Le brouillon modifié propose « Lancer ». Dans la démo, cette voie enregistre
la version puis ouvre le lancement sur « Cet ordinateur ». Une version
[enregistrée](../../src/components/architect/ArchitectBlueprintPanel.tsx)
permet de déployer. Le [formulaire](../../src/services/architectPublicationTargets.ts)
conserve la clé `catalogue` à la place du libellé « Nom du catalogue ».
Le [plan](../../src/components/architect/ArchitectPublicationDialog.tsx) rend
la commande vérifiable et demande l’accord. Les codes comme `owner_provider`
et `capability_unavailable` rendent la décision difficile.

**Recette.** Depuis un brouillon modifié, proposer « Enregistrer et déployer ».
Afficher le nom du champ, le modèle, les accès et les effets dans la langue de
l’utilisateur. En cas d’incompatibilité, indiquer le composant à corriger. Garder
la commande exacte et son accord distinct. Confirmer crée le déploiement sans
lancer de travail ni programmer d’horaire.

### 5. Retrouver la tâche dans Operate — P0

Après « Déploiement confirmé », la seule action proposée est « Fermer ».
Dans la bibliothèque de démonstration, la ligne `catalogue · v2` est en
20ᵉ position. Les filtres locaux « Contrôle du catalogue » ou « Opérations »
[écartent les lignes serveur](../../src/services/operateServerInbox.ts).
Effacer les filtres fait revenir la ligne. Avec une exécution active, la
recherche du titre complet rend zéro ligne serveur, celle du nom du serveur
en rend deux. Le [nom d’inventaire](../../src-tauri/crates/macro-server/src/deployment/inventory.rs)
peut venir de l’identifiant du système.

**Recette.** Proposer « Voir dans Operate ». Ouvrir le bon déploiement par
son identité et afficher le nom du système, le serveur et la version. Si un
filtre le masque, proposer de revenir à la vue filtrée. Rejouer avec deux
systèmes homonymes, une liste longue et un filtre actif, sans départ implicite.

### 6. Lancer et répondre — P0

« Lancer maintenant » [envoie la demande directement](../../src/components/operate/OperateServerRow.tsx).
L’avertissement prévu [avant le premier lancement](../macro-server.md#déployer-depuis-architect)
sur les appels payants et les actions externes n’apparaît pas. La demande
humaine remonte dans la liste. Une réponse peut être envoyée et relue.
L’arrêt a sa propre confirmation. Plusieurs liens d’action mesurent 16 pixels
CSS de haut dans la démo. Vérifier la facilité de sélection au pointeur et
la visibilité du focus au clavier avant de conclure sur leur accessibilité.

**Recette.** Avant le premier départ manuel ou quotidien, récapituler le
fournisseur, les effets approuvés et la fréquence. Annuler n’émet aucune
demande. Un accord produit une seule demande. Un changement des droits
réaffiche les conséquences. En cas de réponse perdue, vérifier le reçu
avant de proposer une nouvelle tentative.

### 7. Lire le résultat — P1

Le [rapport et le fil](../../src/components/operate/OperateRunDetail.tsx)
s’ouvrent dans un groupe de 259 pixels CSS, dans une colonne de 300 pixels
sur une fenêtre de 1 280 × 800. Le centre affiche encore « Sélectionnez une
tâche ». La réponse et les deux lignes à corriger restent lisibles. Dans
cette vue, aucun relevé de consommation ni avis d’indisponibilité n’apparaît.

**Recette.** La sélection de la ligne ouvre le rapport et le fil au centre.
Afficher serveur, version, date d’exécution, résultat et consommation connue
ou indisponible. Distinguer la date de synchronisation. Après réouverture,
relire un rapport long et sa réponse, puis vérifier leur retrait après
suppression. Tester au clavier et à 200 % de zoom.

### 8. Programmer et comprendre un départ manqué — P1

Le formulaire demande une heure et affiche le fuseau. Dans la démo, le
26 décembre à 8 h à Paris correspond à 7 h UTC. Une suspension conserve
l’horaire. Après une échéance manquée, « Terminée » décrit encore le travail
précédent. Le motif sous « Dernières échéances sans lancement » demande
de réautoriser une connexion sans nommer le service.

**Recette.** Séparer dernier résultat, dernier départ manqué et prochain
départ effectif. Afficher l’horaire conservé comme inactif pendant la
suspension. Nommer la connexion lorsqu’elle est connue et ouvrir sa fiche.
Vérifier la reprise au prochain horaire sans rattrapage automatique.

### 9. Gérer une panne, une mise à jour ou un retrait — P1

Hors ligne, la dernière lecture reste datée et les commandes indisponibles.
Un lancement incertain propose de vérifier le reçu. En préparant la v3,
« Modifications · version, inputs » indique les catégories, sans les valeurs
précédentes. « Révoquer le mandat » explique le sort du travail actif, mais
le lien avec l’action « Retirer » du cahier des charges reste ambigu.

**Recette.** Conserver la vérification du reçu. Montrer les valeurs modifiées
et leurs effets avant accord, en masquant les secrets. Après une mise à jour,
vérifier le maintien de la suspension et de l’horaire. Distinguer l’arrêt
d’une exécution, la suspension, le retrait de l’autorisation et la suppression
de l’historique.

### 10. Changer d’ordinateur ou récupérer l’accès — P1

« Appareils autorisés » recense les accès accordés depuis cet ordinateur.
Le menu [Se déconnecter](../../src/components/settings/views/PilotView.tsx)
déclenche la déconnexion qui [efface la clé du poste](../../src/services/macroPilot/serverTransport.test.ts).
Sans autre appareil autorisé, la [récupération](desktop-session.md#reprendre-la-main-sans-autre-appareil)
exige un accès administrateur au serveur. Elle redémarre le service et
interrompt les travaux en cours.

**Recette.** Expliquer le risque avant la déconnexion et proposer d’autoriser
un autre appareil. Ne déduire aucun nombre global d’une liste locale.
Vérifier l’accès depuis un deuxième poste, le retrait depuis un autre poste
et la récupération du dernier accès en annonçant l’interruption.

## Ce qui dépend de Macro Connect

- **Dès maintenant dans Desktop.** Le passage vers Operate, le rappel des
  effets, la lecture centrale et l’aide après refus sont vérifiables en local.
  Le nom complet, les valeurs précédentes, la consommation et la connexion en
  cause exigent de vérifier les données disponibles dans le contrat de l’instance.
- **Distribution.** La signature officielle, la publication des paquets et
  la commande d’installation relèvent de la livraison Linux.
- **Connect.** Vérifier l’identité réelle, le routage entre deux réseaux,
  la [découverte et l’inventaire des appareils](desktop-session.md#blocages-à-lever-avec-connect-ou-le-contrat),
  les refus de droits, la révocation et les notifications vers les postes
  autorisés. Le [service local](../../services/macro-connect/README.md#avec-le-vrai-macro-server)
  permet déjà d’essayer l’association, le canal et les reçus.
- **Fournisseurs tiers.** Une autorisation OAuth réelle et un appel facturé
  exigent leurs propres essais. Le serveur personnel utilise les fournisseurs
  du propriétaire. Les invitations, les quotas et Macro AI relèvent du serveur partagé.

## Essai décisif avant le libre-service

Confier une machine Ubuntu vierge et le guide public à une personne qui ne
connaît pas le produit. Utiliser un catalogue fictif de trois lignes, avec
un doublon et un prix manquant. Prévoir un compte réel et un fournisseur
autorisé pour l’essai. Rejouer sur les deux architectures.

1. Installer et associer depuis un autre réseau. Vérifier que le serveur
   reste disponible après redémarrage.
2. Choisir le modèle et déployer la version avec un filtre déjà actif
   dans Operate. Retrouver la bonne fiche et constater qu’aucun travail
   n’a démarré.
3. Annuler un premier lancement après lecture des effets, puis confirmer une
   fois. Couper la connexion après l’envoi et vérifier qu’il existe une seule
   exécution après reconnexion.
4. Répondre à la question sur les produits sans prix. Fermer puis rouvrir
   Desktop. Retrouver la réponse, les deux corrections et le relevé de
   consommation ou son indisponibilité.
5. Programmer la tâche à 8 h, fermer Desktop et laisser le serveur travailler.
   Au retour, identifier le résultat ou le motif du blocage et le prochain
   départ. Tester séparément la récupération d’accès sur un serveur de recette.

Consigner les interventions nécessaires, les erreurs de cible et tout départ
inattendu. L’essai autonome exige que le propriétaire arrive au résultat sans
assistance, sans départ en double et sans permission implicite.

## Preuves et limites

| Vérification du 25 décembre | Résultat et portée |
| --- | --- |
| Desktop en français | Composants de l’application dans le navigateur, thème sombre, compte, serveur et réponses de démonstration. Les dates des jeux d’essai diffèrent. Les transitions entre surfaces ont été reconstituées. Aucun suivi d’utilisateur réel. |
| [Machines virtuelles Ubuntu 24.04 ARM64](../../dev/macro-server/system-test/service.sh) | 375 contrôles réussis, répartis entre service (113), rapports (75), résilience (97) et Connect (90). Paquet de recette 0.1.8 de Macro `c6249d90b` avec Argentic `25cba5eb`. Les [855 contrôles par architecture](installation.md#commandes-sous-systemd-sur-arm64-et-x86-64) sont antérieurs et ne s’ajoutent pas à ce total. |
| [Relais de recette](desktop-session.md#recette-linux-avec-ipc-natif) | Deux tests Rust et six scénarios Desktop réussis sur ARM64 avec IPC natif, stockage et trousseau isolés. Les mêmes scénarios exécutés sous Bun seul ne sont comptés qu’une fois. |
| [Connect local](desktop-session.md#essai-distinct-avec-macro-connect-local) | Association retrouvée après perte de confirmation et redémarrage du processus IPC. Deux rapports obtenus dans l’espace Rust avec des fournisseurs simulés, l’un via le modèle par défaut, l’autre via un modèle choisi explicitement. |
| Tests ciblés de l’interface et des services | 32 fichiers sur 33 passent. Une assertion de [ServerMcpSection](../../src/components/settings/views/ServerMcpSection.test.tsx) attend une ancienne formulation [française](../../src/i18n/locales/fr.json). Avec le libellé actuel, les six tests de la copie temporaire passent. Le test du dépôt reste en échec sur cette révision. |

Les contrôles locaux couvrent des parties complémentaires du parcours.
Il reste à le rejouer sans données injectées, dans la fenêtre native avec
un vrai compte, un autre réseau et un fournisseur autorisé. Vérifier aussi
les notifications, le clavier, le lecteur d’écran et le zoom. Les mesures de
la démo décrivent cette fenêtre et ce jeu de données uniquement.
