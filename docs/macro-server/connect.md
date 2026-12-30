# Producteur Connect de Macro Server

**Producteur du serveur personnel.** Ce document décrit le module Rust
[`connect`](../../src-tauri/crates/macro-server/src/connect/mod.rs) et les
échanges à valider avec le relais. Le [contrat F3](../../contracts/macro-pilot/v2/macro-server/contract.md)
reste la référence des messages et des droits.

`macro-server space` démarre le [service de l’espace](#service-de-lespace)
pour un propriétaire déjà associé. L’hôte et le relais doivent confirmer
l’identité de l’instance pour que le producteur puisse traiter des demandes.
**Les routes, les preuves et les durées restent à valider avec Macro Connect.**
Un [premier service persistant](../../services/macro-connect/README.md) les applique
localement. Il n’est pas déployé. Le Macro Server installé a été
[essayé avec lui](../../services/macro-connect/README.md#avec-le-vrai-macro-server) et des
comptes synthétiques.

Le [cahier des charges proposé pour Macro Connect](cahier-des-charges-connect.md)
détaille les responsabilités et les essais à mener avec un compte réel sur
deux réseaux avant d’ouvrir le service personnel.

## État

| Partie | État |
| --- | --- |
| Forme des messages, empreintes, droits, reçus, mandats | Implémentés et comparés à tous les exemples F3. Seule `inspectMandateValidation`, exécutée par Connect, n’est pas reprise. |
| Lecture des capacités et des droits, `rights.set`, `operation.read` | Implémentés, avec un relais en mémoire dans les tests. |
| `mandate.read` | Lecture sous enveloppe du mandat courant depuis SQLite. Une lecture ne renouvelle aucune autorisation. |
| `rights.publish`, `mandate.sync`, `mandate.validate` | Implémentés côté instance, avec les mêmes limites. |
| Publication | Le producteur transmet les six opérations au [module de déploiement](../../src-tauri/crates/macro-server/src/deployment/mod.rs) via le [service de publication](#raccord-des-publications) de l’espace personnel. |
| Association | Offre, preuve HMAC, contrôle de l’instance créée et [enregistrement local](#enregistrement-de-lassociation). Dépôt HTTPS et session vérifiés avec le relais de recette. La confirmation et le reçu empruntent une session HTTPS limitée à l’offre. |
| Chiffrement HPKE | Le service utilise [hpke](../../src-tauri/crates/macro-server/src/connect/hpke.rs) 0.15.3. Les tests comparent les deux sens de transmission avec AWS-LC. |
| Service de l’espace | [`service`](../../src-tauri/crates/macro-server/src/connect/service.rs) relie systemd, l’hôte et `PersonalSpace`. Le paquet exécute ce service sous systemd. |
| Client HTTPS | [`HttpsRelay`](../../src-tauri/crates/macro-server/src/connect/https.rs) implémente `RelayTransport`. Testé avec un relais TLS local éphémère. |
| Reprise d’un espace personnel | [`PersonalSpace`](#reprise-dun-espace-personnel) réunit les services appelés au démarrage de `space`. |
| Stockage SQLite | Implémenté par [`SpaceInstanceStore`](../../src-tauri/crates/macro-server/src/connect/store.rs) sur la base de l’espace. Voir [Stockage](#stockage). |

Une capacité n’est annoncée que si le producteur l’implémente **et** si l’hôte
l’active. La liste activée est vide par défaut. La publication exige en plus un
service injecté.

### Capacités des agents

`Producer::with_agents` annonce ce que l’hôte a qualifié pour un espace personnel.
Un espace invité n’en annonce aucune. Le plan de chaque version reste décisif.

| Capacité | Service installé | Raison |
| --- | --- | --- |
| `models` | `available` | Modèle personnel, avec accord supplémentaire pour une adresse locale. |
| `private_files` | `available` | Lecture et [écriture](engine.md#écriture-dans-le-dossier-privé) dans le dossier de l’exécution. |
| `remote_mcp` | `available` | [Outils déclarés en lecture](mcp.md) par le propriétaire. |
| `custom_scripts` | `approval_required` | Accord sur le [texte exact du script](engine.md#scripts-et-réseau-local) pour son agent. |
| `local_network` | `approval_required` | Accord par agent et par adresse de modèle local, à chaque publication. |
| `browser_automation` | `unavailable` | Reporté. |

La liste se trouve dans `QUALIFIED`, dans
[`service.rs`](../../src-tauri/crates/macro-server/src/connect/service.rs).

## Déploiement hors ligne

Le module I1 conserve les réceptions en cours dans `staging/publications/`.
Il accepte provisoirement quatre transferts simultanés par espace. Un transfert
expire après une heure sans progression ou après 24 heures au total. Ces bornes
techniques sont indépendantes des cinq déploiements autorisés par invité.

La confirmation inscrit la révision, le mandat initial et le reçu dans une
transaction unique. Elle ne lance rien. Une mise à jour conserve la suspension
et rattache à la version confirmée les seuls horaires explicitement liés au
déploiement. Un horaire sans lien ou lié à un déploiement retiré reste inchangé.
Un reçu déjà enregistré reste consultable après redémarrage, même si les
segments ont été purgés.

La plupart des tests d’activation utilisent des besoins simulés. Un test publie
et active une archive réelle avec un catalogue de modèles synthétique. Par
défaut, le plan reste bloqué. `HostInspector` qualifie un
[premier sous-ensemble personnel](engine.md#inspection-dune-publication) à partir
des modèles déclarés par l’hôte.

## Reprise d’une publication dans Architect

Dans Desktop, le [journal des confirmations](../../src/services/architectPublicationJournal.ts)
enregistre la demande avant l’envoi dans les réglages de l’application.
Chaque origine, compte, instance, espace et bibliothèque dispose de son
propre journal. Celui-ci conserve la version, les identifiants de l’auteur
et la demande de confirmation, sans archive, configuration ni clé.

Après redémarrage, Architect propose de vérifier le reçu de la version en
attente. Il ne réémet aucune confirmation automatiquement. Un reçu définitif
vérifié retire la demande du journal. Si deux sessions modifient la même
entrée, la comparaison avec la valeur précédente empêche la seconde écriture
et la session concernée cesse de proposer la publication.

## Inventaire dans Operate

Le [lecteur du serveur](../../src-tauri/crates/macro-server/src/deployment/inventory.rs)
enregistre l’heure, puis relit l’association, les droits et les données de
l’instance dans une seule transaction de lecture. L’hôte fournit le nom
affiché du serveur. La capacité est désactivée par défaut. Seul un espace
personnel doté de `SpaceInventory` peut l’annoncer.

Sans `deployments.read`, les déploiements et les horaires sont absents.
Sans `runs.read`, le serveur omet aussi les requêtes, le dernier résultat
et l’identifiant du travail en cours. Seules les exécutions terminées les
plus anciennes peuvent être écartées pour respecter les [limites du contrat](../../contracts/macro-pilot/v2/macro-server/contract.md#inventaire).
Si les autres éléments ne tiennent pas, la lecture échoue.

L’extrait d’un rapport provient du champ `results.report` d’une exécution
terminée. Les titres et extraits sont limités à 200 caractères. L’inventaire
expose les approbations et les [questions MCP](mcp.md#limites-dargentic)
des outils d’agents des versions publiées.

Sur une instance personnelle qui annonce `macro-server-inventory-1`,
[Operate](../../src/services/operateInventory.ts) demande un inventaire
scellé. Le client vérifie la session, l’espace, l’instance, la génération
et les droits de lecture avant d’afficher les résultats. Il indique quand
l’historique des exécutions est partiel. Si le serveur ne fournit aucun
titre, la requête porte un libellé générique traduit.

Le [store](../../src/stores/operateServerInboxStore.ts) relit chaque mandat.
Si le plan ou la révision change pendant cette étape, il recommence une
fois la lecture complète. Une coupure laisse visible la dernière lecture
cohérente hors ligne. Si le client constate une réduction des droits
pendant la lecture scellée, il ferme le flux et efface cette copie.

## Rapports et fils dans Operate

Une ligne d’exécution ouvre son rapport entier et ses fils. Une demande ouvre son seul fil.
[Desktop](../../src/services/operateRunDetail.ts) lit les pages une à une avec
[`run.read`](../../contracts/macro-pilot/v2/macro-server/contract.md#détail-dune-exécution),
si l’appareil a `runs.read` et si l’instance annonce `macro-server-details-1`. Le
[serveur](../../src-tauri/crates/macro-server/src/deployment/detail.rs) relit le journal du
moteur. Le contenu reste donc disponible après un redémarrage, jusqu’à la
[suppression de l’exécution](engine.md).

Le texte s’affiche tel quel, sans interpréter de Markdown ni charger d’image. Desktop ne
l’enregistre pas. Une panne laisse visible ce qui est déjà lu. Une suppression ou un accès
retiré l’efface dès que Desktop le constate.

**Limites.**

- Seules les exécutions listées par l’inventaire s’ouvrent, soit 128 au plus.
- Les échanges avec le modèle ne sont pas transmis, ni les paramètres d’une action.
- Lire une demande entière ne permet pas encore d’y donner plus de [réponses](#arrêt-et-réponses-dans-operate).

## Arrêt et réponses dans Operate

Les [commandes personnelles](../../src/services/operateControls.ts) exigent
un inventaire récent, un flux actif et les droits de lecture et d’action.
Le serveur doit aussi annoncer les reçus et la capacité correspondante.
L’utilisateur confirme l’arrêt. Seul un reçu `applied` permet d’annoncer
que le travail a pris fin.

Pour répondre à une question ou accepter une action, Operate exige un
titre visible de moins de 200 caractères, sur une ligne. Le serveur doit
encore vérifier que le titre est complet et la réponse adaptée à la demande
du moteur. Un refus explicite reste possible pour une demande sans titre
si le moteur le permet. Les [limites du contrat](../../contracts/macro-pilot/v2/macro-server/contract.md#arrêt-et-réponses)
excluent notamment les formulaires complexes et les plans.

Avant l’envoi, le client réserve une opération par exécution pour un arrêt,
ou par demande pour une réponse, même si plusieurs fils la présentent.
Le journal conserve les identifiants, l’état et l’empreinte des paramètres.
Le texte, la décision et le sel aléatoire restent en mémoire. Après une
coupure, le client relit le reçu sans renvoyer la réponse. Il vérifie
l’acteur d’origine, l’instance, la cible et l’empreinte. Une demande périmée
déclenche une relecture de l’inventaire.

| Reçu relu | Dans Operate |
| --- | --- |
| `rejected` avec `validation_failed` | Le moteur a refusé le contenu, par exemple un texte trop court. La question reste ouverte et accepte une autre réponse. |
| `rejected` avec `stale_revision` | Une autre réponse, l’échéance ou un arrêt est passé avant. Aucune nouvelle réponse. |
| `not_found` | Le serveur n’a aucune trace de la commande. L’utilisateur peut la saisir de nouveau, avec un nouvel identifiant. Rien n’est renvoyé automatiquement. |

Dans le dernier cas, l’envoi perdu peut encore arriver. Il ne crée pas de second
effet, car le [moteur ne retient qu’une réponse](../../contracts/macro-pilot/v2/macro-server/contract.md#reçus).
Le journal garde l’état incertain et le reçu est relu à chaque inventaire, tant
qu’aucune autre commande ne l’a remplacé.

Côté serveur, [SpaceControls](../../src-tauri/crates/macro-server/src/connect/controls.rs)
utilise le moteur qui a lancé le travail. La transaction qui enregistre
la commande vérifie les droits et l’état de la demande. Le moteur arbitre
les réponses concurrentes. À la réouverture, le serveur rapproche les reçus
du journal du moteur sans soumettre de nouveau les réponses. Un arrêt
sans preuve de fin reste en attente ou incertain. Le retrait d’un mandat
empêche de nouveaux départs et laisse possible l’arrêt d’un travail existant.

Le banc HTTPS publie un rapport dont la première étape demande « Préparer le
rapport ? ». Operate affiche la demande du moteur. Le relais de test perd la
réponse à `approval.resolve`. Operate consulte le reçu par `operation.read`
sans renvoyer la décision et le moteur produit un seul rapport.

Les [tests Desktop](../../src/stores/operateControls.test.ts) injectent les
réponses du contrat. Ils couvrent notamment la concurrence entre fenêtres
et la reprise après changement de session.

## Mandats dans Operate

Le [client Desktop](../../src/services/operateMandates.ts) utilise un adaptateur
injecté. Celui-ci fournit la session courante, les droits et capacités à jour
et les deux modes d’échange. Operate lit chaque mandat par `mandate.read` sous
enveloppe scellée et vérifie son lien avec l’espace, le déploiement, la révision
et le plan. L’échéance et le fuseau proviennent de l’inventaire. Seule
l’instance synchronise les révocations et renouvelle les mandats.

Après confirmation explicite dans Operate, l’appareil autorisé peut envoyer
`mandate.revoke` au relais même si l’instance est hors ligne. Les travaux
déjà lancés continuent et le déploiement reste en place. Tant que le serveur
n’a pas reçu la révocation, il peut encore exécuter les échéances autorisées
par un mandat valide. Operate affiche la révocation en attente et permet de
vérifier le reçu sans renvoyer la commande.

Le [store](../../src/stores/operateServerInboxStore.ts) bloque immédiatement
les nouvelles demandes de départ depuis ce client et consulte le reçu par
`operation.read` après une perte de réponse et à la reconnexion. Un reçu
incertain maintient le blocage. Seul un `not_found` corrélé, avant toute
observation du reçu, permet un renvoi explicite depuis la même session et le
même appareil. Si la génération des droits a augmenté, Operate vérifie que le
retrait reste autorisé et conserve l’identifiant d’opération.

Dans Desktop, le [journal des révocations](../../src/services/operateRevocationJournal.ts)
enregistre l’intention avant l’envoi dans la base locale de Macro. Chaque
relais, compte, instance et espace a son propre journal. Il ne contient que
des identifiants, la génération des droits, la révision du mandat et l’état.
Une écriture concurrente en conflit ferme la connexion au lieu d’écraser
le journal. À la réouverture, Operate consulte les reçus sans renvoyer les
commandes. Les tests recréent le store avec un stockage simulé. La
[session de Desktop](desktop-session.md) fournit le transport de production.
Le [parcours Desktop](desktop-session.md#vérification) recrée le client et les vues
sur la même base. L’essai sur deux démarrages réels de l’application reste à faire.

## Lancement manuel dans Operate

Sur une instance personnelle compatible, la commande vise la révision
affichée et vérifie le mandat avant l’envoi. Le [journal de lancement](../../src/services/operateLaunchJournal.ts)
enregistre l’opération avant le premier appel. Si la réponse se perd,
[Operate](../../src/services/operateLaunches.ts) consulte le reçu sans
réémettre le lancement. Un reçu introuvable, en attente ou incertain
bloque une nouvelle demande, y compris après reconnexion. Un reçu appliqué
confirme l’enregistrement de l’exécution. Son résultat reste à consulter.
Le lien vers l’exécution exige le droit `runs.read`.

Les essais Desktop utilisent un adaptateur injecté. Le relais de test
vérifie séparément le transport des enveloppes de lancement et de lecture.

## Horaire quotidien dans Operate

Le [client des horaires](../../src/services/operateSchedules.ts) exige un
espace personnel en ligne, le droit `schedules.manage`, les capacités
d’horaire et de reçu et un mandat actif pour la révision confirmée. Un
horaire existant ou une révocation en attente empêche une nouvelle création.
Le client affiche le fuseau IANA du poste avant confirmation et le transmet avec l’heure du premier départ.
Lors d’une heure répétée, il affiche le premier départ confirmé par le serveur.

Dans la [conversation de tâche](conversation-operate.md#horaires-dans-le-fil-de-la-tâche),
la première programmation exige une absence d’horaire vérifiée et le déplacement
exige un horaire unique. Le serveur compare son identifiant et la révision
avant de remplacer l’horaire dans une seule transaction. Le même contrôle
protège le retrait demandé depuis le fil. Une réponse incertaine conduit
à une lecture du reçu. Le formulaire quotidien ne reprend jamais une demande
ponctuelle ou hebdomadaire.

Le [journal local](../../src/services/operateScheduleJournal.ts) conserve
la demande avant envoi. Si la réponse se perd, Operate lit le reçu par
`operation.read` sous enveloppe scellée. Un renvoi explicite réutilise la
même opération après un `not_found` vérifié dans la session courante. Une
reconnexion ne renvoie jamais la commande automatiquement. La [ligne du déploiement](../../src/components/operate/OperateServerRow.tsx)
propose 8 h par défaut, heure locale modifiable. En cas de doute, le bouton
permet de vérifier le reçu sans renvoyer la demande. Ces commandes sont
testées avec un flux injecté. La [session de Desktop](desktop-session.md) fournit
le flux de production, pas encore essayé avec un relais réel.

## Suspendre, réactiver et effacer l’horaire dans Operate

Le [client du cycle de vie](../../src/services/operateLifecycle.ts) applique les
[opérations du contrat](../../contracts/macro-pilot/v2/macro-server/contract.md#suspension-et-retour-à-la-demande).
La ligne du déploiement ne propose que les actions permises par les droits, la
capacité et le dernier inventaire. Réactiver exige un mandat valide. Le retrait
passe toujours par la révocation du mandat.

La ligne ne change qu’avec l’inventaire relu après la confirmation du serveur. Tant
que l’effet est inconnu, elle ne propose que de vérifier le reçu. La commande est
enregistrée avant l’envoi et son reçu est relu à chaque reconnexion, jamais la
commande elle-même. Si le serveur n’a pas de reçu, l’utilisateur peut renvoyer la
même opération.

Quand un inventaire plus récent ne contient plus un horaire confirmé, le journal
local l’oublie. Un nouvel horaire peut alors être créé, même si l’effacement vient
d’un autre appareil.

## Raccord des publications

`Producer::new` ne sert aucune publication. `Producer::with_publications` reçoit
un `PublicationService` et refuse celui d’une autre association (relais, compte,
espace ou instance) avec `identity_mismatch`.
[`SpacePublications`](../../src-tauri/crates/macro-server/src/connect/publications.rs)
relie les `Publications` d’un espace à son `SpaceInstanceStore`. Le service personnel
appelle `purge` au démarrage, à l’ouverture d’un transfert et toutes les cinq
minutes, même sans appareil connecté. Il conserve les reçus des transferts
expirés et réessaie au passage suivant en cas d’erreur.

Le producteur contrôle chaque effet de `begin`, `chunk`, `prepare`, `confirm` et `abort`.

1. **Relais.** Une autorisation est demandée pour cette livraison précise. Elle ne
   sert à aucune autre. Un 401 vise la session de service et devient `unavailable`.
2. **Relecture.** Sur la connexion de l’effet, l’instance vérifie de nouveau l’espace,
   le relais, le compte et l’instance, puis compare l’appareil aux droits qui ont
   autorisé la demande (génération, état et permissions). Une différence renvoie
   `stale_rights`.
3. **Révocations.** La dernière séquence appliquée est lue au même endroit et inscrite
   dans le mandat créé.
4. **Échéance.** L’heure doit précéder `execute_before`.

Une lecture d’état, un reçu ou un segment déjà enregistré ne demandent pas
d’autorisation au relais, car ils n’ont pas d’effet.

**Limites.** Pour `begin`, `confirm` et `abort`, la relecture et l’écriture partagent
une transaction `BEGIN IMMEDIATE`. Les effets de `chunk` et de `prepare` sont des
fichiers. La relecture les précède immédiatement, sans transaction commune. Un
changement de droits dans cet intervalle n’annule pas le segment, mais la
confirmation relit tout. `confirm` copie la version avant de demander
l’autorisation. Après un refus, cette copie n’est liée à aucune version et `purge`
la supprime à l’expiration de la réception. La boucle `Producer::run` actualise la séquence locale avant de traiter les
publications. Un appelant qui utilise `step` seul doit exécuter `sync_revocations` au préalable.

## Routes proposées

Elles sont relatives à l’origine HTTPS configurée sur le serveur et commencent
par `/pilot/v2/macro-server`. Les routes v2 existantes ne changent pas.

| Méthode et route | Accès | Rôle |
| --- | --- | --- |
| `GET /` (préfixe seul) | Libre | `{contracts: ["macro-server-1"]}`. Une autre réponse arrête l’échange avant toute preuve. |
| `POST /offers/challenges` | Libre | Défi pour enregistrer une offre. |
| `POST /offers` | Preuves de la machine et de l’espace | Enregistrer l’offre et son empreinte. |
| `POST /offers/{id}/poll` | Session d’offre | Attendre une confirmation. Réponse 204 ou `{contract, delivery_id, message}`. |
| `POST /offers/{id}/decision` | Session d’offre | Transmettre `{contract, delivery_id, accepted}` et recevoir le reçu après accord. |
| `POST /instances/{id}/sessions/challenges` | Libre | Défi pour ouvrir une session de service. |
| `POST /instances/{id}/sessions` | Preuve de l’instance | Ouvrir la session. |
| `POST /instances/{id}/revocation/challenges` | Libre | Défi pour lire une révocation ou confirmer le retrait. |
| `POST /instances/{id}/revocation` | Signature de l’instance, même révoquée | Lire la révocation ou accuser réception après le retrait local. |
| `POST /instances/{id}/recovery` | Session de la nouvelle instance | Lire ensemble les droits initiaux et l’état des anciennes instances. |
| `POST /instances/{id}/messages` | Session de service | `rights.publish`, `mandate.sync`, `mandate.validate`. |
| `POST /instances/{id}/space-rights` | Session de service | Dater les droits d’un [espace sans mandat](../../contracts/macro-pilot/v2/macro-server/contract.md#espace-sans-mandat). |
| `POST /instances/{id}/deliveries/poll` | Session de service | 200 avec une livraison, ou 204 après 25 secondes. |
| `POST /instances/{id}/deliveries/{delivery}/authorize` | Session de service | `{contract, execute_before}`, juste avant un effet. |
| `POST /instances/{id}/deliveries/{delivery}/result` | Session de service | Réponse scellée, ou refus de la livraison. 204. |
| `POST /device/messages` | Session Pilot de l’appareil | `association.read`, `association.confirm`, `mandate.revoke` et lecture du reçu de révocation. Réponse F3 ou erreur F3 en HTTP 200. |
| `POST /device/deliveries` | Session Pilot de l’appareil | Enveloppe scellée de demande. Résultat de livraison en HTTP 200. |

Pour ces deux routes proposées, le relais déduit le compte, la session et
l’appareil du jeton Bearer. Si `X-Request-Id` est présent, il doit correspondre
à `request_id`. La confirmation et la livraison peuvent attendre jusqu’à 60 s.
Le banc local émet ses propres jetons temporaires pour des comptes fictifs.
L’intégration à la session réelle de Pilot reste à valider avec Connect.

Une livraison contient `contract`, `delivery_id`, `actor` et `message`. Le relais
déduit `actor` de la session de l’appareil. Le résultat vaut
`{outcome: "answered", contract, message}` ou `{outcome: "refused", contract, code}`.
Le second cas concerne une enveloppe à laquelle l’instance ne peut pas se fier.
Desktop ne doit pas lire ce code comme une réponse authentifiée.

Le client HTTPS vérifie le certificat, refuse les redirections et les proxys,
ne répète aucune requête et ne journalise ni corps ni jeton. Il est lié à une
seule origine et limite les requêtes et réponses à 270 336 octets, y compris
les réponses sans longueur annoncée. Le délai de connexion est de 10 secondes
et la durée totale d’un échange est limitée à 35 secondes, attente comprise.
Une réponse tronquée, trop grande ou redirigée laisse le résultat incertain.
Le client ne choisit jamais de rejouer une mutation après cette erreur.

## Défi et preuves de possession

Le relais fournit `{contract, challenge_id, nonce, issued_at, expires_at}` :
256 bits aléatoires, deux minutes au plus, un seul usage. Le signataire construit
le reste à partir de son propre état. Il signe en Ed25519 les octets de
`canonicalJson({domain, value})`, où `value` contient `relay_origin`, `challenge`
et `subject`.

| Domaine (préfixe `macro-server-1/`) | Clé | `subject` |
| --- | --- | --- |
| `machine-offer-proof` | Machine | `association_id`, `offer_sha256`, `machine_id`, `space_id` |
| `space-offer-proof` | Signature de l’espace | Les mêmes champs |
| `service-session-proof` | Signature de l’instance | `account_id`, `instance_id`, `space_id`, `producer_generation` |

Pour la première association, [`Host::sign_offer`](../../src-tauri/crates/macro-server/src/host/association.rs)
reçoit le défi et le sujet typés. L’hôte contrôle l’identité de la machine,
celle de l’espace propriétaire et son état `associating`. Il vérifie la clé
locale contre la clé publique enregistrée et signe pour l’origine configurée.
La clé privée reste dans le processus hôte. I2 ajoutera un domaine pour l’autorisation d’inviter.

Le [client Unix de l’espace](../../src-tauri/crates/macro-server/src/connect/host_client.rs)
vérifie l’UID de l’hôte avant tout envoi et rapproche chaque réponse de sa
demande. `Owner::discover` ne retient que l’identité de l’espace propriétaire
en attente d’association. `Owner::register` demande la signature à l’hôte
sur le socket. Après confirmation authentifiée par le relais, `Owner::bind`
inscrit le premier appareil et le reçu en base avant de demander la liaison à
l’hôte. En cas de perte de réponse, réutiliser la même association.

La fonction `register_offer` négocie le contrat, demande un défi et vérifie la
signature fournie par l’hôte avant de joindre celle de l’espace. Elle utilise
le [format de recette](../../dev/macro-server/relay/README.md) et contrôle
l’identifiant et l’empreinte en retour. Le fragment secret reste dans l’espace.
Un succès confirme le dépôt de l’offre. Il ne crée ni instance ni droit.

Le relais de recette retourne aussi `offer_token`, limité à cette offre jusqu’à
son expiration. `OfferSession::poll` présente ce jeton en HTTPS, contrôle le
HMAC dans l’espace, puis transmet sa décision pour la livraison reçue.
En cas de réponse perdue, la même livraison permet de retrouver le même reçu.
Un jeton d’offre ne permet pas de lire les messages d’une instance.

La clé de chiffrement est couverte par l’empreinte de l’offre. Sa possession
n’est démontrée qu’à la première enveloppe HPKE ouverte.

## Session de service

Le relais répond avec `contract`, `account_id`, `instance_id`,
`producer_generation`, `session_token`, `issued_at` et `expires_at`.

- Le jeton contient 256 bits et vaut une heure au plus, comptée depuis l’envoi
  de la demande. Il est renouvelé cinq minutes avant la fin.
- Il ne sert qu’à cette instance. Il ne donne ni droit d’utilisateur, ni accès à
  Macro AI. Il ne remplace pas une session d’appareil.
- Une nouvelle `producer_generation` ferme la session précédente.
- Après un 401, le producteur prouve de nouveau sa clé.

## Secret d’association

La clé HMAC est le texte ASCII du secret tel qu’il figure dans le lien, soit
43 caractères base64url, et non les 32 octets décodés. L’exemple F3 utilise aussi
le texte. **C6 doit appliquer la même règle.** L’offre est fermée après dix preuves
incorrectes. Elle reste en mémoire : un redémarrage impose d’en créer une autre.

## Rythme

Lire les révocations à chaque reconnexion, puis toutes les 30 secondes. Un
mandat n’est renouvelé qu’après une lecture complète. Avant de demander une
validation, le producteur vérifie les révocations locales et celles déjà reçues,
même si la dernière page est vide. Sous Linux, `Producer::run` réserve 25 secondes pour
la prochaine attente de commande. Si ce délai empiète sur la prochaine
synchronisation, le producteur lit les révocations en avance. Une commande
en cours peut retarder la lecture. La boucle publie aussi les changements de
droits en attente. Si cette publication ouvre une nouvelle session, elle
synchronise cette session avant d’accepter une commande.

Une fois les révocations synchronisées et les droits en attente publiés,
la boucle vérifie les mandats actifs au début de chaque session, puis toutes
les 30 minutes. Elle relit les révocations avant chaque `mandate.validate`.
Un refus individuel reporte la validation de ce mandat de cinq minutes.
Une panne commune reporte toutes les validations de cinq minutes.
Le producteur signale `Step::NotRenewed` et poursuit les livraisons.
Une validation en cours peut retarder la prochaine livraison.

Si le relais annonce `macro-server-space-rights-1` à l’ouverture de la session,
le producteur demande aussi une [preuve des droits de l’espace](../../contracts/macro-pilot/v2/macro-server/contract.md#droits-de-lespace).
Le stockage vérifie à nouveau l’association, la génération, la date et les
révocations avant de valider les deux écritures ensemble. Si la preuve demandée
manque, aucune date ne change. Les droits des appareils restent indépendants.

Sans aucun mandat actif, le producteur demande cette preuve seule, au même rythme,
si le relais annonce `macro-server-space-renewal-1`. L’espace reste ainsi configurable
après plus de 24 heures d’inactivité.

Dans la [recette en VM avec le service de comptes](../../dev/macro-server/system-test/account-lifecycle.md),
le processus installé a renouvelé les droits après fermeture de Desktop.
La mise hors ligne de la source de statut a laissé la dernière date de
validation intacte, même au redémarrage de l’espace. Après 25 heures sur
l’horloge simulée, le retour de la source a permis un nouveau renouvellement
sans mandat ni intervention du propriétaire.

### Retrait confirmé par Connect

Un refus de session (`unauthorized` ou `session_revoked`) ne prouve rien. Le service
résident pose alors la question signée `/revocation` avec `applied: false`.

| Réponse | Effet |
| --- | --- |
| `active` | Aucun. La session est rouverte après le délai habituel. |
| Panne, 4xx, 5xx, réponse illisible ou relative à un autre défi | Aucun. Les mandats restent valides jusqu’à leur échéance. La question est reposée au prochain refus. |
| `revoked` | Retrait confirmé. L’espace se ferme définitivement. |

Le retrait d’un compte et la révocation d’une instance donnent la même réponse. Seule
l’[attestation de suppression](#attestation-de-suppression-du-compte) les distingue. Le
service agit dans cet ordre, sans commande locale :

1. **Une transaction SQLite** retient l’espace, efface la validation de ses droits,
   révoque ses mandats et ses connexions et annule un secret en cours d’écriture.
   Tout départ ultérieur est refusé, même après un redémarrage.
2. Le producteur et le planificateur s’arrêtent. Le moteur arrête les travaux en cours.
   Les effets externes déjà produits subsistent.
3. Les secrets des connexions et les publications en cours de réception sont supprimés.
   Les reçus et les historiques restent.
4. L’accusé `applied: true` est envoyé sur un nouveau défi et répété, avec une attente de
   30 secondes au plus, jusqu’à la réponse de Connect.
5. Le processus se termine avec le code `78`, que systemd ne relance pas. Si le compte
   est supprimé, il demande d’abord à l’hôte de
   [retirer l’espace](spaces.md#effacer-les-données-dun-compte-supprimé).

Si le processus s’interrompt entre les étapes 1 et 4, systemd le relance. Après un arrêt
demandé, le démarrage suivant prend le relais. Le service marque les anciens travaux comme interrompus et confirme
de nouveau, sans démarrer le moteur ni ouvrir de session. `READY=1` signifie alors
seulement que l’hôte peut répondre à l’unité. `StatusText` indique
`Access withdrawn. Confirming the stop to the relay.`

Si Connect refuse la session au démarrage, le serveur réessaie sans lancer le
planificateur. Même si une panne suit ce refus, le planificateur attend une
synchronisation réussie.

### Attestation de suppression du compte

Macro Connect fournit cette extension. Le serveur l’utilise si le
relais l’annonce. Les relais sans cette extension gardent les échanges actuels.

1. `GET` sur le préfixe ajoute `macro-server-account-deletion-1` à `extensions`.
2. L’espace ajoute alors `"include": ["account_deletion"]` à côté de `subject` dans le
   corps de `/revocation`. Ce champ n’est pas signé et ne change pas la preuve.
3. La réponse contient dans ce cas `account_deleted_at`, toujours présent : `null`, ou la
   date UTC de la première confirmation de suppression reçue par Connect. Sans `include`, le champ reste absent.

`account_deleted_at` n’est renseigné que si le service de comptes a **définitivement
supprimé** le compte de l’instance. Il vaut `null` après `revoke-instance`, un transfert,
une suspension, un statut `inactive` ou une panne. Il exige l’état `revoked` et ne
dépasse pas `observed_at`. Le serveur refuse toute autre réponse avec
`validation_failed` et ne supprime rien.

### Erreurs de transport

Après une erreur de transport, la boucle attend une seconde et double le
délai à chaque échec consécutif, jusqu’à 30 secondes. Un arrêt interrompt ce délai et laisse
une livraison en cours se terminer. La boucle est exercée avec le relais
de test. Le [service de l’espace](#service-de-lespace) la démarre et l’arrête.

## Stockage

`SpaceInstanceStore::open(espace, origine, association)` utilise la base ouverte
par `SpaceStore` et garde le verrou de l’espace. La
[migration 57](../../src-tauri/src/db/migrations/057_server_connect.sql), commune
avec Desktop, ajoute quatre tables que Desktop laisse vides.

| Table | Contenu |
| --- | --- |
| `server_devices` | Droits, clé de chiffrement et génération de chaque appareil. `published_generation` indique la dernière génération confirmée par Connect. |
| `server_connect_receipts` | Reçus F3 complets, par instance et `operation_id`. |
| `server_revocations` | Toutes les révocations lues. La plus grande séquence est la dernière appliquée. |
| `server_mandates` | Dernière validation et révocation de chaque mandat. |

- **Portée.** Chaque transaction vérifie l’espace, l’origine du relais, le compte et
  l’instance dans `server_space`. Elle échoue avec `hold = 'restore'` ou après une
  nouvelle association. Une nouvelle instance n’hérite d’aucune ligne.
- **Droits.** Le reçu est relu en premier, puis les générations de l’acteur et de
  la cible. Les droits, le reçu et la publication en attente sont écrits ensemble.
  Une révocation garde la ligne et sa génération, mais efface la clé.
- **Publication en attente.** Seule la dernière génération est transmise, les
  révocations d’abord. Une confirmation tardive n’efface pas une génération plus
  récente.
- **Révocations.** Une page est appliquée entièrement ou pas du tout. Un trou dans
  la séquence est refusé. Une révocation passe aussi `server_deployments.mandate` à
  `revoked`, sauf si un autre mandat non révoqué couvre la révision active du
  déploiement. Une nouvelle autorisation après révocation locale clôt l’ancien
  mandat dans la transaction de confirmation. Un mandat
  révoqué avant son enregistrement ne peut plus être enregistré comme actif.
- **Renouvellement.** Il exige le mandat exact lu par l’appelant et une séquence
  inchangée.

Les droits et l’association conservent leurs reçus dans `server_connect_receipts`.
Les publications les enregistrent dans `server_operations`. Pour une même
instance, les droits et les publications partagent les identifiants d’opération.
Chaque écriture vérifie aussi l’autre table dans sa transaction. Une tentative
de réutilisation pour une autre opération renvoie `operation_conflict`.
La lecture Connect retrouve aussi les reçus de publication de l’instance
courante. Les opérations internes de l’espace restent exclues de cette lecture.

La confirmation de publication inscrit le mandat dans `server_mandates` avec
la révision et le reçu local. Le planificateur y relit la dernière validation.
Lors du passage de la version 56 à la version 57, la migration reprend le
mandat actif de la révision courante uniquement si son identité et sa portée
correspondent à l’espace associé. La date d’expiration reste inchangée.
Une restauration révoque les mandats et retire les droits et clés des appareils
avant toute réassociation.

## Enregistrement de l’association

[`record_association`](../../src-tauri/crates/macro-server/src/connect/association_store.rs)
reçoit l’espace ouvert, l’origine du relais, le résultat de `PendingOffer::complete`
et l’heure. Seule cette confirmation vérifiée produit le type `Associated`.
Une transaction `BEGIN IMMEDIATE` écrit l’association dans `server_space`, le
premier appareil avec sa clé, puis le reçu de Connect sans le modifier.

| Contrôle | Refus |
| --- | --- |
| La politique de l’hôte est lisible et l’espace n’est pas retiré. Elle est lue sous le verrou d’écriture. | `SPACE_ADMISSION_CLOSED` |
| `space_id` correspond à la base et à la racine verrouillée. `personal` exige un espace `owner`, `invited` un espace `guest`. | `identity_mismatch` |
| Le relais et le compte sont ceux de la politique. Seul un propriétaire non associé n’en a pas. | `SPACE_IDENTITY_MISMATCH` |
| Un invité ne reçoit ni `providers.manage` ni `invitations.manage`. | `forbidden` |
| L’espace n’est pas retenu par une restauration. | `SPACE_ADMISSION_CLOSED` |
| L’espace attend sa première association, dans sa base et pour l’hôte. | `already_associated` |
| L’opération, l’appareil et sa clé sont ceux du reçu déjà enregistré. | `operation_conflict` |
| La date du reçu n’est pas dans le futur. | `clock_untrusted` |

- **Répétition.** Le même appel rend `Existing` sans rien écrire, même si l’hôte a
  déjà ouvert ou suspendu l’espace. Il ne rétablit pas un appareil révoqué depuis.
- **Dates et droits.** Les 24 heures partent de `recorded_at`, fixé par Connect. Les
  droits accordés par Connect sont considérés comme déjà publiés.
- **Départs.** L’enregistrement retire la retenue `association` de la base, mais
  l’admission reste fermée par la politique jusqu’à `space.bind`.
- **Restauration.** `record_association` refuse toujours `hold = 'restore'`.
  Quand la restauration des fichiers est terminée et que l’espace reste
  sans instance, il peut créer une nouvelle paire de clés dans son coffre
  et la relire après redémarrage pour préparer l’offre. Cette étape ne lève
  pas la retenue. Une restauration inachevée bloque la création des clés.
  Sur la même machine, appeler d’abord
  [`Host::replace_instance`](spaces.md#remplacer-une-instance-révoquée) avec
  la preuve du relais. La retenue bloque les départs pendant le remplacement.
  Ensuite, `record_restored` applique les règles de `release_hold` à la nouvelle
  instance et aux preuves d’arrêt des anciennes, puis ajoute l’appareil et le
  reçu dans la même transaction. La [reprise](spaces.md#reprendre-un-espace-restauré)
  enchaîne ces étapes.

### Vérifications à la charge de l’appelant

1. L’offre a été construite avec le `MachineId` et la clé publique donnés par
   l’hôte, et avec les clés dont l’espace garde la partie privée. La politique ne
   contient pas l’identité de la machine.
2. La réponse remise à `PendingOffer::complete` a été authentifiée comme venant de
   l’origine configurée par le client HTTPS.
3. L’heure est l’heure courante. Une heure trop avancée resterait dans
   `clock_floor_ms`.
4. Après l’enregistrement, `Owner::bind` ferme SQLite et rend le verrou de
   l’espace avant de contacter l’hôte. L’appelant ne doit garder aucune autre
   référence au verrou. L’hôte démarre l’unité avant de répondre.
   La commande `space.bind` transmet le compte et l’instance à l’hôte,
   qui contrôle leur unicité sur la machine. Après un arrêt entre les deux,
   reprendre ces valeurs dans `server_space`.

**Limites.** L’offre reste en mémoire. Un arrêt après la création de l’instance, mais
avant l’enregistrement local, impose de révoquer cette instance puis de créer une
autre offre. Un simple `bind_space` ne remplace jamais l’instance enregistrée.
Tant que le relais ne fournit pas de preuve vérifiable, `NoRelayProof` refuse
tout changement d’instance.

## Transfert d’un espace personnel

Les commandes du binaire s’exécutent sous le compte de l’espace, service arrêté,
avec la clé fournie par systemd dans `CREDENTIALS_DIRECTORY`. L’hôte local
doit rester accessible. Chaque commande prend le verrou exclusif de son espace.

1. Après restauration sur une **autre machine** en attente de première association,
   lancer `macro-server resume --space-id <id> --root <chemin>` sur la cible.
   Comme pour `associate`, réserver la sortie standard au terminal ou à un tube
   confidentiel. Le lien contient un secret. Le confirmer avec le même compte
   Desktop et garder la commande ouverte.
2. Révoquer l’ancienne instance auprès de Connect. Le client Rust ne dispose
   d’aucun droit de révocation administrative.
   Une source connectée [se ferme et confirme seule](#retrait-confirmé-par-connect).
   L’étape 3 ne concerne que celle dont le service est arrêté.
3. Sur la source arrêtée, lancer `macro-server withdraw --space-id <id> --root <chemin>`.
   Le client vérifie la révocation avec la clé de l’instance, ferme l’admission
   et révoque les mandats en transaction, puis signe l’accusé sur un nouveau
   défi. Une instance active reçoit `proof_refused`. En cas de perte de réponse,
   répéter la commande. La fermeture locale reste acquise si elle a été validée.
4. La cible relit les [preuves HTTPS](../../dev/macro-server/relay/attestations.md#levée-de-la-retenue)
   toutes les dix secondes en cas de `FORMER_SERVER_ACTIVE` ou d’indisponibilité.
   Chaque lecture ouvre une nouvelle session. Pour chaque ancienne instance
   susceptible de démarrer, il faut un accusé ou 24 heures depuis sa révocation
   selon l’horloge du relais. La cible vérifie aussi le compte, la liste ordonnée,
   la génération et la date du reçu. Elle lève la retenue et enregistre le reçu
   dans la même transaction, libère le verrou puis demande `space.bind`.
   Les connexions et mandats exigent de nouveaux accords.

Si la commande est interrompue après confirmation et avant enregistrement,
révoquer la nouvelle instance avant de recommencer. Si seul le démarrage a
échoué après enregistrement, relancer `resume` sans nouvelle confirmation.

### Restauration sur place

Après réinstallation du paquet, vérifier que la base de l’hôte, la clé de la
machine, le compte Linux, la clé du coffre et l’identité de l’espace ont été
conservés. Si seule la réinstallation était nécessaire, les données restent en
place. Ne restaurer une sauvegarde que pour revenir à son contenu.

1. Configurer la [clé dédiée du relais](../../services/macro-connect/README.md#preuve-de-remplacement)
   et sa partie publique dans la [configuration de l’hôte](installation.md).
   Redémarrer l’hôte pour prendre en compte la clé, puis arrêter l’unité de l’espace.
2. Révoquer l’ancienne instance dans Connect. Si elle est encore accessible,
   exécuter `withdraw` avant de restaurer. La base remplacée sur place prouve
   l’arrêt local. Si un serveur peut encore fonctionner ailleurs, obtenir son
   accusé ou attendre 24 heures après révocation avant de confirmer l’offre.
3. Exécuter [`restore`](spaces.md#sauvegarde-et-reprise-hors-ligne-i4), puis
   `macro-server resume --space-id <id> --root <chemin>` sous l’identité de
   l’espace avec son coffre. Confirmer le lien confidentiel avec le compte initial.
   L’hôte signe une offre limitée à l’instance qu’il connaît et vérifie ensuite
   la preuve du relais hors réseau. Seul le dernier `space.bind` démarre l’unité.
4. Si la confirmation est perdue avant son enregistrement, révoquer aussi cette
   instance avant de recommencer. Si l’hôte l’a déjà adoptée et que la sauvegarde
   l’ignore, la reprise exige son accusé ou les 24 heures de sécurité.
   Une clé absente ou incorrecte ne permet aucune reprise sans preuve.
   Les mandats et connexions restent à réautoriser.

## Reprise d’un espace personnel

[`PersonalSpace`](../../src-tauri/crates/macro-server/src/connect/personal.rs)
rouvre un espace déjà associé à partir d’un `SpaceStore` ouvert.

1. `reopen(store, host, transport, clock, import)` vérifie la politique, la retenue
   et le compte avec les règles d’un départ. Il exige un espace `owner`, puis relit
   l’association et les clés. Il restaure les modèles, le catalogue avec le modèle
   par défaut et les services. La réconciliation des exécutions vient en dernier :
   un refus antérieur n’en interrompt aucune. Il n’envoie rien au relais.
2. `run(stop, report, scheduled)` consomme l’espace et appelle
   `Producer::run_with_launches`. L’arrêt laisse finir la livraison et le passage du
   planificateur en cours.

`ActiveOwner::discover` demande `space.self` sur le socket Unix de l’hôte après
le signal de disponibilité locale. Seul un propriétaire actif et déjà associé
peut reprendre. Avant de charger les clés de l’espace, `reopen` compare l’origine,
l’espace, l’instance, la machine et sa clé publique au reçu enregistré.
`HostSettings` rassemble cette identité, le nom du serveur et les capacités qualifiées. Aucune valeur n’est fournie par défaut.
L’appelant fournit aussi le transport et l’importateur de `SealedSuite`.

La boucle compare la politique locale à celle du démarrage avant chaque envoi,
au retour du relais et chaque seconde pendant les attentes. Une suspension
du même propriétaire à la révision suivante laisse le travail en cours se
terminer. Le propriétaire peut encore consulter l’inventaire et répondre à une
approbation. Tout nouveau départ est refusé. Si la politique devient illisible,
si le compte est retiré ou si la révision change autrement, la boucle interrompt
l’attente réseau, écarte la réponse et se termine avec `forbidden`. L’hôte doit
rouvrir l’espace pour reprendre. Ce contrôle ne remplace ni la vérification à chaque
départ ni l’arrêt du processus par l’hôte.

Une fois la boucle et le planificateur arrêtés, l’espace demande à Argentic
d’arrêter les travaux de cette instance et attend la fin de ses appels. Il
rapproche les réponses et les arrêts du journal du moteur. Si cette étape
échoue, l’espace signale `unavailable`. La reprise traite alors les opérations
restées incertaines.

**Limites.**

- Sans relais capable de fournir la preuve, les droits de l’espace expirent après
  24 heures. Le relais de test la propose sur demande, avec un mandat seulement. [Macro Connect](../../services/macro-connect/README.md#statut-du-compte-sans-desktop)
  la fournit aussi sans mandat, mais exige une source de statut des comptes. Le raccordement
  a été vérifié avec la révision locale `ca85c8d33` du service de comptes, sans déploiement.

### Chiffrement HPKE

[`connect::hpke`](../../src-tauri/crates/macro-server/src/connect/hpke.rs) appelle la
bibliothèque [`hpke`](https://github.com/rozbb/rust-hpke) 0.15.3, écrite en Rust, pour
la suite du [contrat](../../contracts/macro-pilot/v2/macro-server/contract.md#deux-niveaux-de-confidentialité).
Macro n’assemble aucune primitive. La version est épinglée et seules les options
nécessaires à cette suite sont activées.

| Vérifié par les [tests](../../src-tauri/crates/macro-server/src/connect/hpke/tests.rs) | Portée |
| --- | --- |
| Vecteur A.2.3 du RFC 9180 | Ouverture du premier message en mode Auth avec cette suite exacte. |
| AWS-LC | Messages scellés par l’une et ouverts par l’autre, dans les deux sens, jusqu’à la taille maximale du contrat. Clés privées échangées dans les deux sens. |
| Refus | Expéditeur, destinataire, en-tête, encapsulation ou octet modifié, texte tronqué, clé mal formée ou nulle. Le code est toujours `integrity_failed`. |
| Encapsulation | Nouvelle pour chaque message, même si le contenu est identique. |

Ces contrôles d’interopérabilité ne constituent pas un audit indépendant.

## Service de l’espace

[`service::serve`](../../src-tauri/crates/macro-server/src/connect/service.rs)
conduit un processus depuis le stockage ouvert jusqu’à sa fermeture.

1. Vérifier la politique et la retenue, puis exiger un espace `owner`. Un espace
   refusé ici n’envoie jamais `READY=1`.
2. Prendre en charge `SIGTERM` et `SIGINT`. Avant cette étape, un signal arrête
   le processus immédiatement.
3. Envoyer `READY=1`. **Ce message signale seulement que le stockage local est
   ouvert.** L’hôte l’attend avant de répondre à un espace. Il ne peut donc pas
   dépendre de l’hôte, ni du relais. La ligne `STATUS` précise que le relais
   n’est pas connecté. En cas d’échec de la notification, le processus ferme
   sa base avant tout contact avec l’hôte ou le relais. Les notifications
   suivantes sont facultatives et ne bloquent pas le traitement des signaux.
4. Appeler `ActiveOwner::discover`. Si l’hôte est occupé ou absent, réessayer après
   une seconde, puis en doublant le délai jusqu’à 30 secondes. Tout autre refus
   termine le service.
5. Appeler `PersonalSpace::reopen`, puis `run`. `STATUS` n’annonce la connexion au
   relais qu’après un premier échange réussi.
6. Au signal, envoyer aussitôt `STOPPING=1`. Laisser finir la livraison et le
   passage du planificateur, arrêter le moteur, puis fermer SQLite. Le verrou
   est libéré avec le processus.

`Composition` fournit le transport, l’importateur HPKE et les capacités qualifiées.
`service::qualified()` associe `HttpsRelay` et la suite HPKE du paquet.
Le serveur personnel reprend les publications, les mandats, les horaires,
les demandes de lancement et d’arrêt, les décisions et les reçus. Le nom de
la machine sert de libellé s’il respecte le contrat.

| Fin du service | Code | Redémarrage par systemd |
| --- | --- | --- |
| Arrêt demandé | `0` | Non |
| Capacité absente, dont un espace invité | `69` | Non |
| Panne passagère, ou politique changée pendant le service | `74` | Oui, 5 démarrages en 300 secondes au plus |
| Politique fermée, identité ou stockage refusés | `78` | Non |
| Retrait confirmé par Connect, puis arrêt accusé (`instance_revoked`) | `78` | Non |
| Suppression du compte confirmée, puis transmise à l’hôte (`account_deleted`) | `78`, ou `0` si l’hôte arrête l’unité avant | Non |

Une politique changée pendant le service donne `74`, car l’hôte ne relance pas une
unité encore active. Le démarrage suivant relit la politique et reprend l’espace
ou le refuse avec `78`.

**Limites.**

- L’arrêt n’interrompt pas l’attente d’une livraison. Elle dure 25 secondes et le
  client HTTPS la coupe après 35 secondes. `TimeoutStopSec=60` laisse le reste au
  moteur. Sur ARM64, l’arrêt au début d’une attente a pris 24,3 secondes en VM,
  sans travail en cours. Cette durée n’a pas été mesurée avec un travail réel.
- Un espace propriétaire à associer, suspendu ou retenu après une restauration
  s’arrête avec `78`. L’hôte démarre pourtant aussi l’unité dans ces états. Le
  service ne conduit pas l’association.
- Le service installé a été testé avec le relais local et avec le service persistant
  local. La validation avec un Macro Connect déployé reste ouverte.

### Recette du service sous systemd

[`service.sh`](../../dev/macro-server/system-test/service.sh) installe le vrai paquet
dans quatre machines virtuelles Ubuntu 24.04 jetables. La première vérifie
l’exploitation du service, la deuxième les rapports personnels et la troisième
les interruptions et les mises à jour pendant un appel de modèle. La quatrième remplace
le relais de recette par le [service persistant](../../services/macro-connect/README.md#avec-le-vrai-macro-server).
L’hôte, `macro-server-setup`, les unités, la clé scellée et la politique de
`root` sont ceux du paquet. L’unité exécute le programme installé. Le lien émis par l’installation
est transmis à un appareil de recette utilisant le [canal de Desktop](desktop-session.md). Le client HTTPS utilise le certificat du
relais local installé dans `/etc/macro-server/relay-ca.pem` dans la VM.

Le [binaire de test](../../src-tauri/crates/macro-server/src/cli/recipe.rs)
fournit les opérations cryptographiques de l’appareil et les archives de
publication. Il vérifie aussi le contenu du coffre après l’arrêt.
Le script refuse un paquet contenant le marqueur de recette.

```sh
bun install --frozen-lockfile
bash dev/macro-server/system-test/service.sh dist/macro-server/macro-server_*_"$arch".deb "$image"
```

L’[image vérifiée](installation.md#recette-système-q4) et les outils sont ceux de la
recette Q4, avec Bun et Cargo en plus. `TMPDIR=/dev/shm` évite un disque chargé et
`KEEP=1` conserve les disques des machines virtuelles. Pour ne rejouer
qu’une machine, utiliser `ONLY=service`, `ONLY=reports`, `ONLY=resilience` ou `ONLY=connect`.
Un second paquet en dernier argument fournit le programme installé par les mises
à jour. Sans lui, elles réinstallent le même programme sous un numéro supérieur.

En fin de scénario `ONLY=reports`, un rapport personnel commence par une étape
`call.command`. La recette vérifie Bubblewrap (≥ 0.9.0) installé par les dépendances
du paquet et le profil AppArmor du processus systemd. Desktop vérifie l’empreinte
de la commande de `flow/steps/probe`. Sans accord ou avec le seul accord réseau,
Desktop et le serveur doivent refuser la publication. Après les deux accords,
la publication reste sans effet sur les compteurs d’exécution. Au lancement,
la commande vérifie son répertoire `/workspace`, l’inaccessibilité de
`/etc/passwd` et le refus de créer `forbidden` avant d’émettre `write-denied`.
Seule la branche `passed` appelle le modèle fictif, qui traduit ce marqueur
en rapport `write denied` dans l’inventaire. La VM recherche aussi le fichier
dans les dossiers de travail. Un confinement indisponible fait échouer la recette.

Sur ARM64, la première VM a réussi 103 contrôles, y compris la mise à jour
signée avec des clés de test. La seconde a réussi 55 contrôles lors de sa
relance séparée avec le même paquet. Sur [x86-64](installation.md#service-installé-et-mise-à-jour),
la révision `ceb0d2952` a passé les 158 contrôles des deux VM en une seule
exécution avec le canal de Desktop et le service installé.

| Situation | Observé |
| --- | --- |
| Espace pas encore associé | Code 78, jamais prêt, aucune session. |
| Association | Offre signée par l’hôte, confirmée par le relais local, politique ouverte, réponse confirmée dès le premier démarrage sans relancer l’hôte. |
| Démarrage par l’hôte | Unité active et activée, compte de l’espace, profil AppArmor, une session HTTPS. |
| Échanges scellés | `capabilities.read`, `rights.read`, `inventory.read` et `rights.set` aboutissent. La demande d’arrêt d’un travail inexistant renvoie `not_found`. |
| `systemctl stop` pendant une réponse retenue | L’unité reste en `stop-sigterm`, la réponse arrive, puis code 0 sans `SIGKILL`. |
| Configuration personnelle | Deux fournisseurs fictifs, un modèle par défaut, une clé renouvelée et une déclaration MCP. L’appareil utilise les opérations scellées pendant que le service tourne. |
| Relecture après redémarrage du service puis de la VM | Le compte de l’espace retrouve les réglages, les générations et les trois clés avec le coffre déverrouillé par systemd. Le marqueur des clés fictives est absent des fichiers en clair et du journal de l’unité. |
| Modèles locaux après redémarrage du service | Le modèle par défaut puis le modèle imposé par la version produisent chacun un rapport. Chaque modèle reçoit deux appels, pour lister le dossier privé puis remettre le résultat. |
| Accords | Sans accord, ou avec celui de l’autre modèle, aucun départ. Avec l’accord attendu, la publication seule ne lance rien. |
| Suspension et reprise | Le lancement est refusé pendant la suspension. La reprise conserve l’échéance. Le retrait de l’horaire revient au mode manuel. Chaque reçu est relu et aucun modèle n’est appelé. |
| Rapport quotidien hors ligne | Après enregistrement de l’horaire Europe/Paris, le relais renvoie HTTP 503. Le modèle par défaut reçoit deux appels pendant la coupure. Après reconnexion, l’inventaire contient un seul rapport supplémentaire et une échéance future. Les compteurs des modèles restent inchangés. |
| Nouveau démarrage | Autre processus, seconde session. Le reçu précédent est relu et la même écriture n’est pas refaite. |
| `SIGTERM` envoyé au processus | Code 0, aucun redémarrage automatique. |
| Hôte absent | Prêt localement, sans contact avec le relais, puis connecté au retour de l’hôte. |
| Relais injoignable | L’unité reste active, `STATUS` l’indique, puis la connexion revient. |
| `SIGKILL`, puis révision de la politique | Un redémarrage à chaque fois, avec le code 74 pour la politique. L’espace répond de nouveau. |
| Redémarrage de la machine | Unité et hôte actifs. Le relais a disparu, et aucune connexion n’est annoncée. |

#### Interruptions et mises à jour pendant un appel

La troisième machine garde sans réponse l’appel au modèle local, puis interrompt
ou met à jour le service. Un seul horaire quotidien est créé au début. Il doit
traverser toutes les étapes. La version 2 impose le second modèle, ce qui permet
de savoir quelle version a produit un rapport.

| Situation | Observé |
| --- | --- |
| `systemctl stop` pendant l’appel | Arrêt en moins d’une seconde, code 0, sans `SIGKILL` ni processus restant. L’appel est fermé et l’exécution est `interrupted`. |
| `SIGKILL` pendant l’appel | Un redémarrage par systemd, une exécution interrompue signalée dans le journal. |
| Reprise après ces deux arrêts | Aucun nouvel appel. La commande répétée rend la même exécution. L’horaire est conservé et un nouveau lancement aboutit. |
| Mise à jour du paquet pendant l’appel | Refusée. Le programme, le processus, la politique et l’appel restent en place. |
| Publication de la version 2 pendant l’appel | Même déploiement, révision 2, même échéance. Un second lancement est refusé (`deployment_busy`). Le travail admis finit avec la version 1, le suivant utilise la version 2. |
| Travail admis pendant la fermeture des admissions | La mise à jour est annulée et le travail se termine dans le même processus. |
| Version 3, puis nouveau paquet, sur un déploiement suspendu | Suspension, révision et échéance conservées. Le lancement reste refusé jusqu’à la reprise. |
| Échéance convenue avant les mises à jour | Un seul départ, sur la version 3. Un redémarrage pendant son appel, dans la minute de tolérance, ne le répète pas. |

Le 24 décembre 2026, ces **91 contrôles** ont réussi sur ARM64 avec le paquet de
`9bc2fad53` (Argentic `eda18da2`), puis en passant à celui-ci depuis un paquet
antérieur construit avec Argentic `30bdfa2`. La première machine a aussi réussi ses
103 contrôles dans les deux cas, et la deuxième ses 55 contrôles avec le paquet de
`9bc2fad53`. Sur x86-64, les 91 contrôles ont réussi en 303 secondes avec le
[paquet de `02b0eb898`](installation.md#recette-x86-64). L’échéance est fixée
120 secondes après le début. Sur une machine lente, augmenter `DUE_SECONDS` dans
`service-guest.sh` si le contrôle `deadline still ahead` échoue.

Empreinte SHA-256 du paquet
`f94b37fa6d633985be4a7437535168f3edfb4d46c1022bbe0510aeef460efe45`.

**Ce que la recette ne prouve pas**

- L’appareil est simulé dans les quatre VM. Seule la quatrième utilise le service Connect persistant. Les modèles de la
  seconde VM répondent en HTTP sur la boucle locale avec des données
  synthétiques. Aucun fournisseur externe ni service MCP réel n’est contacté.
- Les appels interrompus sont ceux d’un modèle de recette. Aucun outil à effet externe
  n’est en cours lors des interruptions.
- Le script change lui-même la révision de la politique, à la place de l’hôte.
- Le relais garde son état en mémoire. La reconnexion après un redémarrage de la machine
  n’est donc pas couverte.

## Demandes aux autres missions

- **Association (C2).** Le socket de l’hôte réserve `space.bind` à la première
  association et transmet `space.replace` à `Host::replace_instance`. La preuve du
  relais est obligatoire. Le client `ActiveOwner::replace` effectue un seul envoi
  et vérifie l’espace et l’instance de la réponse. La
  [reprise d’un espace restauré](spaces.md#reprendre-un-espace-restauré) l’envoie avant
  la levée de la retenue, puis relit l’identité auprès de l’hôte. Le [client HTTPS](../../src-tauri/crates/macro-server/src/connect/https/recovery.rs)
  implémente `RecoveryRelay` pour le transfert et le remplacement sur place.
- **F1.** Documenter le niveau d’audit de la bibliothèque HPKE avant diffusion.

## À décider avec le relais

1. Routes, codes HTTP et format du refus d’une enveloppe.
2. Validation des deux routes de confirmation et de la durée du jeton d’offre
   avec le relais externe.
3. Durées du défi et de la session, limites de débit des routes libres.
4. Fermeture de l’ancienne session quand la génération change.
5. Contrôle de `actor`, des droits publiés et de `execute_before` à chaque effet.
6. Distribution et rotation de la clé de remplacement pour les relais externes.
   Un identifiant révoqué ne doit jamais être réattribué.
7. Lecture par la nouvelle instance de l’état des anciennes, et accusé d’arrêt par
   l’ancien serveur. Le relais de recette
   [en propose une forme](../../dev/macro-server/relay/attestations.md#levée-de-la-retenue).

## Vérification

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --test connect
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib -- association_store personal policy::tests
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib -- connect::service
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib -- reassociation
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --test space_service
```

Les essais de `connect::service` relancent le binaire de test comme un processus
distinct, avec un vrai `SIGTERM`, un vrai socket de notification et un vrai socket
Unix pour l’hôte simulé. Le premier essai retient la réponse à `inventory.read`,
envoie `SIGTERM`, vérifie que le processus attend, puis déchiffre la réponse livrée.
Un second processus reprend le même espace et s’arrête pendant que l’hôte se tait,
sans contacter le relais. Le deuxième essai change la politique pendant le service
et vérifie qu’un espace suspendu ou invité n’envoie jamais `READY=1`. Le relais,
HPKE, l’horloge et le propriétaire du fichier de politique sont des doubles.
`space_service` lance le binaire ordinaire. Une identité absente ou incohérente
donne le code 78 avant toute notification. Un propriétaire associé reçoit la
notification de disponibilité locale puis peut arrêter le service sans l’hôte.

Pour tester l’association entre Rust et Bun sous Linux, installer les dépendances
avec `bun install --frozen-lockfile` et disposer de `openssl`. Le test démarre un
relais local temporaire et ne fait confiance qu’à son certificat. Il emploie
des paires de clés de signature et de chiffrement éphémères.
Le service Desktop `ServerAssociation` lit l’offre, vérifie le reçu et retrouve
la même instance que Rust. Le banc Bun prépare le HMAC. Le producteur
Rust reçoit la demande et le reçu par HTTPS. Le fragment passe par l’entrée standard
du processus qui simule l’appareil, hors des routes HTTP du relais.

Après confirmation, le test enregistre deux fournisseurs personnels et un
modèle par défaut. Il place deux clés fictives dans le coffre, sans solliciter
de fournisseur. Il ferme SQLite et le coffre, libère le verrou et
abandonne les clés en mémoire. Il rouvre le même espace dans le même processus.
`SpaceInstanceStore::resume` recherche un unique reçu de confirmation appliqué
pour cette origine, cet espace et cette instance. Il en extrait la liaison
publique sans rétablir les permissions initiales. Le [coffre](spaces.md)
conserve les deux clés privées de l’instance dans une seule entrée chiffrée
`instance-key`. La reprise vérifie leurs clés publiques contre la liaison et
refuse une autre identité. Le test ouvre alors une session HTTPS signée, synchronise les révocations et traite
`rights.read` et `capabilities.read` depuis une vraie base SQLite. Après
lecture des réponses, le service Desktop passe à l’état en ligne.

Le test rejoue le parcours avec deux archives. La première impose le modèle
du premier fournisseur, la seconde utilise celui du deuxième, défini par défaut.
Les deux modèles ont le même identifiant chez leurs fournisseurs respectifs.
Chaque essai repart d’un espace neuf et vérifie le nom complet, le fournisseur
et la destination retenus avant de substituer le transport du modèle.
Le serveur relit le [modèle par défaut et les deux déclarations](providers.md#redémarrage).
Il construit le catalogue de publication à partir des connexions actives
dont le coffre peut lire les clés. Le moteur reçoit les mêmes déclarations.
Le même test transmet ensuite une vraie archive AgSDL et ses réglages à
`ArchitectPublication`. Le serveur prépare le plan et active la révision.
Le banc de test perd volontairement la réponse de confirmation. Une nouvelle
instance du service Desktop restaure la demande depuis une base SQLite
temporaire puis relit le reçu par `operation.read`. Une troisième ouverture
vérifie que la demande a disparu du journal. Le banc simule l’IPC de stockage
des réglages. Operate lit
le mandat et vérifie l’espace, la révision et l’empreinte du plan à partir
du reçu de publication.

Pour chacune des trois commandes suivantes, le banc coupe la connexion
logique du client après traitement de la demande. Il recrée le service
Operate concerné avec un nouveau journal, relit les réglages SQLite et
consulte le reçu. Le processus Bun et la session du relais restent actifs.

Le client demande ensuite un horaire quotidien dans le fuseau de Paris.
Le banc perd la réponse à `schedule.create`. Une seule lecture du reçu
retrouve le premier départ sans renvoyer la commande. SQLite contient un
déploiement actif, un horaire lié au reçu et aucune exécution.

Operate lance ensuite la révision manuellement. Le banc perd la réponse
de `run.launch`. Un seul appel à `operation.read` retrouve le même identifiant
d’exécution. SQLite contient un seul travail lié au reçu. Argentic interroge
un fournisseur HTTP simulé sur la boucle locale et termine avec succès.

Le test utilise `run_with_launches` pour faire tourner le producteur et le
planificateur ensemble. Le planificateur enregistre lui-même la fin du
travail dans SQLite. Le banc attend cet enregistrement avant de transmettre
la demande d’inventaire. Un nouveau client Operate sans journal local
lit l’inventaire et le mandat. Il vérifie la révision, le prochain départ,
l’identifiant du travail, le verdict et le texte du rapport synthétique.

Dans un troisième essai, le fournisseur reçoit la première requête et la
laisse ouverte. Operate retrouve le travail actif, demande son arrêt et perd
la réponse. Le banc attend que le planificateur constate la fin avant de
transmettre `operation.read`. Il vérifie le reçu, le verdict `cancelled` et
la présence d’une seule demande d’arrêt dans le journal du moteur.

Quand Operate perd le flux de l’instance, le banc rouvre une session HTTPS
du producteur avant la révocation. Il vérifie dans SQLite que la session
seule ne prolonge rien, puis que `mandate.validate` renouvelle le mandat
sans modifier la date des droits de l’espace si le relais ne propose pas l’extension.
Le client ne propose plus de lancer ou de programmer le travail, mais il
peut encore révoquer le mandat auprès du relais. Le producteur s’arrête.
Avec le modèle explicite, le client révoque le mandat avant le premier départ.
Avec le modèle par défaut, le relais et le serveur avancent de 23 heures
avant le renouvellement. Le relais fournit la preuve distincte. Le planificateur
avance ensuite seul jusqu’à la première échéance, plus de 24 heures après
l’association. Les deux autorisations locales permettent le départ hors ligne.
Le banc attend la fin du second rapport et vérifie que les passages successifs
du planificateur ne créent aucun doublon. Le client révoque alors le mandat.

Dans les deux cas, le relais enregistre la
révocation, puis le banc perd la réponse. La lecture du reçu depuis la ligne
hors ligne, puis depuis son propre journal SQLite rouvert, laisse la demande
en attente. Le relais ne reçoit qu’une révocation. Après reconnexion, une première
synchronisation applique la révocation en base. Le producteur s’arrête avant
de la confirmer au relais. À la prochaine échéance lue dans SQLite,
le planificateur refuse le départ avec `mandate_revoked`. Un second passage
ne le retente pas.

Le banc ferme la base et le coffre, libère le verrou puis rouvre l’espace
dans le même processus avec `PersonalSpace`. Le nouveau producteur ouvre
une session HTTPS et confirme la révocation déjà enregistrée. Le client
retrouve le reçu appliqué. Le nombre d’exécutions ne change pas. Pour
limiter l’attente après cette confirmation, le relais de test répond au bout
d’une seconde quand aucune commande n’est disponible.

Les essais en mémoire couvrent aussi l’expiration
à la milliseconde prévue, le recul de l’horloge et la révocation.
Les octets viennent du projet synthétique du test de lancement. Ce trajet
ne couvre ni la lecture IPC réelle sur le poste, ni un appel à un fournisseur externe.

Le banc Rust joue les deux extrémités HPKE. Le processus Bun réunit le
service Desktop et le relais. Les demandes de Desktop passent par un tube
jusqu’au chiffrement, puis seules les enveloppes arrivent à `TestRelay.submit`.
Cela vérifie le contrat des messages et leur transport, sans démontrer
l’isolation entre deux machines ni l’intégration des clés dans Desktop.
La politique d’association de l’hôte reste simulée. Après la réouverture,
le banc écrit un fichier de politique pour le compte associé. Il contrôle
l’admission dans une transaction SQLite puis la confirme. Seul le propriétaire
attendu des fichiers est adapté à l’utilisateur du test.

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib register_offer_against_bun_relay -- --ignored
```

Les doubles de test n’effectuent aucun chiffrement ni appel réseau. Ils vérifient
l’ordre des contrôles, l’absence de second effet et la reprise des reçus. Les tests
du stockage utilisent la vraie base d’un espace synthétique, sous Linux. Ils la
rouvrent dans le même processus et ne simulent pas de coupure de courant. Les essais
d’association couvrent une vraie restauration. Ceux des publications passent par le
producteur, avec les vrais fichiers et la vraie base, mais un lecteur d’archive
simulé. Un test du propriétaire lit la politique écrite par l’hôte et vérifie que
les départs restent interdits jusqu’à `space.bind`. Il simule le propriétaire Linux des fichiers. Les autres cas
fournissent directement la politique.
