# Macro Connect pour le serveur personnel

**Proposition du 25 décembre 2026 à valider avant ouverture du service.**
Le propriétaire doit pouvoir associer sa machine Linux depuis un autre réseau,
fermer Desktop pendant plusieurs jours, puis retrouver ses rapports et ses
demandes sur les ordinateurs qu’il a autorisés. S’il perd un ordinateur, il
doit pouvoir lui retirer l’accès sans arrêter ses tâches quotidiennes.

Ce document précise le [cahier des charges du serveur](../macro-server.md)
à partir de la [revue du parcours personnel](revue-parcours-personnel.md).
La distribution Linux et les fournisseurs du propriétaire relèvent de
chantiers distincts. Le serveur partagé, les invitations et Macro AI sont
hors périmètre.

## Point de départ

**Le relais, les comptes et la passerelle HTTPS fonctionnent ensemble en VM.**
Le [guide de préproduction](../../services/macro-connect/ops/preproduction.md)
décrit le déploiement sur un hôte dédié. La connexion GitHub réelle et le
passage entre deux réseaux restent à valider.

| Déjà vérifié ou implémenté | Limite actuelle |
| --- | --- |
| [Macro Connect local](../../services/macro-connect/README.md#avec-le-vrai-macro-server) avec le serveur installé, en HTTPS, et [Desktop avec IPC natif](desktop-session.md#essai-distinct-avec-macro-connect-local). Association, canal chiffré et reprise sur reçu. | Comptes synthétiques. Le [relais de recette](../../dev/macro-server/relay/README.md) utilisé par d’autres essais est un programme distinct. |
| [Essai entre services](../../services/macro-connect/README.md#identité) avec le programme de comptes, le relais et Nginx sur une seule origine locale. [Essai du paquet signé en VM](../../dev/macro-server/system-test/account-lifecycle.md) avec renouvellement sans Desktop, reprise du service de comptes et purge à l’échéance. [Parcours Desktop sur ARM64](desktop-session.md#essai-avec-le-service-de-comptes-et-nginx) avec connexion, trousseau, deux services locaux d’inférence et rapports d’Operate. | GitHub simulé. La livraison intégrée du service de comptes reste à déployer sur la cible. Sans source de statut, les départs cessent 24 heures après l’association, même en ligne. |
| [Accès depuis un autre appareil](desktop-session.md#autoriser-un-autre-appareil) par échange de deux codes et récupération sur la machine. | La liste de Desktop ne connaît que les droits accordés depuis ce poste. Les sessions du compte ne renseignent pas les droits sur le serveur. |
| [Lecture des droits du poste](desktop-session.md#distinguer-une-panne-dun-retrait-daccès) après un refus du relais, retrait des vues protégées et rétablissement après une nouvelle autorisation. | La découverte et la liste complète des accès restent à réaliser. La notification entre postes reste à démontrer. |

## Qui décide de quoi

| Acteur | Responsabilité |
| --- | --- |
| Service de comptes | Authentifier via GitHub. Fournir au [client du relais](../../services/macro-connect/src/accounts.ts) le compte, la session et l’appareil via `/pilot/v1/me`. Confirmer le statut du compte sans Desktop. Lui seul confirme une suppression. |
| [Relais Connect](../../services/macro-connect/src/service.ts) | Enregistrer l’association et les droits initiaux, vérifier la session et les derniers droits publiés, acheminer les enveloppes et enregistrer les révocations de mandats. Contrôler à nouveau avant un effet. |
| [Instance personnelle](../../src-tauri/crates/macro-server/src/connect/rights.rs) | Vérifier la preuve d’association, puis décider de chaque accès. Tenir les droits par appareil, publier leurs changements à Connect, exécuter le travail et conserver les résultats. |
| [Desktop](../../src/services/macroPilot/serverSession.ts) | Garder la clé du poste dans le coffre, présenter les confirmations et les conséquences, vérifier la cible et les réponses, actualiser les vues et notifier l’utilisateur. |

Le relais connaît les données d’association, dont le nom de la machine, les
clés publiques, les droits et les métadonnées de routage, dont l’opération et
la taille. Les rapports, questions, réponses et clés de fournisseurs restent
chiffrés entre Desktop et l’instance. Exclure des journaux, y compris au
proxy, les corps, liens d’association et jetons. Ne conserver aucune enveloppe
dans la base du relais. Les [règles de stockage](../../services/macro-connect/README.md#données-conservées)
s’appliquent aussi aux diagnostics de recette.

## Ordre de réalisation proposé

Les étapes suivantes décrivent la cible. Toute nouvelle opération doit être
négociée entre versions avant usage. Les messages existants restent régis
par le contrat actuel.

### 1. P0 · Rendre le service joignable avec un compte réel

L’exploitant fournit une seule origine HTTPS à Desktop et à l’installateur.
Le propriétaire n’a ni adresse de relais ni délai réseau à saisir, ni port
entrant à ouvrir. Le serveur contacte Connect pour attendre les commandes.

- Acheminer `/pilot/v1/*` vers les comptes et `/pilot/v2/macro-server*` vers
  le relais. Préserver les attentes de 60 secondes. Vérifier le certificat,
  limiter le débit au proxy et surveiller les échecs par service.
- Pour le premier essai, conserver un processus Connect et une base SQLite
  persistante par origine. Vérifier le redémarrage avec les mêmes associations,
  droits et retraits. Les livraisons en cours peuvent se perdre.
- Intégrer la [source de statut](../../services/macro-connect/README.md#statut-du-compte-sans-desktop)
  et le [retrait sur suppression](../../services/macro-connect/README.md#raccorder-la-suppression-dun-compte).
  Reprendre les transmissions interrompues sans changer la date initiale.
  Distinguer la réception par Connect, l’arrêt confirmé par l’instance et la
  purge ultérieure selon la durée de conservation annoncée.

### 2. P0 · Associer, travailler puis fermer Desktop

1. Dans Desktop, se connecter via GitHub. Le terminal indique **Paramètres →
   Macro Connect → Associer un serveur** et affiche un lien confidentiel à
   usage unique, valable au plus 15 minutes. Le coller dans le champ masqué.
2. Comparer le nom de la machine et la même empreinte de l’offre sur les deux
   écrans. Confirmer explicitement avec le compte affiché. Refuser un relais
   différent ou une empreinte incohérente. En cas d’expiration sans confirmation,
   proposer `sudo macro-server-setup start` pour obtenir un nouveau lien.
3. Vérifier le reçu, relire les droits et capacités, puis proposer de configurer
   le modèle. Le premier poste reçoit tous les droits personnels. Si Desktop
   perd la réponse, reprendre la même confirmation, y compris après expiration.
   Si le serveur a perdu l’association avant son enregistrement, suivre la
   [procédure de retrait de l’instance orpheline](association.md#interruptions).
4. Une fois le travail programmé, fermer Desktop. L’instance synchronise les
   révocations avant de renouveler les mandats et les droits de l’espace,
   normalement toutes les 30 minutes. Sans mandat, elle renouvelle les seuls
   droits de l’espace pour rester configurable.

Une indisponibilité de la source ou un statut inactif ne prolonge aucun droit.
Pendant une coupure, seuls les départs déjà autorisés restent possibles.
À **24 heures exactement** de la dernière validation, bloquer tout nouveau
départ, même après redémarrage. À la reprise, appliquer les retraits avant
tout renouvellement, sans rattraper les échéances manquées.

### 3. P0 · Expliquer un refus sans masquer une panne

Le [canal Desktop](../../src/services/macroPilot/serverChannel.ts) négocie
l’extension [`macro-server-device-rights-1`](../../contracts/macro-pilot/v2/macro-server/contract.md#droits-du-poste-publiés-auprès-de-connect).
Connect donne à la session courante ses derniers droits publiés, même si
le relais bloque déjà la livraison. Sans preuve valide et à jour, Desktop
ne conclut pas à un retrait. Un refus de transport seul ne prouve jamais le
résultat d’une commande.

| Signal vérifié | Comportement attendu dans Desktop |
| --- | --- |
| Contrat `macro-server-1` absent | Signaler l’incompatibilité avant tout envoi de preuve. |
| Session refusée par `/me` | Fermer la session et proposer de se reconnecter. Un 401 isolé ne prouve aucune suppression. |
| Droit insuffisant pour une action | Expliquer le droit manquant et conserver les lectures encore permises. |
| Accès du poste retiré | Fermer les flux, retirer vues et notifications protégées, proposer de demander une nouvelle autorisation. |
| Relais, identité ou instance indisponible | Nommer le service seulement si la cause est connue. Dater la dernière lecture tant que les droits le permettent. Bloquer les nouvelles commandes qui exigent l’instance. |
| Réponse perdue après envoi | Afficher « Résultat à vérifier ». Relire le reçu avec les droits actuels avant toute nouvelle tentative. Ne jamais relancer automatiquement le travail. |

### 4. P1 · Changer d’ordinateur et retirer un accès

**Avant d’élargir l’essai**, compléter le contrat avec les trois échanges
suivants. Conserver l’échange manuel de deux codes si l’une des versions
ne prend pas encore en charge la découverte.

1. Connect indique au nouveau poste le nom et l’identité du serveur du
   compte. Le poste demande l’accès. Il annonce sa clé publique
   liée à sa session. Aucun rapport ni droit ne découle de cette découverte.
   Un autre compte ne peut même pas confirmer l’existence du serveur.
2. Depuis un poste autorisé à gérer les appareils, le propriétaire compare
   l’empreinte sur les deux écrans et choisit **Consultation**, **Utilisation**
   ou **Contrôle complet**.
   Montrer les actions effectivement accordées, dans la limite des droits du
   poste qui approuve. L’instance applique `rights.set`, publie l’état via
   `rights.publish` et le nouveau poste vérifie l’association et ses droits.
   Une demande refusée ou expirée ne peut plus servir.
3. Tout poste doté de `devices.manage` obtient de l’instance la liste complète,
   premier poste compris, avec les accès et leur génération. Montrer les noms,
   marquer « Cet ordinateur » et réserver les identifiants aux détails.
   Pour retirer un accès, envoyer une liste de droits vide avec la génération
   attendue. Si elle a changé, relire et redemander confirmation. En cas de
   réponse perdue, vérifier le reçu avant toute autre modification du poste.

**Ordinateur perdu.** Fermer sa session auprès du service de comptes et
retirer ses droits sur l’instance. Si celle-ci est hors ligne, indiquer ce qui
reste à faire. Oublier un serveur localement ne retire aucun droit. Retirer un
appareil laisse les tâches programmées intactes. Pour empêcher leurs départs,
révoquer séparément le mandat. Connect peut enregistrer cette révocation
pendant la coupure et l’affiche en attente jusqu’à confirmation de l’instance.

**Dernier accès.** Avant déconnexion, prévenir que la clé du poste sera
effacée et proposer d’autoriser un autre ordinateur. Ne jamais déduire le
nombre de postes restants du [journal local](../../src/services/macroPilot/serverDevices.ts).
Sans autre poste gestionnaire, se reconnecter au même compte et suivre la
[récupération administrateur](desktop-session.md#reprendre-la-main-sans-autre-appareil)
avec `sudo macro-server-setup recover-access`. Annoncer avant confirmation le
redémarrage et l’interruption des travaux. Proposer le retrait des autres
postes en cas de perte. Sans accès administrateur, le compte seul ne suffit pas.

### 5. P1 · Prévenir les postes autorisés

Quand une question ou une approbation attend, avertir une fois par demande
et révision dans chaque Desktop ouvert autorisé à la lire, même hors d’Operate.
Proposer de répondre ou d’approuver uniquement avec le droit correspondant.
Au clic, revérifier les droits et ouvrir le bon fil dans Operate. La première
réponse valide clôt la demande sur tous les postes. Une demande expirée ou
résolue ne doit plus inviter à agir.

Si tous les postes sont fermés, le serveur garde le journal. À la réouverture,
synchroniser les demandes encore ouvertes sans rejouer les anciennes alertes.
Aucune notification hors application ou mobile dans cette livraison.

## Arbitrages à rendre

| Question | Recommandation |
| --- | --- |
| Comment transmettre la suppression entre deux services exploités séparément ? | Pour le premier essai, garder les services sur le même hôte. Le [socket Unix vérifié entre comptes système](../../services/macro-connect/ops/README.md#reprise-après-une-panne) n’accepte que la confirmation de suppression. Une séparation des machines nécessiterait un autre transport. |
| Quelle preuve permet de différencier une révocation d’une panne ? | Faire confirmer par Connect l’état publié du poste sur la session authentifiée. Réserver à l’instance la décision sur l’opération et son reçu. |
| Comment notifier sans exposer les demandes à Connect ? | Commencer par une relecture chiffrée depuis Desktop ouvert, y compris en arrière-plan, avec un objectif d’une minute en ligne. Mesurer la charge avant d’ajouter un signal de changement sans contenu. |

## Recette de mise à disposition

Ces essais restent à faire. Utiliser Desktop natif avec un coffre fonctionnel,
deux réseaux distincts, un compte réel de recette et un second compte témoin.
Rejouer le parcours initial sur Ubuntu 24.04 ARM64 et x86-64 avec la distribution
signée. Consigner versions, dates, interventions et résultats sans données privées.

| Passage | Critère de réussite |
| --- | --- |
| P0 · Installation et association | Aucun paramètre réseau saisi. Mauvais relais, offre expirée et annulation ne créent aucun accès. Une confirmation perdue puis reprise donne une seule instance, retrouvée après redémarrage. |
| P0 · Traversée des réseaux | Déployer « Contrôle du catalogue », couper la liaison après envoi du lancement, redémarrer le relais et retrouver un seul reçu et une seule exécution. |
| P0 · Autonomie | Après plus de 24 h sans Desktop, retrouver deux rapports quotidiens successifs. Sur un espace resté sans mandat plus de 24 h, configurer un fournisseur. Vérifier séparément la limite avant et à 24 h de coupure, puis la reprise sans doublon. |
| P0 · Refus et retrait | Distinguer session expirée, appareil révoqué, panne des comptes et panne de l’instance. Révoquer un mandat hors ligne. Sur un compte jetable, vérifier la reprise de la transmission de suppression et l’accusé de l’instance. Aucun départ après retrait appliqué. Un compte recréé ne retrouve aucun accès. |
| P1 · Deux postes | Autoriser le second en consultation, vérifier le refus de lancement, puis lui donner la gestion et retirer le premier depuis le second. Une modification concurrente impose une relecture. Le compte témoin ne découvre rien. |
| P1 · Récupération | Sur une machine de recette isolée, perdre le dernier accès, refuser un compte différent avant interruption et récupérer le même espace avec le bon compte. Les sessions révoquées restent fermées. |
| P1 · Notifications | Ouvrir la même demande sur deux postes, répondre simultanément et constater une seule décision. Vérifier le lien vers le bon fil, puis rejouer après fermeture, expiration et retrait d’un poste. Aucun contenu protégé ne parvient au poste retiré. |

Réserver le premier essai autonome aux parcours P0 réussis. Élargir après
les essais P1 et la [recette complète du serveur personnel](revue-parcours-personnel.md#essai-décisif-avant-le-libre-service).
