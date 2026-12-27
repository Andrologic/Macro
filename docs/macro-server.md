# Macro Server — cahier des charges

**Décisions produit des 22 et 23 décembre 2026.** Chacun peut installer
Macro Server sur l’une de ses machines pour son usage personnel. Seuls les
serveurs explicitement autorisés par l’exploitant de Macro peuvent accueillir
des invités. Chaque utilisateur exécute et suit ses propres tâches sans voir
celles des autres. Cette cible remplace la proposition du 23 novembre et précise la
[section 3.10 du cahier des charges général](agentic-systems.md#310-serveur-macro).

Le [service personnel](macro-server/connect.md) et le [client Desktop](macro-server/desktop-session.md)
sont en recette avec un relais local. Le [plan de réalisation](macro-server-implementation-plan.md)
distingue les parcours vérifiés des intégrations qui dépendent encore de
Macro Connect et, pour les invités, de Macro AI.
La [recette du parcours personnel](macro-server/recette-parcours-personnel.md)
précise ce qu’un propriétaire peut déjà essayer et les contrôles à mener
avant une ouverture en libre-service.

[Accéder au serveur](#accéder-au-serveur) · [Capacités des agents](#capacités-des-agents) ·
[Connecter un service](#connecter-un-service-depuis-macro-desktop) · [Limites de la bêta](#limites-et-coûts) ·
[Déployer](#le-déploiement) · [Exécuter en autonomie](#travailler-sans-application-ouverte) ·
[Gérer les données et les coûts](#données-accès-et-consommation) ·
[Architecture](#architecture-commune) · [Hébergement](#préparer-lhébergement-par-macro) ·
[Recette](#ordre-de-réalisation-et-critères-de-recette) · [Plan de réalisation](macro-server-implementation-plan.md)

## Première version

> Depuis Macro Desktop, je connecte mon catalogue à mon espace sur le serveur.
> Je déploie « Contrôle du catalogue » depuis Architect. Dans Operate, je lance
> un premier contrôle, puis je programme un passage quotidien à 8 h. J’éteins
> mon ordinateur. Le lendemain, je retrouve le rapport du jour ou l’explication
> de ce qui a empêché sa production.

Ce parcours doit fonctionner dans deux situations dès la première livraison.

- **Serveur personnel.** J’installe Macro Server sur une machine qui reste
  allumée. J’y configure mes fournisseurs d’IA et j’y accède depuis mes
  appareils avec mon compte Macro Connect.
- **Serveur sur invitation.** J’accepte l’invitation dans Macro Connect.
  Mes systèmes utilisent **Macro AI** sans clé de fournisseur d’IA à fournir.
  Je connecte moi-même les services dont ils ont besoin.
  Les autres utilisateurs ne voient ni mes tâches ni mes résultats.

Dans les deux cas, je complète les éventuelles entrées obligatoires et confirme
le déploiement. Je peux lancer le système à la demande. Pour un passage
quotidien, le seul réglage est **l’heure**. Les lancements locaux restent manuels.

| Livraison | Périmètre |
| --- | --- |
| 1. Serveur personnel ou sur invitation | Une configuration Linux avec Argentic, un espace privé par compte, déploiement depuis Architect, lancement manuel ou quotidien et suivi dans Operate. |
| 2. Automatisation | Selon les usages, plusieurs installations d’une version, horaires avancés, événements, mémoire entre exécutions, échanges entre systèmes, conversations durables et accès mobile. |
| 3. Hébergement par Macro | Création d’instances à la demande, maintenance, sauvegardes, facturation et migration dans les deux sens. |

## Accéder au serveur

### Installer et administrer le serveur

1. Sur la machine Linux, le propriétaire exécute **une seule commande**.
   Elle installe le service, le démarre, active son démarrage automatique
   à chaque redémarrage de la machine et affiche un lien d’association.
2. Sur son ordinateur, il ouvre le lien dans Macro Desktop et confirme
   l’identité de la machine dans Macro Connect.
3. Depuis Macro Desktop, il consulte l’état du service, configure ses
   fournisseurs et choisit son modèle par défaut. Les usages courants ne
   nécessitent plus de session sur la machine Linux.

Une installation personnelle reste privée. Seul le compte du propriétaire
peut y déployer des systèmes. Elle ne propose aucune commande d’invitation.

### Inviter une personne

L’exploitant de Macro autorise d’abord le serveur à accueillir des invités
et à utiliser Macro AI pour leurs tâches. Cette autorisation porte sur la
machine. Elle ne donne accès à aucun espace. L’administrateur du serveur
choisit ensuite les comptes invités depuis Macro Desktop. Il peut le faire
sans configurer de fournisseur pour son usage personnel.

1. Dans la fiche du serveur, l’administrateur choisit **Autoriser un compte**
   et indique l’identifiant Macro Connect communiqué par la personne. Il
   peut consulter les invitations, les annuler ou retirer un accès.
2. Seul le compte désigné reçoit l’invitation dans Macro Connect. Avant
   d’accepter, la personne voit qui administre la machine, quelles données
   sont transmises à Macro AI et ce que le service conserve.
3. À l’acceptation, le serveur crée un espace privé pour ce compte. Macro
   Connect affiche le serveur, son état et ses éventuels blocages. La personne
   peut déployer sa première version sans installer le service chez elle.

L’administrateur garde son propre espace. La gestion des accès affiche les
comptes autorisés et leur état. Elle ne donne aucun droit de consulter les
tâches des invités, d’y répondre ou de les approuver. Les invités ne peuvent
ni consulter cette liste ni inviter d’autres personnes. Il n’y a ni inscription
publique ni réglage de rôles.

La confidentialité entre utilisateurs s’applique aussi à leurs agents et à
leurs outils. Une personne disposant des droits d’administration du système
d’exploitation peut toutefois accéder aux données sur la machine. Macro en
informe les invités avant leur accord.

### Fournisseurs d’IA

**Dans son espace personnel**, le propriétaire configure sur le serveur un
ou plusieurs fournisseurs compatibles avec le [harnais Argentic](agsdl-030.md#harnais-argentic).
Il peut utiliser des modèles locaux ou des API distantes. Ses choix et ses
accès restent propres à son espace, y compris sur une machine autorisée à
accueillir des invités. Macro AI n’est pas requis pour son usage personnel.

**Dans les espaces invités**, Macro AI est le seul fournisseur d’IA, y compris
pour les revues automatisées. Le serveur gère l’accès et le modèle par défaut.
L’invité n’a aucun fournisseur à configurer. Les clés et abonnements personnels
du propriétaire restent réservés à ses propres tâches.

Si la version laisse le choix du modèle à l’hôte, le serveur utilise le modèle
par défaut de l’espace. Si elle impose un modèle incompatible, Architect indique
quel agent adapter avant de déployer. En cas de panne, Operate signale le
blocage. Le serveur ne change jamais automatiquement de fournisseur.

### Capacités des agents

| Capacité en première version | Serveur personnel | Serveur sur invitation |
| --- | --- | --- |
| Utiliser des modèles d’IA | Fournisseurs configurés par le propriétaire | Macro AI pour les invités |
| Appeler des serveurs MCP distants | Oui, avec les accès de l’utilisateur | Oui, avec les accès de l’utilisateur |
| Lire et écrire des fichiers de travail | Dans le dossier privé de l’exécution | Dans le dossier privé de l’exécution |
| Exécuter des scripts personnalisés | Avec autorisation explicite du propriétaire | Différé |
| Accéder au réseau local de la machine | Avec autorisation explicite pour la destination | Interdit |
| Automatiser un navigateur | Différé | Différé |

Le serveur vérifie ces règles avant le déploiement et lors de chaque appel,
y compris pour les outils et les systèmes imbriqués. Un script fourni avec
un serveur MCP local relève de la règle sur les scripts personnalisés.
Architect indique la capacité manquante et le composant concerné avant
toute activation. Le traitement de fichiers dans le dossier privé reste
indépendant du transfert de fichiers vers le poste de l’utilisateur.

### Connecter un service depuis Macro Desktop

1. L’utilisateur choisit son espace et le service distant à connecter.
   Macro Desktop affiche la destination et les droits demandés. Un
   déploiement qui manque d’une connexion propose ce même parcours.
2. L’utilisateur autorise son compte auprès du service ou fournit le secret
   requis dans une saisie privée. Macro enregistre la connexion dans le
   coffre de son espace. L’administrateur n’a rien à saisir pour lui.
3. Avant de déployer, l’utilisateur confirme les connexions que le système
   pourra utiliser. Les exécutions autorisées y ont accès une fois le poste
   éteint. Une connexion à un service métier ne change pas le fournisseur d’IA.
4. Depuis Macro Desktop, l’utilisateur peut renouveler ou révoquer sa
   connexion. Si elle expire ou est révoquée, le serveur interdit les appels
   concernés et bloque les départs qui en dépendent. Operate indique quel
   service reconnecter. Les autres espaces restent indépendants.

## Le déploiement

| Objet | Identité et durée de vie |
| --- | --- |
| Système | Architect conserve le brouillon, les versions et leur provenance dans la bibliothèque d’origine. |
| Version | Une archive AgSDL et ses réglages Macro forment une copie immuable et numérotée. |
| Déploiement | L’espace privé conserve une installation d’une version avec sa configuration et son historique. Son identité reste stable lors des mises à jour. |
| Exécution | Une demande admise crée un travail identifié avec sa version, sa configuration effective, ses entrées, ses fils de discussion, ses résultats et son dossier. |

**Lancer** crée une exécution ponctuelle. **Déployer** installe une version pour
des usages répétés. En local, le lancement reste possible sans compte Connect et sans déploiement préalable.

La première livraison prévoit un serveur de déploiement par utilisateur.
Si un serveur est déjà associé, Macro le signale avant l’acceptation d’une
invitation. Il ne remplace jamais la cible et ne déplace aucune tâche
automatiquement.

Chaque espace peut accueillir plusieurs systèmes, chacun avec une seule
installation et une version active. Deux utilisateurs peuvent déployer la
même version et la programmer à la même heure indépendamment. Chaque exécution
indique son déploiement, sa révision, son déclencheur et sa version.

### Déployer depuis Architect

1. Sur une version enregistrée, choisir **Déployer**. Sur un brouillon modifié,
   **Enregistrer et déployer** ouvre la revue de la version qui vient d’être
   enregistrée. Macro reprend le nom du système et l’espace associé au compte.
   Il demande uniquement les entrées obligatoires manquantes. La version garde
   ses instructions et ses modèles déclarés.
2. Le serveur vérifie la version, les capacités et les accès. Il bloque le
   déploiement si un modèle ou un outil est incompatible, si une connexion
   manque ou reste ambiguë, ou si le système dépend du portable. Macro indique
   comment résoudre le problème. Il ne change jamais de modèle ou de compte
   sans accord.
3. Vérifier le serveur, la version, le fournisseur et le modèle retenus,
   les entrées, les connexions et les permissions, puis confirmer.
   Le déploiement est disponible **à la demande**.
   Cette confirmation ne lance aucun travail et ne crée aucun horaire.
4. Choisir **Voir dans Operate** pour ouvrir le déploiement confirmé par le
   serveur, même si les filtres de la liste le masquent. Le retour à la liste
   conserve la recherche et la sélection précédentes. Seuls les appareils
   autorisés à lire ce déploiement peuvent l’ouvrir.

Le premier lancement manuel peut servir d’essai. Il exécute réellement le
système. Operate signale les éventuels appels payants et les actions externes
autorisées avant le lancement. Un environnement d’essai distinct est hors périmètre.

### Piloter depuis Operate

Les tâches, rapports et demandes humaines rejoignent la liste existante avec
le nom du serveur. Une ligne par déploiement indique la version active, le
dernier résultat et le prochain départ éventuel.

> **Contrôle du catalogue · v3**
> Serveur personnel · Dernier rapport disponible · Demain à 8 h (Europe/Paris)

Les lancements manuels et quotidiens réutilisent les entrées confirmées
dans Architect. Chaque nouveau lancement manuel et chaque création d’horaire
demandent de confirmer la cible, la fréquence et les effets possibles.
L’accord pour un horaire vaut pour les passages suivants. Vérifier un reçu
après une coupure ne soumet pas un nouveau lancement.

- **Lancer maintenant** crée une exécution sans déplacer l’échéance suivante.
- **Planifier chaque jour** permet de saisir une heure. Operate affiche le
  fuseau du poste et le prochain départ. Enregistrer l’heure autorise les passages
  quotidiens avec les permissions déjà approuvées. **Effacer l’horaire** ramène
  le système au lancement à la demande.
- **Suspendre le déploiement** bloque les nouveaux départs, même manuels.
  **Réactiver le déploiement** vérifie les accès et reprend au prochain horaire
  prévu, sans rattraper les départs manqués. Les travaux déjà admis suivent
  leur cours.
- **Retirer l’autorisation d’exécution** révoque le mandat. Le serveur bloque
  les nouveaux départs dès réception. Avant la confirmation, Operate précise
  que le travail en cours continuera et affiche son nom s’il est disponible.
  Le déploiement et son historique restent consultables.

La fiche distingue le dernier résultat et la dernière échéance manquée.
Un horaire suspendu reste visible comme tel. Une échéance passée ou dont le
départ reste à vérifier ne doit pas être annoncée comme un prochain départ.

Une question ou une approbation ouvre le fil concerné au centre d’Operate.
Le rapport y précise la version exécutée et l’heure de début quand elles
sont disponibles. L’heure de dernière synchronisation est indiquée séparément.
L’utilisateur peut répondre ou arrêter une exécution. Une machine injoignable
garde son dernier état daté. Operate attend sa confirmation avant d’annoncer
le succès d’une commande.

### Mettre à jour un déploiement

Si le système est déjà déployé, Architect propose **Mettre à jour** et présente
les changements de version, d’entrées et de droits. Une nouvelle sauvegarde
dans Architect ne change rien au serveur tant que l’utilisateur n’a pas confirmé.

La cible vérifie la nouvelle version avant de remplacer la révision active en
une seule opération. Un échec laisse la précédente en service. Les exécutions
déjà admises conservent leur version. La mise à jour conserve l’horaire et
respecte une éventuelle suspension. Revenir à une version compatible utilise
le même parcours et n’annule aucun effet déjà produit chez un tiers.

## Travailler sans application ouverte

### Une règle pour les lancements quotidiens

Le serveur conserve dans SQLite l’heure, le fuseau IANA du poste au moment
de la programmation, les entrées et l’identité du déploiement. Un voyage de
l’utilisateur ou un serveur réglé en UTC ne déplace pas l’heure convenue.
Lors du changement d’heure, si l’heure prévue n’existe pas, le travail démarre
au premier instant valide qui suit. Si elle se présente deux fois, seule la
première occurrence compte.

Chaque échéance est identifiée par la programmation et son instant UTC.
Le serveur conserve la version et la configuration en vigueur au départ.

- **Le poste de l’utilisateur est éteint.** Le serveur lance le travail normalement.
- **Le serveur était arrêté à l’heure prévue.** L’échéance est signalée comme
  manquée. Il n’y a aucun lancement tardif automatique. « Lancer maintenant »
  reste disponible si l’utilisateur souhaite rattraper le travail.
- **Une exécution du déploiement est encore active**, y compris en attente
  d’une décision. Le serveur ignore l’échéance et en indique la raison.
  Un lancement manuel renvoie vers l’exécution active.
- **Un autre système du même invité occupe déjà son unique exécution.**
  Le serveur ignore l’échéance ou refuse le lancement manuel. Operate indique
  quel travail est en cours. Aucun départ tardif n’est ajouté.

Une demande déjà admise dont la réponse s’est perdue conserve son identité.
Chaque échéance laisse un résultat consultable ou un motif d’échec, de blocage
ou d’interruption. Si la source attendue est indisponible, le rapport le signale
et précise la date des données effectivement utilisées.

### Une règle pour les coupures de Connect

En activant le déploiement, l’utilisateur autorise le serveur à effectuer
les départs convenus dans son espace avec les permissions acceptées. Cette
autorisation durable, appelée **mandat**, reste valide lorsque les applications
sont fermées.
Dissocier un appareil bloque ses commandes. Révoquer le mandat suspend les
nouveaux départs du déploiement.

Pendant une panne du relais, les lancements autorisés continuent tant que
le mandat est valide, au maximum **24 heures après la dernière validation
des droits par Connect**. Une coupure ou un redémarrage ne prolonge pas
ce délai. À expiration, les nouveaux départs sont suspendus.
La même règle s’applique à tous les déploiements, sans mode hors ligne à choisir.
L’administrateur peut retirer un accès ou arrêter le service localement. Toute nouvelle
commande distante requiert une autorisation valide. Une révocation à distance
reste indiquée comme en attente jusqu’à confirmation de la cible. À la reconnexion,
le serveur vérifie les révocations avant de renouveler le mandat.

### Retirer un accès

Quand le serveur reçoit le retrait d’un compte, il interdit
immédiatement les nouvelles commandes et les départs de cet espace, même
programmés. Il invalide les mandats, interrompt les transferts et engage
l’arrêt des travaux en cours. Il désactive les connexions de l’espace et
son accès à Macro AI. Les effets externes déjà produits subsistent. Les
autres espaces continuent de fonctionner.

Les données de l’espace retiré restent inaccessibles jusqu’à leur purge selon
la durée de conservation annoncée. Une nouvelle invitation ouvre un espace
vide. Un redémarrage ou une restauration ne rétablit aucun accès retiré.

### Questions et approbations

Le serveur enregistre chaque demande avec son identifiant, sa révision et son
échéance éventuelle. Il conserve les réponses et le motif d’une expiration.
Une attente peut bloquer une partie du travail, selon le système. Les délais
d’approbation continuent de courir pendant une pause ou une déconnexion.

Deux appareils autorisés du même compte peuvent ouvrir la même demande. La
première réponse valide est retenue. L’autre appareil reçoit l’état à jour.
Renvoyer la même réponse après une coupure permet de retrouver son reçu.
La demande résolue disparaît des listes « À traiter » de ce compte.

À l’étape 1, seules les applications desktop autorisées de l’utilisateur
reçoivent les notifications et les liens vers ses fils. Sans client connecté,
le journal et la synchronisation au retour assurent la continuité. Les
notifications hors application et les décisions depuis Macro Pilot relèvent
de l’étape 2.

## Données, accès et consommation

### Données d’un espace privé

| Objet | Contenu et règle |
| --- | --- |
| Version | Archive, réglages et provenance vérifiés. Les ressources sont en lecture seule. La cible protège la copie tant qu’un usage local la référence. |
| Déploiement | Configuration, déclenchements, références aux connexions, mandat, limites et historique des changements. À l’étape 2, mémoire et données métier explicitement conservées entre exécutions. |
| Exécution | Entrées effectives, dossier privé, fils, journal, résultats et mesures de consommation. La politique de conservation s’applique après la fin des travaux. |

À l’étape 2, un système de veille pourra conserver les identifiants des articles
déjà traités. L’utilisateur pourra consulter, limiter et effacer cette mémoire.
Les droits de lecture et d’écriture sont explicites. Un autre déploiement,
même issu de la même version, doit obtenir une autorisation de partage.
L’historique des fils ne devient pas automatiquement la mémoire des agents.

La machine crée un dossier privé par exécution, distinct de la copie de la
version. Aucun dossier personnel du poste d’origine n’est monté. Les permissions
du système peuvent réduire les accès accordés par la machine. Le confinement
des sous-processus protège la base, le coffre, les clés Connect, les autres
exécutions et le reste de l’hôte. Seuls les profils vérifiés peuvent démarrer.

Les rapports se lisent dans Operate. L’exploration du dossier distant et le
transfert de fichiers de travail sont différés. La purge préserve les travaux actifs,
les versions référencées et les reçus utiles à la reprise. La suppression d’une
exécution terminée libère son dossier.

### Connexions et permissions

Chaque espace dispose d’un coffre utilisable au démarrage sans session
graphique. Séparer l’identité Connect, les accès au modèle et les secrets
MCP. Chaque utilisateur gère les connexions de son seul espace. Un invité
n’hérite d’aucun accès aux sources de données de l’administrateur ou d’un
autre invité. Macro Desktop affiche l’état d’une connexion sans restituer
la valeur du secret.

Dès la première livraison, toute transmission d’un secret depuis Macro
Desktop emprunte un canal chiffré de bout en bout vers l’instance confirmée.
Vérifier le compte, l’espace, la destination et le droit de modifier la
connexion. Le relais ne reçoit aucune valeur en clair. Cette opération
dispose de son propre reçu et reste distincte du transfert de la version.
Une reconnexion ne doit ni écraser un renouvellement plus récent ni
réactiver un accès révoqué.

Pour les invités, le serveur dispose de son propre accès à Macro AI, distinct
des sessions Macro Connect et des accès des applications desktop. Seul
l’adaptateur autorisé l’utilise. Chaque appel transmet le contexte de la
seule exécution concernée. Les agents et outils des invités ne reçoivent
aucun jeton de fournisseur.

Les journaux communs de Macro Server excluent le contenu des requêtes et
des réponses. La notice d’invitation précise séparément les règles de
journalisation et de conservation de Macro AI. Aucun historique, fichier
ou outil privé ne doit être accessible à un autre compte via ce service.

Les droits d’utilisation des connexions sont propres au déploiement. Ils
tiennent compte de son origine approuvée, de la destination MCP et du nom du
secret. Un identifiant de système importé ne suffit jamais à obtenir un accès.
La rotation conserve les références valides. Seul l’adaptateur ou le processus
autorisé reçoit la valeur nécessaire. SQLite conserve les références et leurs
générations. Exclure les valeurs des archives, journaux, événements, arguments
de commande, diagnostics et reçus.

### Limites et coûts

Pendant la **bêta sur invitation**, les limites suivantes sont communes à
tous les invités et comptabilisées séparément pour chacun. Elles ne
s’appliquent pas aux serveurs personnels. Aucun réglage de quota n’apparaît
dans les formulaires de déploiement.

| Limite par invité | Règle |
| --- | --- |
| 5 systèmes déployés | Un système suspendu reste déployé. Une mise à jour conserve sa place. Retirer un déploiement libère une place. |
| 1 exécution simultanée | Tous les systèmes de l’invité partagent cette limite. Une exécution en pause ou en attente d’une décision reste en cours. |
| 30 minutes de travail actif par exécution | Le décompte s’arrête pendant les pauses et lorsque tout le travail attend une réponse humaine. Il reprend au temps déjà consommé. À la limite, le serveur arrête l’exécution. |
| 30 jours de conservation des résultats | Le délai commence à la fin de l’exécution. La purge respecte les références et reçus nécessaires à la reprise. Cette durée concerne les résultats sur Macro Server. |
| Plafond quotidien de consommation Macro AI | La valeur reste à calibrer avant l’ouverture de la bêta. Les appels de tous les systèmes de l’invité, revues comprises, sont cumulés. Une fois le plafond atteint, tout nouvel appel est bloqué jusqu’au renouvellement quotidien. |

Le serveur vérifie les limites au déploiement, au départ et pendant le
travail. Les compteurs survivent au redémarrage. Des limites globales de
calcul et de stockage protègent la machine dans les deux usages.

Operate indique la cause d’un arrêt ou d’un départ refusé et les mesures de
consommation disponibles. Un relevé manquant reste signalé comme tel.
Les budgets en monnaie, les seuils d’alerte et les tableaux de coûts sont différés.

## Architecture commune

| Composant | Responsabilité |
| --- | --- |
| Macro Desktop | Administrer le serveur et gérer ses connexions dans les paramètres. Préparer et confirmer les déploiements dans Architect. Piloter les exécutions et répondre aux agents dans Operate. |
| Macro Connect | Vérifier les comptes et l’autorisation du serveur à inviter. Acheminer les invitations et associer chaque instance à son compte. Relayer les commandes, reçus et événements autorisés. |
| Macro Server | Gérer les accès à la machine. Exécuter chaque espace séparément avec ses versions, déploiements, données, autorisations et programmations. |
| Macro AI | Traiter les appels aux modèles des espaces invités. Les accès et la consommation restent isolés par espace. |
| Argentic | Vérifier les sources AgSDL, exécuter les systèmes, gérer les agents, les appels d’outils, les décisions et les mécanismes de reprise admissibles. |

Le service Rust `macro-server` embarque le moteur Argentic et partage avec le
desktop les services Rust de lancement et de réponse aux agents. Le serveur
gère les départs programmés. Les adaptateurs Tauri et Connect fournissent le contexte d’autorisation
et distribuent les événements. Le service fonctionne sans Tauri, WebView,
interface graphique ni bibliothèque Architect ouverte.

### Installer et exploiter le service

La première version cible Ubuntu 24.04 LTS sur x86-64 et ARM64. Les deux
exécutables, Desktop et Server, partagent leur moteur Rust dans le dépôt Macro.
Le serveur se distribue sous forme de binaire autonome.

La commande d’installation vérifie le paquet Linux, installe et active
l’unité `systemd` instanciable, puis fournit le lien d’association. Au
redémarrage, le service retrouve ses espaces, leurs coffres et leurs
programmations avant toute connexion graphique. Borner les redémarrages
et arrêter proprement les sous-processus.

Macro Desktop assure l’administration courante. Une commande locale permet
de diagnostiquer et d’arrêter le service ou de suspendre les accès en cas
de panne de Connect. Le diagnostic vérifie SQLite, le coffre, l’association,
les modèles et le confinement sans afficher de secrets.

Le pilotage distant passe exclusivement par une connexion sortante vers le
relais Connect, sans port entrant à ouvrir. Les contenus privés, y compris
les archives, fils et résultats, sont chiffrés de bout en bout entre les
appareils autorisés et l’instance confirmée. L’administration
locale utilise au besoin un socket Unix protégé. Les routes HTTP de l’ancien
[prototype sans interface](../HEADLESS.md) restent hors du service.
Le pilotage distant prévu dépend du compte et du
[relais Connect](macro-pilot/open-decisions.md#frontière-publique-et-privée).

### Isoler les utilisateurs sur une même machine

Le [transport Connect](macro-pilot/native-transport.md#instance-desktop-et-association-explicite)
rattache une instance à un seul compte. Le [contrat de contenu](macro-pilot/content-contract-v2.md#scope-and-access)
permet de parcourir les projets de cette instance. La première livraison garde
cette frontière. **Un espace privé correspond à une instance Connect.** Un
serveur personnel en crée une. L’acceptation d’une invitation en crée une
autre, rattachée au compte de l’invité.

- **Exécution.** Sur la machine partagée, lancer le même binaire dans un
  processus distinct par espace, sous une identité système sans privilèges
  qui lui est propre. Chaque espace possède sa racine privée, sa base SQLite,
  son coffre, ses clés Connect, son planificateur et ses journaux. Un verrou
  interdit de démarrer deux fois le service sur le même espace. Les agents
  et outils ne peuvent accéder ni aux autres espaces ni à l’administration
  de l’hôte, y compris via le réseau local. Refuser tout outil dont le
  confinement n’est pas garanti.
- **Visibilité.** Le relais et le serveur contrôlent le compte et l’instance
  avant toute lecture, commande ou notification. Limiter les listes, recherches,
  compteurs, événements, reçus et caches à cet espace. Une référence extérieure
  ne révèle même pas si la tâche existe. Changer de compte vide les vues et
  les données temporaires du précédent.
- **Exploitation.** Conserver les sauvegardes par espace. Vérifier l’autorisation
  en vigueur avant toute remise en service. Les diagnostics communs portent
  sur la santé du serveur et excluent les titres, entrées et résultats des tâches.

### Associer et autoriser

L’exploitant de Macro lie l’autorisation d’inviter à l’identité vérifiée du
serveur. Macro Connect et le serveur la contrôlent à l’émission et à
l’acceptation d’une invitation. L’accès de service à Macro AI pour les
invités dépend aussi de cette autorisation. Ni une installation Linux ni
la seule association du propriétaire ne la confèrent. En cas de retrait
connu, bloquer les invitations, les nouveaux départs des invités et leurs
appels à Macro AI sans affecter l’espace personnel du propriétaire.

L’invitation, nominative et à usage unique, expire et peut être annulée.
Le relais vérifie le compte authentifié à l’acceptation. Le serveur vérifie
que l’administrateur autorise toujours ce compte. Un nom affiché, un lien transmis
ou un compte recréé ne donnent aucun accès. Une même acceptation répétée
après une coupure retrouve la même instance.

Prévoir dans Connect une autorisation de service limitée à l’instance créée.
Elle permet au serveur de publier ses résultats sans recevoir la session
personnelle de l’invité ni pouvoir piloter ses autres appareils. La confirmation
lie l’identité de l’instance à sa clé. Utiliser TLS vers le relais. Limiter les
données conservées par le relais aux besoins d’association, de routage et de
reçu. L’historique de travail reste sur la machine d’exécution.

Négocier les capacités dans le [contrat Connect](macro-pilot/content-contract-v2.md).
Une capacité annoncée permet d’afficher une action. À chaque lecture ou effet,
la cible vérifie l’acteur, l’instance, la génération des droits et, pour une
modification, la révision attendue de la ressource.

Chaque utilisateur pilote ses systèmes depuis ses appareils associés.
Le serveur vérifie le droit correspondant à chaque opération sur la ressource
visée. Une lecture ne permet pas de lancer, une réponse ne vaut pas approbation
et l’activation exige un accord sur le plan effectif. Gérer les invitations
ne donne aucun droit de lire ou de modifier les connexions des invités.

Permettre à l’utilisateur de révoquer ses propres appareils. Dès
qu’une révocation est connue, interrompre les transferts concernés, invalider
les actions de la session et retirer les données protégées de ses vues.
Réautoriser également la consultation des reçus.

### Publier une version et admettre un départ

1. **Transférer la version.** Le desktop transmet l’origine approuvée, la fiche
   de version, l’archive `.agsdl` standard et le fichier `macro-settings.json`.
   La configuration du déploiement et les entrées d’une demande voyagent séparément.
   Le contrat de transfert des versions doit permettre de publier une copie
   sans céder la bibliothèque source.
2. **Vérifier et conserver.** La cible reçoit les octets dans un espace temporaire
   privé et borné. Elle contrôle tailles et empreintes SHA-256, ouvre l’archive
   avec `open_archive_bytes`, vérifie l’inventaire avec Argentic et valide les
   réglages. L’empreinte des octets et le `source_sha256()` de compilation restent
   distincts. Seule la paire complète et vérifiée peut être publiée. Nettoyer
   les réceptions abandonnées après expiration et contrôle des références.
3. **Calculer le plan.** Résoudre les fournisseurs et modèles autorisés dans
   l’espace, les programmes, outils, destinations, permissions et références
   au coffre. Inclure les agents accessibles, les revues et les appels directs,
   y compris dans les compositions. Appliquer la même validation aux demandes
   manuelles et aux échéances pour les
   [entrées déclarées](agentic-systems.md#311-champs-précis-au-lancement).
4. **Recueillir l’accord.** Lier la décision au compte, à l’instance, au
   déploiement, à l’origine, à la préparation et à l’empreinte du plan. Redemander
   l’accord si le fournisseur destinataire change, si les permissions s’étendent,
   si un script ou une destination MCP change de manière significative ou si la
   politique de la cible l’invalide.
5. **Admettre le travail.** Au départ, revérifier l’accès à l’espace, les droits
   ou le mandat, les prérequis, les limites et l’accord. Créer le dossier,
   retenir la copie privée avec `retain` et la lier au contexte de confiance
   avec `bind_scope`.
   Enregistrer ensemble dans SQLite l’identité d’exécution, la version, la
   révision de configuration sans secrets, l’éventuelle échéance et le reçu.
   Le moteur prend en charge cette exécution identifiée.

Pour éviter qu’une machine disparue bloque la bibliothèque, le transfert
s’appuie sur une copie locale temporaire vérifiée. La version d’origine est
réservée le temps de préparer cette copie. Les usages locaux continuent de
la protéger. Les copies temporaires inutilisées expirent automatiquement.
La cible protège sa propre copie dès la publication. Une perte de reçu demande
de vérifier l’état de l’opération avant toute relance. Ni l’expiration ni une
suppression dans Architect ne retirent un déploiement distant.

### Reconnexion, panne et restauration

- **Commande répétée.** Affecter à chaque opération un identifiant stable lié à
  l’acteur et à la cible, avec une empreinte des paramètres hors secrets. Après
  reconnexion, une tentative identique retrouve son reçu ou son état en cours.
  Le même identifiant avec d’autres paramètres est refusé.
- **Vue distante.** Identifier chaque ressource par l’origine du relais, le compte,
  l’instance et son identifiant sur cette instance. Lire les résumés puis les
  détails à la demande avec des tailles bornées. Reprendre le flux d’événements
  par curseur. Une rupture déclenche une resynchronisation des éléments concernés.
- **Redémarrage.** Rapprocher réservations, reçus et état du moteur avant tout
  nouveau départ. Reprendre les programmations. Pour les travaux en cours,
  appliquer les seules reprises prises en charge par Argentic et l’hôte.
  Signaler les interruptions dans Operate. Un effet externe incertain reste
  à vérifier avant toute répétition.
- **Maintenance.** Journaliser acteur, cible, opération, décision, heure et
  identifiants. Borner et renouveler les journaux. Vérifier la signature du
  paquet, suspendre les nouveaux départs, laisser finir ou arrêter explicitement
  les travaux, sauvegarder SQLite et les artefacts associés, puis appliquer les
  migrations. Prévoir un retour à une sauvegarde compatible.
- **Restauration.** Restaurer les versions, configurations, dossiers et historiques
  de manière cohérente. Traiter le coffre et l’identité Connect séparément.
  Sur une machine de remplacement, réassocier l’instance, réautoriser les accès
  et vérifier que l’ancien serveur ne déclenchera plus le même travail avant
  de réactiver les programmations.

## Préparer l’hébergement par Macro

Dès l’étape 1, chaque serveur autorisé par l’exploitant de Macro peut
héberger les comptes invités par son administrateur. L’ouverture au public, la création de
serveurs en libre-service et la facturation sont différées. Conserver le même
binaire, le même protocole et les mêmes parcours Architect et Operate. Les archives
et les configurations réutilisables doivent pouvoir changer de machine sans
embarquer les chemins locaux ou les identifiants de la machine d’origine.

À l’étape 3, Macro prend en charge la création d’une instance isolée par client,
son stockage persistant, son coffre, sa maintenance, ses sauvegardes, ses quotas
et sa facturation. Définir et tracer les accès des opérateurs et leur révocation.
L’utilisateur garde la maîtrise des déploiements, des permissions et des données.

Une migration dans les deux sens doit suspendre les départs à la source, régler
le sort des travaux actifs, transférer les versions et les données choisies,
puis vérifier la compatibilité et réautoriser les connexions à destination.
L’utilisateur confirme le changement de machine. Une seule cible peut ensuite
traiter les déclenchements. En cas d’échec, indiquer où reprendre et conserver
une possibilité de retour sans double lancement.

## Ordre de réalisation et critères de recette

| Lot de la première livraison | Preuve attendue |
| --- | --- |
| 0. Fondations | Exécuter un système AgSDL sans Tauri dans un espace privé Linux et vérifier que le même scénario fonctionne toujours dans Desktop. |
| 1. Serveur personnel | Installer Macro Server en une commande sur Linux. Ouvrir le lien d’association, puis configurer deux fournisseurs dans Macro Desktop. Après redémarrage sans session graphique, produire un rapport avec le modèle par défaut et un autre avec un modèle du second fournisseur imposé par la version, sans activer Macro AI. |
| 2. Déploiement et lancement manuel | Déployer une version sans entrée obligatoire en confirmant le plan sans remplir de formulaire. Dans Operate, la lancer, répondre à une demande et arrêter le travail. Un transfert interrompu ou un reçu perdu ne crée ni doublon ni blocage de la bibliothèque. |
| 3. Rapport quotidien | Saisir uniquement 8 h sur un poste réglé sur Europe/Paris, puis l’éteindre. Modifier les données à la source. Vérifier que le serveur en UTC produit un seul rapport à l’heure prévue avec les nouvelles données. Simuler ensuite une panne de la source et vérifier le motif affiché. Tester le changement d’heure, l’échéance manquée, le travail déjà actif et la reconnexion au relais. |
| 4. Exploitation | Mettre à jour un système sans en créer un second, préserver les travaux en cours et la suspension. Vérifier le retrait, la révocation, l’isolement, les plafonds, la purge, le paquet signé et la restauration sans double départ. |
| 5. Serveur sur invitation | Vérifier le parcours quotidien de deux invités avec Macro AI, avant et après la configuration des fournisseurs personnels de l’administrateur. Vérifier l’isolation des espaces, les limites de la bêta et le retrait d’un seul accès. |

### Recette des capacités des agents

- Dans les deux usages, lire des données avec un outil MCP distant et écrire
  un résultat dans le dossier privé. Vérifier le refus d’automatiser un
  navigateur et d’accéder au dossier d’une autre exécution.
- Sur le serveur personnel, vérifier séparément qu’un script personnalisé
  et un accès au réseau local sont bloqués sans accord, puis fonctionnent
  dans le périmètre autorisé. Vérifier le refus des deux sur le serveur
  sur invitation, y compris via un système imbriqué.

### Recette du serveur sur invitation

1. Vérifier qu’un serveur personnel ne peut ni émettre d’invitation ni obtenir
   l’accès à Macro AI réservé aux invités. Sur un serveur autorisé, inviter
   deux comptes depuis Macro Desktop. Un troisième compte ne peut accepter
   l’invitation d’un autre. Une invitation expirée ou retirée reste sans
   effet. Une invitation valide présente Macro AI et ses conditions de
   traitement des données sans demander de clé de fournisseur d’IA.
2. Depuis Macro Desktop, chaque invité connecte son propre compte auprès
   du même service MCP distant, sans intervention de l’administrateur.
   Déployer la même version dans les deux espaces, programmer les deux
   passages à 8 h et fermer les applications. Chaque rapport contient les
   données fraîches du bon compte. Chacun retrouve uniquement son rapport,
   ses questions et ses notifications.
3. Avec le premier compte, vérifier que ni l’utilisateur ni son agent ne peuvent
   lire un résultat, approuver une demande ou arrêter une tâche du second
   compte, même avec la référence correspondante. Contrôler les recherches,
   compteurs, fichiers, outils, journaux d’inférence, reconnexions et
   changements de compte sur un même poste. L’administration n’affiche ni
   le contenu des tâches ni les secrets des invités.
4. Révoquer une connexion depuis Macro Desktop. Vérifier que seuls les
   systèmes qui en dépendent sont bloqués. Rétablir la connexion, puis
   retirer le premier invité pendant un travail. Vérifier l’arrêt, le refus
   des départs suivants et la continuité du second compte après restauration.
5. Vérifier que les appels des invités, y compris les revues, utilisent
   exclusivement Macro AI. Une version exigeant un fournisseur personnel
   doit être refusée avant le déploiement. Simuler une panne de Macro AI et
   vérifier qu’Operate indique le blocage et qu’aucun fournisseur personnel
   ne reçoit de requête.
6. Retirer au serveur son autorisation d’accueillir des invités. Vérifier
   qu’une invitation en attente ne peut plus être acceptée et qu’aucun
   nouveau travail invité ne démarre. L’espace personnel reste accessible.

### Recette des limites de la bêta

- Déployer cinq systèmes, en suspendre un et en mettre un autre à jour.
  Le sixième déploiement reste bloqué jusqu’au retrait d’un système.
- Pendant qu’une exécution attend une réponse humaine, tenter un lancement
  manuel et un départ programmé sur un autre système du même invité. Aucun
  des deux ne démarre. Un second invité peut toujours lancer son travail.
- Vérifier l’arrêt à 30 minutes de travail actif en intercalant une attente
  humaine. Vérifier la purge des résultats 30 jours après la fin du travail.
- Atteindre le plafond quotidien de Macro AI, redémarrer le service et
  vérifier le blocage jusqu’au renouvellement pour le seul invité concerné.

### Évolutions hors de la première livraison

- **Plusieurs installations et horaires.** Une même version pourra analyser
  deux boutiques avec des connexions et des horaires indépendants. Les options
  de calendrier, les essais séparés, le suivi détaillé des coûts et la gestion
  de plusieurs machines attendront un usage qui les justifie.
- **Événements et conversations.** À l’étape 2, vérifier qu’un événement
  d’un connecteur, d’un webhook ou d’un autre système, même livré deux fois,
  crée un seul travail autorisé. Une conversation durable retrouve le contexte
  permis sans solliciter de modèle pendant l’inactivité.
- **Fichiers et outils.** Avant tout téléchargement, vérifier les droits, la
  taille, l’intégrité et le confinement du fichier dans le dossier d’exécution.
  Les scripts personnalisés sur un serveur sur invitation et l’automatisation
  d’un navigateur dans les deux usages sont différés.
- **Hébergement.** À l’étape 3, rejouer la recette sur une instance gérée
  et vérifier la migration aller-retour.

### Points d’appui dans le dépôt

| Existant | Évolution nécessaire |
| --- | --- |
| [Moteur embarqué](../src-tauri/src/agsdl_host.rs), [lancement](../src-tauri/src/architect_launch/start.rs) et [adaptateur Tauri](../src-tauri/src/commands/agsdl_execution.rs) | Extraire les services communs et fournir sur la cible un catalogue de versions vérifiées, indépendant de la bibliothèque de l’auteur. |
| [Activation desktop de Macro AI](../src-tauri/src/ai/macro_ai.rs) et [validation des modèles Argentic](../src-tauri/src/architect_launch.rs) | Réserver l’accès de service pour les invités aux serveurs autorisés. Valider les modèles dans le catalogue propre à chaque espace. |
| [Autorisations MCP](../src-tauri/src/architect_launch/mcp.rs) et [saisie privée locale](../src-tauri/src/architect_launch/private_access.rs) | Permettre à l’utilisateur de connecter ses services à son espace depuis Macro Desktop. Appliquer les permissions sur la machine d’exécution, y compris pour les lancements programmés. |
| [Planificateur du moteur](../src-tauri/crates/macro-engine/src/schedule/mod.rs) et [reprise](../src-tauri/src/architect_launch/recovery.rs) | Détacher le démarrage de Tauri, mémoriser le fuseau du poste à la programmation et rapprocher les reçus. La reprise des agents actifs reste limitée. |
| [Navigation entre postes](../src/services/macroPilot/desktopWorkspaceNavigation.ts), [client Connect](../src/services/macroPilot/consumerTransport.ts) et [Operate](../src/services/operateInboxModel.ts) | La lecture des résumés d’exécution entre postes requiert `workspace-navigation-1`. Les déploiements et commandes du serveur personnel utilisent le contrat `macro-server-1`. |
| [Transfert de conversations](../contracts/macro-pilot/v2/transfer-transit/contract.md) et [réception native](../src-tauri/src/db/connect_transfer/staging.rs) | Réutiliser les mécanismes de segmentation et de reprise adaptés aux archives avec un contrat de publication propre. |
| [Sauvegarde du profil](local-profile-backup.md) | La restauration desktop détache les accès et l’association. Qualifier la restauration autonome du serveur et des mandats. |

### Vérifications techniques avant la première livraison

Ces choix relèvent de la qualification du serveur. L’utilisateur n’a pas à
les refaire à chaque déploiement.

- Qualifier les deux architectures Linux et un coffre par espace. Vérifier les
  fournisseurs personnels et l’accès de service à Macro AI avec Argentic,
  y compris après redémarrage. Tester la lecture des données du jour via
  un outil MCP HTTP autorisé.
- Vérifier quelles données Macro AI journalise, qui peut les consulter et
  combien de temps elles sont conservées. Comparer ces règles avec la notice
  présentée aux invités.
- Vérifier que le relais ne peut lire ni les archives, ni les résultats, ni les
  fils privés. Contrôler les droits de chaque opération.
- Tester l’expiration du mandat à 24 heures hors connexion. Vérifier que
  l’utilisateur voit quand une révocation est encore en attente.
- Tester l’expiration des copies temporaires après la disparition d’une machine
  et la récupération d’un reçu après reconnexion.
- Calibrer le plafond quotidien de Macro AI par invité, son unité de mesure
  et son heure de renouvellement. Vérifier la tenue des compteurs lorsqu’un
  relevé manque et les limites globales de calcul et de stockage.
